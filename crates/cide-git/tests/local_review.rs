mod support;

use cide_git::{
    diff::{self, DiffRequest},
    review::{Notes, Snapshot, SourceLine, user},
};
use cide_ipc::{
    git::DiffSide,
    gitlab::{GitLabDraftAuthor, GitLabSeverity, GitLabSide},
};
use support::TempRepo;

fn note(root: &std::path::Path, path: &str, line: u32, side: GitLabSide) -> String {
    let r = cide_git::repo::open(root).unwrap();
    let raw = diff::file_diff(&r, path, DiffRequest::new(DiffSide::Combined).renames(true))
        .unwrap()
        .unwrap();
    Notes::new(root)
        .manual(
            SourceLine {
                path,
                line,
                side,
                rev: &raw.rev(),
                comparison: DiffSide::Combined,
            },
            "Check this".into(),
        )
        .unwrap()
        .id
}

#[test]
fn snapshot_includes_untracked_and_cancelled_staged_changes_and_freezes_both_sides() {
    let repo = TempRepo::new("review-snapshot");
    repo.write("a", b"before\n");
    repo.commit_all("base");
    repo.write("a", b"staged\n");
    repo.git(&["add", "a"]);
    repo.write("a", b"before\n");
    repo.write("untracked", b"new file\n");
    let status = repo.git(&["status", "--porcelain"]);
    let index = std::fs::read(repo.root.join(".git/index")).unwrap();
    let snap = Snapshot::capture(&repo.root).unwrap();
    assert_eq!(std::fs::read(repo.root.join(".git/index")).unwrap(), index);
    assert_eq!(repo.git(&["status", "--porcelain"]), status);
    repo.write("untracked", b"changed while queued\n");
    let files = snap.files(None, None).unwrap();
    assert_eq!(files.len(), 2);
    assert!(
        files
            .iter()
            .any(|(s, f)| *s == DiffSide::Staged && f.path == "a")
    );
    assert!(
        String::from_utf8_lossy(
            &files
                .iter()
                .find(|(_, f)| f.path == "untracked")
                .unwrap()
                .1
                .render()
        )
        .contains("+new file")
    );
    assert_eq!(
        std::fs::read(snap.checkout().join("untracked")).unwrap(),
        b"new file\n"
    );
    let checkout = cide_git::repo::open(&snap.checkout()).unwrap();
    let raw = diff::file_diff(&checkout, "a", DiffRequest::new(DiffSide::Staged))
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&raw.render()).contains("+staged"));
}

#[test]
fn commit_retires_only_its_change_and_rejects_late_findings() {
    let repo = TempRepo::new("review-partial");
    repo.write("src", b"first\ncontext\nlast\n");
    repo.commit_all("base");
    repo.write("src", b"FIRST\ncontext\nLAST\n");
    let first = note(&repo.root, "src", 1, GitLabSide::Old);
    let last = note(&repo.root, "src", 3, GitLabSide::New);
    let snap = Snapshot::capture(&repo.root).unwrap();
    let notes = Notes::new(&repo.root);
    notes.reply(&last, "why?".into(), user(), None).unwrap();
    assert_eq!(notes.list().unwrap().len(), 2);
    repo.write("src", b"FIRST\ncontext\nlast\n");
    repo.git(&["add", "src"]);
    repo.write("src", b"FIRST\ncontext\nLAST\n");
    assert_eq!(notes.list().unwrap().len(), 2, "staging is not a commit");
    repo.git(&["commit", "-qm", "only first"]);
    let restored = Notes::new(&repo.root).list().unwrap();
    assert_eq!(restored.len(), 1);
    assert_ne!(restored[0].draft.id, first);
    assert_eq!(restored[0].draft.id, last);
    assert_eq!(restored[0].draft.replies.len(), 1);
    assert!(
        restored[0]
            .locations
            .iter()
            .any(|p| p.line == 3 && p.comparison == DiffSide::Combined)
    );
    assert!(
        notes
            .finding(
                &snap,
                Some("src"),
                Some(1),
                GitLabSide::New,
                None,
                "late".into(),
                GitLabSeverity::Major,
                user()
            )
            .is_err()
    );
    repo.commit_all("last edit");
    assert!(notes.list().unwrap().is_empty());
}

