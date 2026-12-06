use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};

use cide_ipc::{
    git::{DiffSide, LocalReviewLocation, LocalReviewNote},
    gitlab::{GitLabDraft, GitLabDraftAuthor, GitLabDraftReply, GitLabSeverity, GitLabSide},
};
use git2::{Oid, Repository};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{Result, Snapshot, snapshot::tree_diff};
use crate::{
    diff::{self, DiffRequest, RawFile, RawLine},
    sidecar,
};

pub(super) fn head(repo: &Repository) -> Result<Option<String>> {
    match repo.head() {
        Ok(head) => Ok(Some(head.peel_to_commit()?.id().to_string())),
        Err(e)
            if matches!(
                e.code(),
                git2::ErrorCode::UnbornBranch | git2::ErrorCode::NotFound
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

pub fn user() -> GitLabDraftAuthor {
    GitLabDraftAuthor {
        label: "You".into(),
        run: None,
        harness: None,
        conversation: None,
    }
}

pub fn key(root: &Path) -> String {
    format!("local:{}", crate::repo::repo_id(root))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn check_body(body: &str) -> Result<()> {
    if body.trim().is_empty() {
        return Err("Enter a note first".into());
    }
    if body.len() > 64 * 1024 {
        return Err("A note is limited to 64 KiB".into());
    }
    Ok(())
}

pub struct SourceLine<'a> {
    pub path: &'a str,
    pub comparison: DiffSide,
    pub side: GitLabSide,
    pub line: u32,
    pub rev: &'a str,
}

/// A context-free run of changed lines. Context and position distinguish repeated edits.
/// Digests keep the sidecar small and avoid persisting source text in notes.
#[derive(Debug, PartialEq, Eq, Clone, Serialize, Deserialize)]
struct Change {
    path: String,
    #[serde(default)]
    old_path: Option<String>,
    old: Vec<u64>,
    new: Vec<u64>,
    old_start: u32,
    new_start: u32,
    before: Option<u64>,
    after: Option<u64>,
    whole: Option<String>,
}

fn digest(bytes: &[u8]) -> u64 {
    u64::from_le_bytes(blake3::hash(bytes).as_bytes()[..8].try_into().unwrap())
}

fn changes(file: &RawFile) -> Vec<Change> {
    let mut changes = vec![];
    for hunk in &file.hunks {
        let mut old = hunk.old_start + u32::from(hunk.old_lines == 0);
        let mut new = hunk.new_start + u32::from(hunk.new_lines == 0);
        let mut lines = hunk.lines.iter().peekable();
        let mut before = None;
        while let Some(line) = lines.peek() {
            if !line.is_change() {
                before = Some(digest(&line.content));
                old += 1;
                new += 1;
                lines.next();
                continue;
            }
            let mut change = Change {
                path: file.path.clone(),
                old_path: file.old_path.clone(),
                old: vec![],
                new: vec![],
                old_start: old,
                new_start: new,
                before,
                after: None,
                whole: None,
            };
            while let Some(line) = lines.next_if(|l| l.is_change()) {
                if line.origin == b'-' {
                    change.old.push(digest(&line.content));
                    old += 1;
                } else {
                    change.new.push(digest(&line.content));
                    new += 1;
                }
            }
            change.after = lines.peek().map(|l| digest(&l.content));
            changes.push(change);
        }
    }
    if changes.is_empty() {
        changes.push(Change {
            path: file.path.clone(),
            old_path: file.old_path.clone(),
            old: vec![],
            new: vec![],
            old_start: 1,
            new_start: 1,
            before: None,
            after: None,
            whole: Some(file.rev()),
        });
    }
    changes
}

impl Change {
    fn same_file(&self, other: &Self) -> bool {
        self.path == other.path
            || other.old_path.as_ref() == Some(&self.path)
            || self.old_path.as_ref() == Some(&other.path)
    }

    fn side(&self, side: GitLabSide) -> (u32, &[u64]) {
        match side {
            GitLabSide::Old => (self.old_start, &self.old),
            GitLabSide::New => (self.new_start, &self.new),
        }
    }

    fn distance(&self, side: GitLabSide, line: u32) -> u32 {
        let (start, text) = self.side(side);
        line.abs_diff(line.clamp(start, start + text.len().max(1) as u32 - 1))
    }

    /// Find a unique corresponding edit. An original-base coordinate can break ties when
    /// comparing commits against that exact base. A nearby repeated line alone cannot.
    fn locate<'a>(&self, candidates: &'a [Change], same_base: bool) -> Option<&'a Change> {
        let mut best = None;
        let mut best_score = 0;
        for c in candidates.iter().filter(|c| self.same_file(c)) {
            let at_base = c.old_start == self.old_start;
            let surrounds = u8::from(self.before.is_some() && self.before == c.before)
                + u8::from(self.after.is_some() && self.after == c.after);
            let exact = self.old == c.old && self.new == c.new && self.whole == c.whole;
            let within = |a: &[u64], b: &[u64]| a.is_empty() || b.windows(a.len()).any(|w| w == a);
            if !(exact
                || self.whole.is_none() && within(&self.old, &c.old) && within(&self.new, &c.new))
            {
                continue;
            }
            if same_base
                && !at_base
                && !(c.old_start <= self.old_start
                    && self.old_start < c.old_start + c.old.len() as u32)
            {
                continue;
            }
            let score = 1 + surrounds + u8::from(exact) * 4 + u8::from(at_base && same_base) * 8;
            if score >= best_score {
                best = (score > best_score).then_some(c);
                best_score = score;
            }
        }
        best
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Anchor {
    /// Offset from the start of the associated edit, including context lines.
    offset: i64,
    text: u64,
    comparison: DiffSide,
}

impl Anchor {
    /// A partial commit can split a replacement into smaller runs, even inside one hunk.
    /// Track the selected changed line through that split. On an unchanged context line
    /// the associated edit, together with the line's offset and content, is the anchor.
    fn project(
        &self,
        original: &Change,
        side: GitLabSide,
        candidates: &[Change],
        same_base: bool,
    ) -> Option<u32> {
        if let Some(found) = original.locate(candidates, same_base)
            && original.old == found.old
            && original.new == found.new
        {
            return u32::try_from(i64::from(found.side(side).0) + self.offset).ok();
        }
        let offset = usize::try_from(self.offset).ok()?;
        let needle = *original.side(side).1.get(offset)?;
        let base_line = original.old_start + offset.min(original.old.len()) as u32;
        let mut best = None;
        let mut best_score = 0;
        for change in candidates.iter().filter(|c| original.same_file(c)) {
            let (start, text) = change.side(side);
            let near_base = (change.old_start..=change.old_start + change.old.len() as u32)
                .contains(&base_line);
            if same_base && !near_base {
                continue;
            }
            for (i, _) in text.iter().enumerate().filter(|(_, l)| **l == needle) {
                let line = start + i as u32;
                if same_base && side == GitLabSide::Old && line != base_line {
                    continue;
                }
                let context =
                    u8::from(original.before.is_some() && original.before == change.before)
                        + u8::from(original.after.is_some() && original.after == change.after);
                if !same_base && !near_base && context == 0 {
                    continue;
                }
                let score = 1 + context + u8::from(same_base && near_base) * 4;
                if score >= best_score {
                    best = (score > best_score).then_some(line);
                    best_score = score;
                }
            }
        }
        best
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Thread {
    draft: GitLabDraft,
    snapshot: Option<Uuid>,
    base: Option<String>,
    checked: Option<String>,
    remaining: Vec<Change>,
    anchor: Option<Anchor>,
}

pub struct NoteEdit {
    pub body: Option<String>,
    pub severity: Option<GitLabSeverity>,
}

fn raw_line(file: &RawFile, side: GitLabSide, line: u32) -> Option<&RawLine> {
    file.hunks
        .iter()
        .flat_map(|h| &h.lines)
        .find(|l| match side {
            GitLabSide::Old => l.old_lineno == Some(line),
            GitLabSide::New => l.new_lineno == Some(line),
        })
}

fn text_hash(content: &[u8]) -> u64 {
    let text = content.strip_suffix(b"\n").unwrap_or(content);
    digest(text.strip_suffix(b"\r").unwrap_or(text))
}

fn line_hash(
    repo: &Repository,
    file: &RawFile,
    comparison: DiffSide,
    side: GitLabSide,
    line: u32,
) -> Option<u64> {
    if let Some(raw) = raw_line(file, side, line) {
        return Some(text_hash(&raw.content));
    }
    let texts = diff::side_texts(repo, file, comparison);
    let text = match side {
        GitLabSide::Old => texts.old_text,
        GitLabSide::New => texts.new_text,
    }?;
    text.lines()
        .nth(line.checked_sub(1)? as usize)
        .map(|s| digest(s.as_bytes()))
}

struct NewNote {
    base: Option<String>,
    snapshot: Option<Uuid>,
    changes: Vec<Change>,
    anchor: Option<AnchoredLine>,
    author: GitLabDraftAuthor,
    severity: GitLabSeverity,
    body: String,
}

struct AnchoredLine {
    path: String,
    old_path: Option<String>,
    side: GitLabSide,
    line: u32,
    anchor: Anchor,
}

fn anchor(
    repo: &Repository,
    file: &RawFile,
    comparison: DiffSide,
    side: GitLabSide,
    line: u32,
) -> Result<(Change, Anchor)> {
    let change = changes(file)
        .into_iter()
        .min_by_key(|c| c.distance(side, line))
        .ok_or("No change at this location")?;
    let text =
        line_hash(repo, file, comparison, side, line).ok_or("That line is outside the diff")?;
    let offset = i64::from(line) - i64::from(change.side(side).0);
    Ok((
        change,
        Anchor {
            offset,
            text,
            comparison,
        },
    ))
}

pub struct Notes {
    root: PathBuf,
}
static STORE: Mutex<()> = Mutex::new(());

impl Notes {
    pub fn new(root: &Path) -> Self {
        Self { root: root.into() }
    }

    /// The agent bridge and all windows share this transaction. A refused write never
    /// publishes an in-memory change. Opening after an external commit also reconciles.
    fn with<T>(&self, op: impl FnOnce(&Repository, &mut Vec<Thread>) -> Result<T>) -> Result<T> {
        let _lock = STORE.lock().unwrap_or_else(|e| e.into_inner());
        let path = sidecar::repo_dir(&self.root).join("review-notes.json");
        let mut threads: Vec<Thread> = sidecar::read_opt(&path)?
            .map(|b| serde_json::from_slice(&b))
            .transpose()?
            .unwrap_or_default();
        let before = threads.clone();
        let repo = crate::repo::open(&self.root)?;
        reconcile(&repo, &mut threads)?;
        let result = op(&repo, &mut threads);
        if threads != before {
            sidecar::write_atomic(&path, &serde_json::to_vec(&threads)?)?;
        }
        result
    }

    pub fn list(&self) -> Result<Vec<LocalReviewNote>> {
        self.with(|repo, threads| {
            let head = head(repo)?;
            let mut files = HashMap::new();
            let renames = if threads.iter().any(|t| t.anchor.is_some()) {
                crate::rename::collect(repo)?
            } else {
                vec![]
            };
            threads
                .iter()
                .map(|t| {
                    let mut locations = vec![];
                    if let (Some(a), Some(side), Some(change)) =
                        (&t.anchor, t.draft.side, t.remaining.first())
                    {
                        for comparison in [DiffSide::Combined, DiffSide::Staged, DiffSide::Unstaged]
                        {
                            let file = match files.entry((change.path.clone(), comparison)) {
                                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                                std::collections::hash_map::Entry::Vacant(e) => {
                                    let rename = renames.iter().find(|r| {
                                        r.current == change.path
                                            || r.head.as_ref() == Some(&change.path)
                                            || r.index.as_ref() == Some(&change.path)
                                    });
                                    let path =
                                        rename.map_or(change.path.as_str(), |r| match comparison {
                                            DiffSide::Staged => {
                                                r.index.as_deref().unwrap_or(&r.current)
                                            }
                                            _ => &r.current,
                                        });
                                    let raw = diff::file_diff_at(
                                        repo,
                                        path,
                                        DiffRequest::new(comparison).renames(true),
                                        rename.and_then(|r| r.endpoints(comparison)),
                                    )?;
                                    e.insert(raw.map(|f| (changes(&f), f.rev(), f)))
                                }
                            };
                            let Some((all, rev, file)) = file.as_ref() else {
                                continue;
                            };
                            let same_base = t.base == head
                                && comparison != DiffSide::Unstaged
                                && a.comparison != DiffSide::Unstaged;
                            let Some(line) = a.project(change, side, all, same_base) else {
                                continue;
                            };
                            if line_hash(repo, file, comparison, side, line) == Some(a.text) {
                                locations.push(LocalReviewLocation {
                                    comparison,
                                    path: file.path.clone(),
                                    side,
                                    line,
                                    rev: rev.clone(),
                                });
                            }
                        }
                    }
                    Ok(LocalReviewNote {
                        draft: t.draft.clone(),
                        locations,
                    })
                })
                .collect()
        })
    }

    pub fn drafts(&self) -> Result<Vec<GitLabDraft>> {
        self.with(|_, threads| Ok(threads.iter().map(|t| t.draft.clone()).collect()))
    }

    pub fn saved_snapshots(&self) -> Result<Vec<Uuid>> {
        self.with(|_, threads| Ok(threads.iter().filter_map(|t| t.snapshot).collect()))
    }

    pub fn discussion(&self, id: &str) -> Result<(GitLabDraft, Uuid)> {
        self.with(|_, threads| {
            let thread = threads
                .iter()
                .find(|t| t.draft.id == id)
                .ok_or("This finding has been removed")?;
            Ok((
                thread.draft.clone(),
                thread
                    .snapshot
                    .ok_or("Only agent findings have a reviewer to discuss them with")?,
            ))
        })
    }

    pub fn manual(&self, point: SourceLine<'_>, body: String) -> Result<GitLabDraft> {
        let repo = crate::repo::open(&self.root)?;
        let base = head(&repo)?;
        let raw = diff::file_diff(
            &repo,
            point.path,
            DiffRequest::new(point.comparison).renames(true),
        )?
        .ok_or("The change has moved")?;
        if raw.rev() != point.rev {
            return Err("The diff changed. Reopen this line to leave a note.".into());
        }
        let (change, anchor) = anchor(&repo, &raw, point.comparison, point.side, point.line)?;
        self.insert(NewNote {
            base,
            snapshot: None,
            changes: vec![change],
            anchor: Some(AnchoredLine {
                path: raw.path,
                old_path: raw.old_path,
                side: point.side,
                line: point.line,
                anchor,
            }),
            body,
            author: user(),
            severity: GitLabSeverity::Suggestion,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn finding(
        &self,
        snapshot: &Snapshot,
        path: Option<&str>,
        line: Option<u32>,
        side: GitLabSide,
        comparison: Option<DiffSide>,
        body: String,
        severity: GitLabSeverity,
        author: GitLabDraftAuthor,
    ) -> Result<GitLabDraft> {
        let files = snapshot.files(comparison, path)?;
        let (changes, anchored) = match (path, line) {
            (None, None) => (files.iter().flat_map(|(_, f)| changes(f)).collect(), None),
            (Some(path), Some(line)) => {
                let (cmp, file) = files
                    .iter()
                    .find(|(_, f)| f.path == path)
                    .or_else(|| files.first())
                    .ok_or("File is outside this review")?;
                let repo = Repository::open(snapshot.checkout())?;
                if raw_line(file, side, line).is_none() {
                    return Err("Choose a line in a reviewed hunk".into());
                }
                let (c, a) = anchor(&repo, file, *cmp, side, line)?;
                (
                    vec![c],
                    Some(AnchoredLine {
                        path: file.path.clone(),
                        old_path: file.old_path.clone(),
                        side,
                        line,
                        anchor: a,
                    }),
                )
            }
            _ => return Err("Supply both path and line, or neither for a repository note".into()),
        };
        self.insert(NewNote {
            base: snapshot.base.clone(),
            snapshot: Some(snapshot.id),
            changes,
            anchor: anchored,
            author,
            severity,
            body,
        })
    }

    fn insert(&self, note: NewNote) -> Result<GitLabDraft> {
        check_body(&note.body)?;
        let (path, old_path, side, line, anchor) = match note.anchor {
            Some(p) => (
                Some(p.path),
                p.old_path,
                Some(p.side),
                Some(p.line),
                Some(p.anchor),
            ),
            None => (None, None, None, None, None),
        };
        let draft = GitLabDraft {
            id: Uuid::new_v4().to_string(),
            review: key(&self.root),
            author: note.author,
            body: note.body,
            severity: note.severity,
            path,
            old_path,
            side,
            line,
            position: None,
            head_sha: note.base.clone().unwrap_or_default(),
            created_unix_ms: now_ms(),
            replies: vec![],
        };
        self.with(|repo, threads| {
            let mut pending = vec![Thread {
                draft: draft.clone(),
                snapshot: note.snapshot,
                checked: note.base.clone(),
                base: note.base,
                remaining: note.changes,
                anchor,
            }];
            reconcile(repo, &mut pending)?;
            if pending.is_empty() {
                return Err("This change has already been committed".into());
            }
            threads.extend(pending);
            Ok(draft)
        })
    }

    fn update(
        &self,
        id: &str,
        owner: Option<&str>,
        f: impl FnOnce(&mut GitLabDraft),
    ) -> Result<GitLabDraft> {
        self.with(|_, threads| {
            let t = threads
                .iter_mut()
                .find(|t| t.draft.id == id)
                .ok_or("This note has been removed or its change was committed")?;
            check_owner(&t.draft, owner)?;
            f(&mut t.draft);
            Ok(t.draft.clone())
        })
    }

    pub fn edit(&self, id: &str, edit: NoteEdit, owner: Option<&str>) -> Result<GitLabDraft> {
        if let Some(body) = &edit.body {
            check_body(body)?;
        }
        self.update(id, owner, |d| {
            if let Some(body) = edit.body {
                d.body = body;
            }
            if let Some(severity) = edit.severity {
                d.severity = severity;
            }
        })
    }

    pub fn reply(
        &self,
        id: &str,
        body: String,
        author: GitLabDraftAuthor,
        owner: Option<&str>,
    ) -> Result<GitLabDraft> {
        check_body(&body)?;
        self.update(id, owner, |d| {
            if owner.is_some() && author.conversation.is_some() {
                d.author.conversation.clone_from(&author.conversation);
            }
            d.replies.push(GitLabDraftReply {
                id: Uuid::new_v4().to_string(),
                body,
                author,
                created_unix_ms: now_ms(),
            })
        })
    }

    pub fn remove(&self, id: &str, owner: Option<&str>) -> Result<()> {
        self.with(|_, threads| {
            if let Some(idx) = threads.iter().position(|t| t.draft.id == id) {
                check_owner(&threads[idx].draft, owner)?;
                threads.remove(idx);
            }
            Ok(())
        })
    }

    pub fn reassign(&self, from: &str, to: &str) -> Result<()> {
        self.with(|_, threads| {
            for t in threads
                .iter_mut()
                .filter(|t| t.draft.author.run.as_deref() == Some(from))
            {
                t.draft.author.run = Some(to.into());
            }
            Ok(())
        })
    }
}

fn check_owner(d: &GitLabDraft, owner: Option<&str>) -> Result<()> {
    if owner.is_some() && owner != d.author.run.as_deref() {
        return Err("Only the author or the user may change this note".into());
    }
    Ok(())
}

/// Reopening a project can mean walking many intermediate commits. Only materialize
/// patches for files with outstanding notes, checking both endpoints after rename detection.
fn committed_changes(
    repo: &Repository,
    from: Option<&git2::Tree<'_>>,
    to: &git2::Tree<'_>,
    paths: &HashSet<String>,
) -> Result<Vec<Change>> {
    let diff = tree_diff(repo, from, to)?;
    let mut result = vec![];
    for (i, delta) in diff.deltas().enumerate() {
        let relevant = [delta.old_file(), delta.new_file()].iter().any(|f| {
            f.path_bytes()
                .is_some_and(|p| paths.contains(String::from_utf8_lossy(p).as_ref()))
        });
        if relevant && let Some(file) = diff::raw_file_at(&diff, i)? {
            result.extend(changes(&file));
        }
    }
    Ok(result)
}

/// Command-line Git labels an amend in the reflog. The Git panel uses libgit2,
/// which labels it like any other commit. Both record the exact old and new tips,
/// and an amend preserves the parent list. Checkout and reset entries must not qualify.
fn amended_on_branch(repo: &Repository, previous: Oid, tip: Oid) -> Option<Oid> {
    let parents: Vec<_> = repo.find_commit(previous).ok()?.parent_ids().collect();
    let branch = repo.head().ok();
    for name in std::iter::once("HEAD").chain(branch.as_ref().and_then(|b| b.name().ok())) {
        let Ok(log) = repo.reflog(name) else { continue };
        let mut current = previous;
        for i in (0..log.len()).rev() {
            let entry = log.get(i)?;
            if entry.id_old() != current
                || !entry
                    .message()
                    .ok()
                    .flatten()
                    .is_some_and(|s| s.starts_with("commit:") || s.starts_with("commit ("))
            {
                continue;
            }
            let Ok(new) = repo.find_commit(entry.id_new()) else {
                continue;
            };
            if !new.parent_ids().eq(parents.iter().copied()) {
                continue;
            }
            current = new.id();
            if current == tip || repo.graph_descendant_of(tip, current).unwrap_or(false) {
                return Some(current);
            }
        }
    }
    None
}

fn reconcile(repo: &Repository, threads: &mut Vec<Thread>) -> Result<()> {
    if threads.is_empty() {
        return Ok(());
    }
    let Some(tip) = head(repo)? else {
        return Ok(());
    };
    if threads.iter().all(|t| t.checked.as_ref() == Some(&tip)) {
        return Ok(());
    }
    let paths = threads
        .iter()
        .flat_map(|t| &t.remaining)
        .flat_map(|c| std::iter::once(c.path.clone()).chain(c.old_path.clone()))
        .collect();
    let mut deltas = HashMap::new();
    let tip_oid = Oid::from_str(&tip)?;
    for thread in threads
        .iter_mut()
        .filter(|t| t.checked.as_ref() != Some(&tip))
    {
        // Follow first-parent history so a branch switch or a hard reset is not mistaken
        // for committing a change. Look at intermediate trees too (including after restart).
        if let Some(previous) = &thread.checked {
            let previous = Oid::from_str(previous)?;
            if !repo.graph_descendant_of(tip_oid, previous).unwrap_or(false) {
                let Some(amended) = amended_on_branch(repo, previous, tip_oid) else {
                    continue;
                };
                let from = repo.find_commit(previous)?.tree()?;
                let to = repo.find_commit(amended)?.tree()?;
                let all = committed_changes(repo, Some(&from), &to, &paths)?;
                retire(thread, &all, false);
                thread.checked = Some(amended.to_string());
                if thread.remaining.is_empty() || amended == tip_oid {
                    continue;
                }
            }
        }
        let mut commits = vec![];
        let mut commit = repo.find_commit(Oid::from_str(&tip)?)?;
        loop {
            if thread.checked.as_deref() == Some(&commit.id().to_string()) {
                break;
            }
            commits.push(commit.id());
            if commit.parent_count() == 0 {
                if thread.checked.is_some() {
                    commits.clear();
                }
                break;
            }
            commit = commit.parent(0)?;
        }
        if commits.is_empty() {
            continue;
        }
        for oid in commits.into_iter().rev() {
            let key = (thread.base.clone(), oid);
            if let std::collections::hash_map::Entry::Vacant(slot) = deltas.entry(key.clone()) {
                let base = thread
                    .base
                    .as_ref()
                    .map(|s| repo.find_commit(Oid::from_str(s)?)?.tree())
                    .transpose()?;
                let tree = repo.find_commit(oid)?.tree()?;
                slot.insert(committed_changes(repo, base.as_ref(), &tree, &paths)?);
            }
            let same_base =
                !matches!(&thread.anchor, Some(a) if a.comparison == DiffSide::Unstaged);
            retire(thread, &deltas[&key], same_base);
            if thread.remaining.is_empty() {
                break;
            }
        }
        thread.checked = Some(tip.clone());
    }
    threads.retain(|t| !t.remaining.is_empty());
    Ok(())
}

fn retire(thread: &mut Thread, committed: &[Change], same_base: bool) {
    thread
        .remaining
        .retain(|change| match (&thread.anchor, thread.draft.side) {
            (Some(anchor), Some(side)) => {
                anchor.project(change, side, committed, same_base).is_none()
            }
            _ => change.locate(committed, same_base).is_none(),
        });
}
