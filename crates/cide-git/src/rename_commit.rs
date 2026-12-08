//! Change a log row's subject without replaying patches. Each replacement commit has the
//! original object's bytes apart from the target's first message line and affected parent IDs.
//! The objects stay unreachable until one ref update publishes the entire rewritten DAG.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::Path;

use cide_ipc::git::GitError;
use cide_ipc::history::RenameCommitPreview;
use encoding_rs::{Encoding, UTF_8, mem};
use git2::{Branch, Commit, Direction, ErrorCode, ObjectType, Oid, Repository, Sort};
use indexmap::IndexSet;

use crate::{Result, Wrap, push, repo};

/// Preview a full commit OID selected in the log. This also checks every affected signature.
pub fn preview(root: &Path, target: &str) -> Result<RenameCommitPreview> {
    let repo = repo::open(root)?;
    let target = target_commit(&repo, target)?;
    let (preview, _) = snapshot(&repo, &target)?;
    affected(&repo, &target, Oid::from_str(&preview.tip).wrap()?)?;
    Ok(preview)
}

/// Replace the subject and return the replacement target's OID, which can differ from the new tip.
pub fn rename(
    root: &Path,
    target: &str,
    subject: &str,
    expected: &RenameCommitPreview,
) -> Result<String> {
    if subject.trim().is_empty() || subject.contains(['\n', '\r', '\0']) {
        return Err(refusal("Enter a nonempty, single-line commit subject."));
    }
    let repo = repo::open(root)?;
    let target = target_commit(&repo, target)?;
    let (current, tracking) = snapshot(&repo, &target)?;
    if current != *expected {
        return Err(stale());
    }
    let tip = Oid::from_str(&current.tip).wrap()?;
    let commits = affected(&repo, &target, tip)?;
    let subject = SubjectEncoding::of(&target)?.encode(subject)?;

    let odb = repo.odb().wrap()?;
    let mut replacements = HashMap::new();
    for oid in commits {
        let original = odb.read(oid).wrap()?;
        let bytes = rewrite(
            original.data(),
            &replacements,
            (oid == target.id()).then_some(&subject),
        )?;
        let replacement = odb.write(ObjectType::Commit, &bytes).wrap()?;
        replacements.insert(oid, replacement);
    }

    // Keep HEAD locked through the branch update. Checking the old tip alone would allow
    // switching to another branch at the same commit while the objects were being written.
    // These guard locks are dropped *after* the single write transaction has committed.
    let branch_ref = format!("refs/heads/{}", current.branch);
    let mut guards = repo.transaction().wrap()?;
    guards.lock_ref("HEAD").wrap()?;
    if let Some(reference) = tracking.as_deref()
        && reference != branch_ref
    {
        guards.lock_ref(reference).wrap()?;
    }
    let mut update = repo.transaction().wrap()?;
    update.lock_ref(&branch_ref).wrap()?;
    let (locked, locked_tracking) = snapshot(&repo, &target)?;
    if locked != *expected || locked_tracking != tracking {
        return Err(stale());
    }
    if replacements[&tip] != tip {
        update
            .set_target(&branch_ref, replacements[&tip], None, "rename commit")
            .wrap()?;
        update.commit().wrap()?;
    }
    Ok(replacements[&target.id()].to_string())
}

fn stale() -> GitError {
    refusal("The rename preview has changed. Preview the commit again.")
}

fn refusal(detail: &str) -> GitError {
    GitError::Git {
        detail: detail.into(),
    }
}

fn target_commit<'r>(repo: &'r Repository, target: &str) -> Result<Commit<'r>> {
    // The preview has no target field. Its separate target argument must identify an
    // immutable log row across both calls, even if a branch or tag moves between them.
    Oid::from_str(target)
        .ok()
        .filter(|id| id.to_string().len() == target.len())
        .and_then(|id| repo.find_commit(id).ok())
        .ok_or_else(|| GitError::NoSuchCommit { rev: target.into() })
}

