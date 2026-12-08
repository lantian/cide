mod support;

use cide_git::rename_commit::{preview, rename};
use cide_ipc::git::GitError;
use cide_ipc::history::RenameCommitPreview;
use support::{TempRepo, worktree_hash};

fn repo() -> TempRepo {
    let r = TempRepo::new("rename-commit");
    r.write("tracked", b"committed\n");
    r.commit_all("base");
    r
}

fn rev(r: &TempRepo, name: &str) -> String {
    r.git(&["rev-parse", name]).trim().into()
}

// Git's own object writer gives an independent byte-for-byte oracle. Even a change to an
// unknown header, timezone, separator or final newline would produce a different expected ID.
fn object(r: &TempRepo, parents: &[&str], extra: &str, message: &[u8]) -> String {
    let mut headers = format!("tree {}\n", rev(r, "HEAD^{tree}"));
    for p in parents {
        headers.push_str(&format!("parent {p}\n"));
    }
    headers.push_str("author Auteur <a@example.org> 1000000000 -0730\ncommitter Other <b@example.org> 1234567890 +0530\n");
    headers.push_str(extra);
    headers.push('\n');
    let mut raw = headers.into_bytes();
    raw.extend_from_slice(message);
    let (ok, output) = r.try_git_stdin(&["hash-object", "-w", "-t", "commit", "--stdin"], &raw);
    assert!(ok, "{output}");
    output.trim().into()
}

#[test]
fn rewrites_exact_bytes_on_every_affected_merge_path() {
    let r = repo();
    let base = rev(&r, "HEAD");
    let extra = "encoding ISO-8859-1\nx-opaque retained\n continued\n";
    let target = object(&r, &[&base], extra, b"caf\xe9\r\n\r\n\xffbody\nlast");
    let left = object(&r, &[&target], "", b"left");
    let right = object(&r, &[&target], extra, b"right\n\n\xff\ttail");
    let side = object(&r, &[&base], "gpgsig unaffected\n", b"signed sibling");
    let tip = object(&r, &[&left, &side, &right], extra, b"merge\n\nbody\n\n");
    r.git(&["update-ref", "HEAD", &tip]);
    r.git(&["branch", "saved", &tip]);
    r.git(&["tag", "original", &target]);
    r.write("tracked", b"staged");
    r.git(&["add", "tracked"]);
    r.write("tracked", b"unstaged");
    r.write("untracked", b"keep");
    let index = r.save_index();
    let worktree = worktree_hash(&r);

    let p = preview(&r.root, &target).unwrap();
    assert_eq!(
        p,
        RenameCommitPreview {
            branch: "main".into(),
            tip: tip.clone(),
            subject: "café".into(),
            published_on: None,
        }
    );
    assert!(rename(&r.root, &target, "€", &p).is_err());
    assert_eq!(rev(&r, "HEAD"), tip);
    let renamed = rename(&r.root, &target, "été", &p).unwrap();
    let expected = object(&r, &[&base], extra, b"\xe9t\xe9\r\n\r\n\xffbody\nlast");
    assert_eq!(renamed, expected);
    let new_left = object(&r, &[&expected], "", b"left");
    let new_right = object(&r, &[&expected], extra, b"right\n\n\xff\ttail");
    let new_tip = object(
        &r,
        &[&new_left, &side, &new_right],
        extra,
        b"merge\n\nbody\n\n",
    );
    assert_eq!(rev(&r, "HEAD"), new_tip);
    assert_eq!(r.git(&["symbolic-ref", "HEAD"]).trim(), "refs/heads/main");
    assert_eq!(rev(&r, "saved"), tip);
    assert_eq!(rev(&r, "original"), target);
    assert_eq!(r.save_index(), index);
    assert_eq!(worktree_hash(&r), worktree);
}

#[test]
fn publication_uses_the_push_destination_and_requires_confirmation_when_it_changes() {
    let r = repo();
    let base = rev(&r, "HEAD");
    let target = object(&r, &[&base], "", b"target");
    let descendant = object(&r, &[&target], "", b"remote change");
    r.git(&["update-ref", "HEAD", &target]);
    r.git(&["remote", "add", "origin", "."]);
    r.git(&["remote", "add", "fork", "."]);
    r.git(&["update-ref", "refs/remotes/origin/main", &target]);
    r.git(&["update-ref", "refs/remotes/fork/upstream", &target]);
    r.git(&["branch", "--set-upstream-to=fork/upstream"]);
    let p = preview(&r.root, &target).unwrap();
    assert_eq!(p.published_on, None);
    r.git(&["update-ref", "refs/remotes/fork/main", &base]);
    assert_eq!(preview(&r.root, &target).unwrap().published_on, None);
    r.git(&["update-ref", "refs/remotes/fork/main", &descendant]);
    assert!(rename(&r.root, &target, "new", &p).is_err());
    let p = preview(&r.root, &target).unwrap();
    assert_eq!(p.published_on.as_deref(), Some("fork/main"));
    r.git(&["update-ref", "refs/remotes/fork/main", &target]);
    assert_eq!(preview(&r.root, &target).unwrap(), p);
    let renamed = rename(&r.root, &target, "new", &p).unwrap();
    assert_eq!(rev(&r, "HEAD"), renamed);
    assert_eq!(rev(&r, "fork/main"), target);
}

