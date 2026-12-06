//! An isolated checkout for a reviewer. HEAD, index and working files reproduce the three
//! sides of the comparison. The review tools always diff the pinned trees, even if a command
//! in the checkout writes a file while a review is running.
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use cide_ipc::git::DiffSide;
use git2::{Delta, Diff, DiffOptions, Index, Oid, Repository, Tree};
use serde::{Deserialize, Serialize};

use super::{Result, notes};
use crate::{
    diff::{self, DiffRequest, RawFile},
    sidecar,
};

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub root: PathBuf,
    pub id: uuid::Uuid,
    pub base: Option<String>,
    staged: String,
    worktree: String,
}

pub struct SnapshotFile {
    pub path: String,
    pub old_path: Option<String>,
    pub status: Delta,
    pub comparison: DiffSide,
    pub staged: bool,
    pub unstaged: bool,
}

const COMPARISONS: [DiffSide; 3] = [DiffSide::Combined, DiffSide::Staged, DiffSide::Unstaged];

fn index_identity(index: &Index) -> blake3::Hash {
    let mut hash = blake3::Hasher::new();
    for entry in index.iter() {
        hash.update(&entry.path);
        hash.update(&[0]);
        hash.update(&entry.mode.to_le_bytes());
        hash.update(entry.id.as_bytes());
        hash.update(&entry.flags.to_le_bytes());
        hash.update(&entry.flags_extended.to_le_bytes());
    }
    hash.finalize()
}

fn staged_tree(index: &mut Index, copy: &Repository) -> Result<Oid> {
    if !index.has_conflicts() {
        return Ok(index.write_tree_to(copy)?);
    }
    // Trees have one entry per path. Use stage 2 (ours) for the comparison, and
    // restore all three conflict stages to the checkout's actual index afterwards.
    let mut baseline = Index::new()?;
    for mut entry in index.iter() {
        if matches!((entry.flags >> 12) & 3, 0 | 2) {
            entry.flags &= !0x3000;
            baseline.add(&entry)?;
        }
    }
    Ok(baseline.write_tree_to(copy)?)
}

impl Snapshot {
    pub fn checkout(&self) -> PathBuf {
        Self::dir(&self.root, self.id).join("checkout")
    }

    fn dir(root: &Path, id: uuid::Uuid) -> PathBuf {
        sidecar::repo_dir(root).join("reviews").join(id.to_string())
    }

    pub fn load(root: &Path, id: uuid::Uuid) -> Result<Self> {
        let saved: Self =
            serde_json::from_slice(&fs::read(Self::dir(root, id).join("snapshot.json"))?)?;
        if saved.root != root || saved.id != id {
            return Err("Review snapshot belongs to another checkout".into());
        }
        Ok(saved)
    }

    pub fn capture(root: &Path) -> Result<Self> {
        let id = uuid::Uuid::new_v4();
        let dir = Self::dir(root, id);
        fs::create_dir_all(&dir)?;
        let result = Self::capture_into(root, id, &dir);
        if result.is_err() {
            let _ = fs::remove_dir_all(dir);
        }
        result
    }