fn snapshot(
    repo: &Repository,
    target: &Commit<'_>,
) -> Result<(RenameCommitPreview, Option<String>)> {
    if let Some(operation) = repo::operation_in_progress(repo) {
        return Err(GitError::OperationInProgress { operation });
    }
    if repo.path().join("sequencer").is_dir() || repo.path().join("index.lock").exists() {
        return Err(refusal("The repository is busy."));
    }
    let head = match repo.head() {
        Err(err) if err.code() == ErrorCode::UnbornBranch => return Err(GitError::Unborn),
        result => result.wrap()?,
    };
    let tip = head.peel_to_commit().wrap()?.id();
    if !head.is_branch() {
        return Err(GitError::DetachedHead {
            head: tip.to_string()[..8].into(),
        });
    }
    let branch = head.shorthand().wrap()?.to_owned();
    let upstream = Branch::wrap(head)
        .upstream()
        .ok()
        .and_then(|b| b.name().ok().flatten().map(str::to_owned));
    let remote = push::default_remote(repo, &upstream);
    // Cide pushes heads/<branch> to the same name, even if its pull upstream has another
    // name. Map that destination through the remote's fetch refspec to find the local copy.
    let tracking = tracking_ref(repo, &remote, &branch)?;
    let published_on = match tracking.as_deref().map(|name| repo.refname_to_id(name)) {
        Some(Ok(id))
            if id == target.id() || repo.graph_descendant_of(id, target.id()).wrap()? =>
        {
            Some(format!("{remote}/{branch}"))
        }
        Some(Err(e)) if e.code() != ErrorCode::NotFound => return Err(e).wrap(),
        _ => None,
    };
    let message = target.message_raw_bytes();
    let subject = SubjectEncoding::of(target)?.decode(&message[..subject_len(message)]);
    Ok((
        RenameCommitPreview {
            branch,
            tip: tip.to_string(),
            subject: subject.into_owned(),
            published_on,
        },
        tracking,
    ))
}

fn tracking_ref(repo: &Repository, remote: &str, branch: &str) -> Result<Option<String>> {
    let remote = match repo.find_remote(remote) {
        Err(e) if e.code() == ErrorCode::NotFound => return Ok(None),
        result => result.wrap()?,
    };
    let destination = format!("refs/heads/{branch}");
    for spec in remote.refspecs() {
        if spec.direction() == Direction::Fetch
            && spec.src_matches(&destination)
            && spec
                .str()
                .wrap()?
                .split_once(':')
                .is_some_and(|(_, dst)| !dst.is_empty())
        {
            let name = spec.transform(&destination).wrap()?;
            return Ok(Some(name.as_str().wrap()?.to_owned()));
        }
    }
    Ok(None)
}

// Git stores an IANA encoding label. Web decoders treat Latin-1 and ASCII as Windows-1252,
// which would let e.g. a euro sign through on a commit that cannot represent it.
enum SubjectEncoding {
    Ascii,
    Latin1,
    Other(&'static Encoding),
}

impl SubjectEncoding {
    fn of(commit: &Commit<'_>) -> Result<Self> {
        let Some(label) = commit.message_encoding().wrap()? else {
            return Ok(Self::Other(UTF_8));
        };
        match label.to_ascii_lowercase().as_str() {
            "us-ascii" | "ascii" | "ansi_x3.4-1968" => Ok(Self::Ascii),
            "iso-8859-1" | "iso8859-1" | "latin1" | "latin-1" => Ok(Self::Latin1),
            _ => Encoding::for_label_no_replacement(label.as_bytes())
                .filter(|enc| enc.is_ascii_compatible())
                .map(Self::Other)
                .ok_or_else(|| refusal(&format!("Unsupported commit message encoding: {label}"))),
        }
    }

    fn decode<'a>(&self, bytes: &'a [u8]) -> Cow<'a, str> {
        match self {
            Self::Ascii => String::from_utf8_lossy(bytes),
            Self::Latin1 => mem::decode_latin1(bytes),
            Self::Other(enc) => enc.decode_without_bom_handling(bytes).0,
        }
    }

    fn encode<'a>(&self, text: &'a str) -> Result<Cow<'a, [u8]>> {
        match self {
            Self::Ascii if text.is_ascii() => return Ok(Cow::Borrowed(text.as_bytes())),
            Self::Latin1 if mem::is_str_latin1(text) => return Ok(mem::encode_latin1_lossy(text)),
            Self::Other(enc) => {
                let (encoded, _, errors) = enc.encode(text);
                if !errors {
                    return Ok(encoded);
                }
            }
            _ => {}
        }
        Err(refusal(
            "The subject cannot be stored in this commit's encoding.",
        ))
    }
}