#[test]
fn without_an_upstream_the_origin_fetch_mapping_identifies_the_push_destination() {
    let r = repo();
    let target = rev(&r, "HEAD");
    r.git(&["remote", "add", "origin", "."]);
    r.git(&[
        "config",
        "remote.origin.fetch",
        "+refs/heads/*:refs/remotes/cache/*",
    ]);
    r.git(&["update-ref", "refs/remotes/cache/main", &target]);
    let p = preview(&r.root, &target).unwrap();
    assert_eq!(p.published_on.as_deref(), Some("origin/main"));
    r.git(&["update-ref", "-d", "refs/remotes/cache/main"]);
    let p = preview(&r.root, &target).unwrap();
    assert_eq!(p.published_on, None);
    let renamed = rename(&r.root, &target, "unpublished", &p).unwrap();
    assert_eq!(rev(&r, "HEAD"), renamed);
    assert!(
        !r.try_git(&["show-ref", "--verify", "refs/remotes/cache/main"])
            .0
    );
}

#[test]
fn refuses_signed_targets_and_signed_descendants() {
    let r = repo();
    let base = rev(&r, "HEAD");
    for header in ["gpgsig", "gpgsig-sha256"] {
        let signed = object(
            &r,
            &[&base],
            &format!("{header} signature\n continuation\n"),
            b"signed",
        );
        r.git(&["update-ref", "HEAD", &signed]);
        for (target, subject) in [(&base, "base"), (&signed, "signed")] {
            let expected = RenameCommitPreview {
                tip: signed.clone(),
                branch: "main".into(),
                subject: subject.into(),
                published_on: None,
            };
            assert!(
                preview(&r.root, target)
                    .unwrap_err()
                    .to_string()
                    .contains("signature")
            );
            assert!(
                rename(&r.root, target, "new", &expected)
                    .unwrap_err()
                    .to_string()
                    .contains("signature")
            );
            assert_eq!(rev(&r, "HEAD"), signed);
        }
    }
}

#[test]
fn refuses_changed_branch_tip_subject_busy_and_detached_states() {
    let r = repo();
    let base = rev(&r, "HEAD");
    let p = preview(&r.root, &base).unwrap();
    for invalid in ["", " \t", "two\nlines", "cr\r", "nul\0byte"] {
        assert!(rename(&r.root, &base, invalid, &p).is_err());
    }
    let mut edited = p.clone();
    edited.subject.push('!');
    assert!(rename(&r.root, &base, "new", &edited).is_err());
    r.git(&["switch", "-c", "same-tip"]);
    assert!(rename(&r.root, &base, "new", &p).is_err());
    r.git(&["switch", "main"]);
    r.write(".git/MERGE_HEAD", base.as_bytes());
    assert!(matches!(
        preview(&r.root, &base),
        Err(GitError::OperationInProgress { .. })
    ));
    assert!(matches!(
        rename(&r.root, &base, "new", &p),
        Err(GitError::OperationInProgress { .. })
    ));
    r.remove(".git/MERGE_HEAD");
    r.git(&["checkout", "--detach"]);
    assert!(matches!(
        preview(&r.root, &base),
        Err(GitError::DetachedHead { .. })
    ));
    assert!(matches!(
        rename(&r.root, &base, "new", &p),
        Err(GitError::DetachedHead { .. })
    ));
    r.git(&["switch", "main"]);
    assert_eq!(rev(&r, "HEAD"), base);
    let child = object(&r, &[&base], "", b"child");
    assert!(preview(&r.root, &child).is_err());
    r.git(&["update-ref", "HEAD", &child]);
    assert!(rename(&r.root, &base, "new", &p).is_err());
    assert_eq!(rev(&r, "HEAD"), child);
}

#[test]
fn concurrent_renames_from_the_same_preview_have_one_winner() {
    let r = repo();
    let target = rev(&r, "HEAD");
    let p = preview(&r.root, &target).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let results = std::thread::scope(|s| {
        let run = |subject| {
            barrier.wait();
            rename(&r.root, &target, subject, &p)
        };
        let a = s.spawn(move || run("one"));
        let b = s.spawn(move || run("two"));
        [a.join().unwrap(), b.join().unwrap()]
    });
    let winners: Vec<_> = results.into_iter().flatten().collect();
    assert_eq!(winners, [rev(&r, "HEAD")]);
}

#[test]
fn renames_a_merge_in_a_linked_worktree_without_moving_the_primary_branch() {
    let r = repo();
    let base = rev(&r, "HEAD");
    let left = object(&r, &[&base], "", b"left");
    let right = object(&r, &[&base], "", b"right");
    let tip = object(&r, &[&right, &left], "", b"merge");
    r.git(&["worktree", "add", "-b", "topic", "linked", &tip]);
    let root = r.root.join("linked");
    let p = preview(&root, &tip).unwrap();
    assert_eq!(p.branch, "topic");
    let new_tip = rename(&root, &tip, "renamed", &p).unwrap();
    assert_eq!(new_tip, object(&r, &[&right, &left], "", b"renamed"));
    assert_eq!(rev(&r, "topic"), new_tip);
    assert_eq!(rev(&r, "HEAD"), base);
}

#[test]
fn a_shallow_boundary_keeps_its_identity_while_later_commits_can_be_renamed() {
    let r = repo();
    let base = rev(&r, "HEAD");
    let boundary = object(&r, &[&base], "", b"boundary");
    let tip = object(&r, &[&boundary], "", b"tip");
    r.git(&["update-ref", "HEAD", &tip]);
    r.write(".git/shallow", format!("{boundary}\n").as_bytes());
    assert!(preview(&r.root, &boundary).is_err());
    let p = preview(&r.root, &tip).unwrap();
    let renamed = rename(&r.root, &tip, "new", &p).unwrap();
    assert_eq!(renamed, object(&r, &[&boundary], "", b"new"));
    assert_eq!(rev(&r, "HEAD^"), boundary);
    assert_eq!(r.git(&["rev-list", "--count", "HEAD"]).trim(), "2");
}