#[test]
fn a_worktree_edit_moves_a_note_and_ambiguous_locations_are_not_guessed() {
    let repo = TempRepo::new("review-location");
    repo.write("a", b"a\nb\nc\n");
    repo.commit_all("base");
    repo.write("a", b"a\nB\nc\n");
    note(&repo.root, "a", 2, GitLabSide::New);
    let notes = Notes::new(&repo.root);
    repo.write("a", b"extra\na\nB\nc\n");
    assert!(
        notes.list().unwrap()[0]
            .locations
            .iter()
            .any(|p| p.line == 3)
    );
    repo.write("a", b"extra\na\nb\nc\n");
    assert!(notes.list().unwrap()[0].locations.is_empty());
    repo.write("unrelated", b"x");
    repo.git(&["add", "unrelated"]);
    repo.git(&["commit", "-qm", "other"]);
    assert_eq!(notes.list().unwrap().len(), 1);
}

#[test]
fn an_unborn_repository_can_review_its_first_file_and_clear_the_note_on_commit() {
    let repo = TempRepo::new("review-unborn");
    repo.write("first", b"first\n");
    let snap = Snapshot::capture(&repo.root).unwrap();
    let notes = Notes::new(&repo.root);
    notes
        .finding(
            &snap,
            None,
            None,
            GitLabSide::New,
            None,
            "General".into(),
            GitLabSeverity::Major,
            user(),
        )
        .unwrap();
    note(&repo.root, "first", 1, GitLabSide::New);
    assert_eq!(notes.list().unwrap().len(), 2);
    repo.commit_all("initial");
    assert!(notes.list().unwrap().is_empty());
}

#[test]
fn discussion_checkout_still_contains_unreachable_staged_blobs_after_source_gc() {
    let repo = TempRepo::new("review-gc");
    repo.write("src", b"original\n");
    repo.commit_all("base");
    repo.write("src", b"index only\n");
    repo.git(&["add", "src"]);
    repo.write("src", b"working\n");
    let snap = Snapshot::capture(&repo.root).unwrap();
    repo.git(&["reset", "--", "src"]);
    repo.git(&["gc", "--prune=now"]);
    let staged = Snapshot::load(&repo.root, snap.id)
        .unwrap()
        .files(Some(DiffSide::Staged), Some("src"))
        .unwrap();
    assert!(String::from_utf8_lossy(&staged[0].1.render()).contains("+index only"));
}

#[test]
fn two_adjacent_replacements_can_be_committed_line_by_line() {
    let repo = TempRepo::new("review-adjacent");
    repo.write("a", b"first\nsecond\n");
    repo.commit_all("base");
    repo.write("a", b"FIRST\nSECOND\n");
    note(&repo.root, "a", 1, GitLabSide::New);
    let remaining = note(&repo.root, "a", 2, GitLabSide::New);
    repo.write("a", b"FIRST\nsecond\n");
    repo.git(&["add", "a"]);
    repo.write("a", b"FIRST\nSECOND\n");
    repo.git(&["commit", "-qm", "one line"]);
    let notes = Notes::new(&repo.root).list().unwrap();
    assert_eq!(notes.len(), 1);
    assert_eq!(notes[0].draft.id, remaining);
    assert!(notes[0].locations.iter().any(|l| l.line == 2));
}

#[test]
fn review_preserves_an_unmerged_index_and_includes_other_working_files() {
    let repo = TempRepo::new("review-conflict");
    repo.write("conflict", b"base\n");
    repo.commit_all("base");
    repo.git(&["switch", "-qc", "other"]);
    repo.write("conflict", b"theirs\n");
    repo.commit_all("theirs");
    repo.git(&["switch", "-q", "main"]);
    repo.write("conflict", b"ours\n");
    repo.commit_all("ours");
    assert!(!repo.try_git(&["merge", "other"]).0);
    repo.write("another", b"untracked\n");
    let before = repo.git(&["ls-files", "--stage"]);
    let snapshot = Snapshot::capture(&repo.root).unwrap();
    assert_eq!(repo.git(&["ls-files", "--stage"]), before);
    let captured = std::process::Command::new("git")
        .current_dir(snapshot.checkout())
        .args(["ls-files", "--stage"])
        .output()
        .unwrap();
    assert!(captured.status.success());
    assert_eq!(captured.stdout, before.as_bytes());
    assert_eq!(
        std::fs::read(snapshot.checkout().join("conflict")).unwrap(),
        std::fs::read(repo.root.join("conflict")).unwrap()
    );
    assert_eq!(snapshot.inventory().unwrap().len(), 2);
}