fn subject_len(message: &[u8]) -> usize {
    let first = message
        .split(|&byte| byte == b'\n')
        .next()
        .unwrap_or_default();
    first.strip_suffix(b"\r").unwrap_or(first).len()
}

/// Select descendants of target among ancestors of tip, with parents before children.
/// Hiding target's history keeps renaming a recent row cheap on a long-lived branch.
fn affected(repo: &Repository, target: &Commit<'_>, tip: Oid) -> Result<IndexSet<Oid>> {
    check_rewritable(target)?;
    let mut selected = IndexSet::from([target.id()]);
    if tip == target.id() {
        return Ok(selected);
    }
    let mut walk = repo.revwalk().wrap()?;
    walk.set_sorting(Sort::TOPOLOGICAL | Sort::REVERSE).wrap()?;
    walk.push(tip).wrap()?;
    walk.hide(target.id()).wrap()?;
    for entry in walk {
        let commit = repo.find_commit(entry.wrap()?).wrap()?;
        if commit.parent_ids().any(|id| selected.contains(&id)) {
            check_rewritable(&commit)?;
            selected.insert(commit.id());
        }
    }
    if !selected.contains(&tip) {
        return Err(refusal(
            "The commit is outside the current branch's history.",
        ));
    }
    Ok(selected)
}

fn check_rewritable(commit: &Commit<'_>) -> Result<()> {
    let headers = commit.raw_header_bytes().split(|&b| b == b'\n');
    let signed = headers.clone().any(|line| {
        matches!(
            line.split(|&b| b == b' ').next(),
            Some(b"gpgsig" | b"gpgsig-sha256" | b"gpgsig-sha1")
        )
    });
    if signed {
        return Err(refusal(&format!(
            "Renaming would invalidate the signature on commit {}.",
            commit.id()
        )));
    }
    // A shallow boundary or graft is keyed by the original ID. Copying its raw parents
    // into a new object would change the visible history or break the walk.
    let raw_parents = headers.filter_map(|line| line.strip_prefix(b"parent "));
    let parents_match = raw_parents
        .map(parse_parent)
        .collect::<Result<Vec<_>>>()?
        .into_iter()
        .eq(commit.parent_ids());
    if !parents_match {
        return Err(refusal("Cannot rewrite a shallow or grafted commit."));
    }
    Ok(())
}

fn parse_parent(bytes: &[u8]) -> Result<Oid> {
    let hex = std::str::from_utf8(bytes).map_err(|_| refusal("Invalid commit parent."))?;
    Oid::from_str(hex).wrap()
}

fn rewrite(
    raw: &[u8],
    replacements: &HashMap<Oid, Oid>,
    subject: Option<&[u8]>,
) -> Result<Vec<u8>> {
    let boundary = raw
        .windows(2)
        .position(|w| w == b"\n\n")
        .ok_or_else(|| refusal("The commit is missing its message separator."))?;
    let (headers, message) = raw.split_at(boundary + 2);
    let mut bytes = headers.to_vec();
    for line in bytes.split_mut(|&b| b == b'\n') {
        if line.starts_with(b"parent ") {
            let parent = &mut line[b"parent ".len()..];
            if parent.len() != 40 {
                return Err(refusal("Invalid commit parent."));
            }
            let old = parse_parent(parent)?;
            if let Some(new) = replacements.get(&old) {
                parent.copy_from_slice(new.to_string().as_bytes());
            }
        }
    }
    if let Some(subject) = subject {
        bytes.extend_from_slice(subject);
        bytes.extend_from_slice(&message[subject_len(message)..]);
    } else {
        bytes.extend_from_slice(message);
    }
    Ok(bytes)
}