    fn capture_into(root: &Path, id: uuid::Uuid, dir: &Path) -> Result<Self> {
        let source = crate::repo::open(root)?;
        let base = notes::head(&source)?;
        let mut source_index = source.index()?;
        let captured_index = index_identity(&source_index);

        let checkout = dir.join("checkout");
        // A local clone hard-links Git objects where possible. A later source-repo GC
        // cannot remove a staged blob that a saved finding still needs for Discuss.
        let git_dir = source.commondir().canonicalize()?;
        let mut preview = git2::build::CheckoutBuilder::new();
        preview.dry_run();
        let copy = git2::build::RepoBuilder::new()
            .clone_local(git2::build::CloneLocal::Local)
            .with_checkout(preview)
            .clone(
                git_dir.to_str().ok_or("Unsupported repository path")?,
                &checkout,
            )?;
        copy.remote_delete("origin")?;
        let staged = staged_tree(&mut source_index, &copy)?;
        let staged_tree = copy.find_tree(staged)?;
        let mut index = copy.index()?;
        index.read_tree(&staged_tree)?;
        // Read working files into the private index/ODB. set_workdir(false) changes the
        // in-memory handle only. Neither the user's index nor its .git link is written.
        copy.set_workdir(root, false)?;
        let dirty = diff::build(&source, DiffRequest::new(DiffSide::Unstaged), None)?;
        for delta in dirty.deltas() {
            let path = delta.new_file().path().ok_or("Missing changed file path")?;
            if delta.status() == Delta::Deleted
                || (delta.status() == Delta::Conflicted
                    && fs::symlink_metadata(root.join(path))
                        .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound))
            {
                if index.get_path(path, 0).is_some() {
                    index.remove_path(path)?;
                }
            } else {
                index.add_path(path)?;
            }
        }
        let worktree = index.write_tree()?;
        source_index.read(true)?;
        if base != notes::head(&source)? || index_identity(&source_index) != captured_index {
            return Err(
                "HEAD or the index changed while preparing the review. Start it again.".into(),
            );
        }
        copy.set_workdir(&checkout, false)?;
        if let Some(base) = &base {
            copy.set_head_detached(Oid::from_str(base)?)?;
        } else {
            copy.set_head("refs/heads/cide-unborn")?;
        }
        let working = copy.find_tree(worktree)?;
        // Restore the captured staging boundary after materializing the working files.
        copy.checkout_tree(
            working.as_object(),
            Some(git2::build::CheckoutBuilder::new().force()),
        )?;
        if source_index.has_conflicts() {
            index.clear()?;
            for entry in source_index.iter() {
                index.add(&entry)?;
            }
        } else {
            index.read_tree(&staged_tree)?;
        }
        index.write()?;
        copy.reference("refs/cide/index", staged, true, "review snapshot")?;
        copy.reference("refs/cide/worktree", worktree, true, "review snapshot")?;
        let snap = Self {
            root: root.into(),
            id,
            base,
            staged: staged.to_string(),
            worktree: worktree.to_string(),
        };
        if snap.inventory()?.is_empty() {
            return Err("There are no working changes to review".into());
        }
        sidecar::write_atomic(&dir.join("snapshot.json"), &serde_json::to_vec(&snap)?)?;
        Ok(snap)
    }

    fn diff<'r>(&self, repo: &'r Repository, side: DiffSide) -> Result<Diff<'r>> {
        let base = self
            .base
            .as_ref()
            .map(|oid| repo.find_commit(Oid::from_str(oid)?)?.tree())
            .transpose()?;
        let index = repo.find_tree(Oid::from_str(&self.staged)?)?;
        let working = repo.find_tree(Oid::from_str(&self.worktree)?)?;
        let (old, new) = match side {
            DiffSide::Combined => (base.as_ref(), &working),
            DiffSide::Staged => (base.as_ref(), &index),
            DiffSide::Unstaged => (Some(&index), &working),
        };
        tree_diff(repo, old, new)
    }

    /// The file list needs delta metadata only. For a partially staged file, tell the
    /// reviewer both comparisons are available even if the combined patch hides an edit.
    pub fn inventory(&self) -> Result<Vec<SnapshotFile>> {
        let repo = Repository::open(self.checkout())?;
        let mut files = BTreeMap::new();
        for side in COMPARISONS {
            for d in self.diff(&repo, side)?.deltas() {
                let path = diff::path_of(&d.new_file()).ok_or("Missing changed file path")?;
                let file = files.entry(path.clone()).or_insert_with(|| SnapshotFile {
                    old_path: diff::path_of(&d.old_file()).filter(|p| *p != path),
                    path,
                    status: d.status(),
                    comparison: side,
                    staged: false,
                    unstaged: false,
                });
                file.staged |= side == DiffSide::Staged;
                file.unstaged |= side == DiffSide::Unstaged;
            }
        }
        Ok(files.into_values().collect())
    }

    pub fn files(
        &self,
        comparison: Option<DiffSide>,
        path: Option<&str>,
    ) -> Result<Vec<(DiffSide, RawFile)>> {
        let repo = Repository::open(self.checkout())?;
        let mut files = BTreeMap::new();
        // Prefer the combined change; a staged edit undone in the working tree is
        // absent there. Do rename detection before filtering to either endpoint.
        for side in COMPARISONS
            .into_iter()
            .filter(|s| comparison.is_none_or(|cmp| cmp == *s))
        {
            let diff = self.diff(&repo, side)?;
            for (i, delta) in diff.deltas().enumerate() {
                let name = diff::path_of(&delta.new_file()).ok_or("Missing changed file path")?;
                if path.is_some_and(|p| {
                    p != name && Some(p) != diff::path_of(&delta.old_file()).as_deref()
                }) {
                    continue;
                }
                if let std::collections::btree_map::Entry::Vacant(slot) = files.entry(name)
                    && let Some(file) = diff::raw_file_at(&diff, i)?
                {
                    slot.insert((side, file));
                }
            }
        }
        Ok(files.into_values().collect())
    }

    /// Remove abandoned checkouts. Call under the same gate as capture/admission.
    pub fn prune(root: &Path, keep: &[uuid::Uuid]) -> Result<()> {
        let parent = sidecar::repo_dir(root).join("reviews");
        if !parent.exists() {
            return Ok(());
        }
        for item in fs::read_dir(parent)? {
            let item = item?;
            if let Ok(id) = item.file_name().to_string_lossy().parse::<uuid::Uuid>()
                && !keep.contains(&id)
                && item.file_type()?.is_dir()
            {
                fs::remove_dir_all(item.path())?;
            }
        }
        Ok(())
    }
}

pub(super) fn tree_diff<'r>(
    repo: &'r Repository,
    old: Option<&Tree<'_>>,
    new: &Tree<'_>,
) -> Result<Diff<'r>> {
    let mut diff = repo.diff_tree_to_tree(
        old,
        Some(new),
        Some(DiffOptions::new().include_typechange(true)),
    )?;
    diff.find_similar(Some(git2::DiffFindOptions::new().renames(true)))?;
    Ok(diff)
}