#[test]
fn a_note_follows_a_renamed_change_through_commit() {
    let repo = TempRepo::new("review-renamed");
    repo.write("old", b"alpha\nbravo\ncharlie\ndelta\necho\nfoxtrot\n");
    repo.commit_all("base");
    repo.write("old", b"alpha\nBRAVO\ncharlie\ndelta\necho\nfoxtrot\n");
    note(&repo.root, "old", 2, GitLabSide::New);
    repo.git(&["mv", "old", "new"]);
    let notes = Notes::new(&repo.root);
    assert!(
        notes.list().unwrap()[0]
            .locations
            .iter()
            .any(|l| l.path == "new" && l.line == 2)
    );
    repo.commit_all("rename and edit");
    assert!(notes.list().unwrap().is_empty());
}

#[test]
fn discussion_resumes_the_original_snapshot_and_only_its_reviewer_owns_the_finding() {
    let repo = TempRepo::new("review-discussion");
    repo.write("src", b"before\n");
    repo.commit_all("base");
    repo.write("src", b"staged\n");
    repo.git(&["add", "src"]);
    repo.write("src", b"worktree\n");
    let snap = Snapshot::capture(&repo.root).unwrap();
    let author = GitLabDraftAuthor {
        label: "Reviewer".into(),
        run: Some("first run".into()),
        harness: Some(cide_ipc::Harness::Claude),
        conversation: Some("original conversation".into()),
    };
    let notes = Notes::new(&repo.root);
    let finding = notes
        .finding(
            &snap,
            Some("src"),
            Some(1),
            GitLabSide::New,
            Some(DiffSide::Staged),
            "Check staged version".into(),
            GitLabSeverity::Major,
            author.clone(),
        )
        .unwrap();
    let loc = &notes.list().unwrap()[0].locations;
    assert_eq!(loc.len(), 1);
    assert_eq!(loc[0].comparison, DiffSide::Staged);
    assert!(notes.remove(&finding.id, Some("different run")).is_err());
    notes
        .reply(&finding.id, "Why?".into(), user(), None)
        .unwrap();
    let (draft, snapshot_id) = Notes::new(&repo.root).discussion(&finding.id).unwrap();
    assert_eq!(draft.author.conversation, author.conversation);
    assert_eq!(draft.head_sha, repo.git(&["rev-parse", "HEAD"]).trim());
    Snapshot::prune(&repo.root, &notes.saved_snapshots().unwrap()).unwrap();
    assert_eq!(Snapshot::load(&repo.root, snapshot_id).unwrap(), snap);
    notes.reassign("first run", "resumed").unwrap();
    notes
        .reply(
            &finding.id,
            "Because…".into(),
            GitLabDraftAuthor {
                run: Some("resumed".into()),
                ..author
            },
            Some("resumed"),
        )
        .unwrap();
    assert_eq!(notes.drafts().unwrap()[0].replies.len(), 2);
    repo.git(&["commit", "-qm", "staged change"]);
    assert!(notes.drafts().unwrap().is_empty());
    Snapshot::prune(&repo.root, &notes.saved_snapshots().unwrap()).unwrap();
    assert!(!snap.checkout().exists());
}

#[test]
fn a_commit_amended_while_closed_retires_its_note_on_reopen() {
    for panel in [false, true] {
        let repo = TempRepo::new("review-amended");
        repo.write("tracked", b"initial\n");
        repo.commit_all("base");
        repo.write("tracked", b"amended\n");
        note(&repo.root, "tracked", 1, GitLabSide::New);
        if panel {
            cide_git::commit::commit(
                &repo.root,
                &cide_ipc::git::CommitRequest {
                    amend: true,
                    amend_of: None,
                    message: "amended".into(),
                    force: false,
                    changelist: None,
                    selections: Some(vec![cide_ipc::git::PathSelection::whole("tracked")]),
                },
            )
            .unwrap();
        } else {
            repo.git(&["commit", "-qam", "amended", "--amend"]);
        }
        repo.write("later", b"new file\n");
        repo.commit_all("later");
        assert!(Notes::new(&repo.root).list().unwrap().is_empty());
    }
}
