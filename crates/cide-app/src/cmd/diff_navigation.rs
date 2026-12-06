//! A language server resolves the whole source tree, even when the pointer is over one
//! word. Give frozen diff sides private roots and route results back to that same snapshot.
use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
    sync::{Arc, Weak},
};

use cide_core::{CoreError, workspace};
use cide_ipc::{PaneKind, ProjectId, RepoId, TabId, TabKind, WindowLabel, WindowRole, Workspace};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::{lsp::DiagnosticsRegistry, workspace_state::WorkspaceState};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Source {
    Working {
        repo: RepoId,
    },
    Commit {
        repo: RepoId,
        oid: String,
    },
    Index {
        repo: RepoId,
        tree: String,
    },
    Review {
        review: String,
        sha: String,
        base: bool,
    },
    Proposal {
        text: String,
        original: bool,
        request: String,
        #[serde(rename = "oldPath")]
        old_path: Option<PathBuf>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prepared {
    project: ProjectId,
    root: PathBuf,
    path: PathBuf,
    lease: Option<Uuid>,
}

#[derive(Hash, Eq, PartialEq)]
enum Version {
    Commit(RepoId, String),
    Index(RepoId, String),
    Review(String, String, bool),
    Proposal(String, PathBuf, bool, blake3::Hash),
}

struct Snapshot {
    host: ProjectId,
    id: ProjectId,
    label: String,
    root: PathBuf,
    dir: Option<tempfile::TempDir>,
    opened: Mutex<HashSet<PathBuf>>,
    app: AppHandle,
}

impl Snapshot {
    fn root(&self) -> &Path {
        &self.root
    }

    fn file(&self, relative: &Path) -> Result<PathBuf, String> {
        let path = self.root().join(relative_path(relative)?);
        if !path
            .canonicalize()
            .map_err(reason)?
            .starts_with(self.root())
        {
            return Err("This location is outside the diff snapshot.".into());
        }
        Ok(path)
    }

    fn open_for_lookup(&self, path: &Path) -> Result<(), String> {
        let mut opened = self.opened.lock();
        if !opened.contains(path) {
            let text = cide_fs::ops::read_to_string(path).map_err(reason)?;
            let registry = self.app.state::<DiagnosticsRegistry>();
            let server = registry.snapshot_for(&self.app, self.id, self.root(), path)?;
            server.document_opened(path, 1, text);
            opened.insert(path.into());
        }
        Ok(())
    }
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        let dir = self.dir.take();
        let app = self.app.clone();
        let id = self.id;
        // Tab close and project close may release the last reference on the UI thread.
        // Stop the server before deleting the directory it is indexing.
        tauri::async_runtime::spawn_blocking(move || {
            let registry = app.state::<DiagnosticsRegistry>();
            if let Some(server) = registry.get(id) {
                server.stop_servers();
                registry.close(id);
            }
            drop(dir);
        });
    }
}

type SnapshotSlot = Arc<Mutex<Weak<Snapshot>>>;

#[derive(Default)]
struct Store {
    // Callers of the same version share its checkout. A slow MR fetch holds only
    // that version's slot while other projects and revisions can prepare their own.
    snapshots: HashMap<(ProjectId, Version), SnapshotSlot>,
    leases: HashMap<Uuid, (String, Arc<Snapshot>)>,
    tabs: HashMap<TabId, Arc<Snapshot>>,
}
impl Store {
    fn prune_snapshots(&mut self) {
        self.snapshots
            .retain(|_, slot| Arc::strong_count(slot) > 1 || slot.lock().strong_count() > 0);
    }
}

#[derive(Default)]
pub struct Navigation {
    store: Mutex<Store>,
}

impl Navigation {
    pub fn reconcile(&self, ws: &Workspace) {
        let mut store = self.store.lock();
        store.tabs.retain(|tab, snapshot| {
            ws.projects
                .get(&snapshot.host)
                .is_some_and(|p| p.tabs.iter().any(|t| t.id == *tab))
        });
        store
            .leases
            .retain(|_, (_, s)| ws.projects.contains_key(&s.host));
        store.prune_snapshots();
    }

    pub fn forget_window(&self, label: &str) {
        self.store
            .lock()
            .leases
            .retain(|_, (owner, _)| owner != label);
    }

    pub fn clear(&self) {
        *self.store.lock() = Store::default();
    }
}

fn reason(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn relative_path(path: &Path) -> Result<&Path, String> {
    if path.as_os_str().is_empty()
        || path
            .components()
            .any(|p| !matches!(p, Component::Normal(name) if !name.eq_ignore_ascii_case(".git")))
    {
        return Err("Expected a file path inside the diff source tree.".into());
    }
    Ok(path)
}

/// Copy the project sources, including untracked sources, into the proposal workspace.
/// The proposal can introduce a file. Build the new path solely inside our directory,
/// never following a project symlink while installing the proposed text.
fn proposal_tree(
    root: &Path,
    relative: &Path,
    old_path: Option<&Path>,
    text: &str,
    dest: &Path,
) -> Result<(), String> {
    let relative = relative_path(relative)?;
    let old_relative = old_path.and_then(|path| {
        path.strip_prefix(root)
            .ok()
            .or_else(|| path.is_relative().then_some(path))
    });
    let walk = ignore::WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry({
            let dest = dest.to_owned();
            move |e| {
                e.path() != dest
                    && (e.depth() == 0 || !matches!(e.file_name().to_str(), Some(".git" | ".cide")))
            }
        })
        .build();
    for entry in walk {
        let entry = entry.map_err(reason)?;
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let rel = entry.path().strip_prefix(root).map_err(reason)?;
        if rel == relative || old_relative == Some(rel) {
            continue;
        }
        let to = dest.join(rel);
        std::fs::create_dir_all(to.parent().ok_or("Missing source directory")?).map_err(reason)?;
        std::fs::copy(entry.path(), to).map_err(reason)?;
    }
    let file = dest.join(relative);
    std::fs::create_dir_all(file.parent().ok_or("Missing proposal directory")?).map_err(reason)?;
    std::fs::write(file, text).map_err(reason)
}

fn prepare(
    app: &AppHandle,
    window: &str,
    project: ProjectId,
    source: Source,
    path: &Path,
    symbols: bool,
) -> Result<Prepared, String> {
    let ws = app.state::<WorkspaceState>();
    let roots = super::git::roots(&ws, project).map_err(reason)?;
    if let Source::Working { repo } = source {
        let root = super::git::repo_root(&roots, repo).map_err(reason)?;
        let path = root.join(relative_path(path)?);
        return Ok(Prepared {
            project,
            root,
            path,
            lease: None,
        });
    }
    let version = match &source {
        Source::Working { .. } => unreachable!(),
        Source::Commit { repo, oid } => Version::Commit(*repo, oid.clone()),
        Source::Index { repo, tree } => Version::Index(*repo, tree.clone()),
        Source::Review { review, sha, base } => Version::Review(review.clone(), sha.clone(), *base),
        Source::Proposal {
            text,
            original,
            request,
            ..
        } => Version::Proposal(
            request.clone(),
            path.into(),
            *original,
            blake3::hash(text.as_bytes()),
        ),
    };
    let key = (project, version);
    let nav = app.state::<Navigation>();
    let mut relative = path;
    let proposal_root = if matches!(source, Source::Proposal { .. }) {
        // The MCP supplies absolute paths. For a relative proposal path, its project
        // root is the same working directory used to resolve it for the editor.
        let root = if path.is_absolute() {
            roots
                .iter()
                .filter(|r| path.starts_with(r))
                .max_by_key(|r| r.components().count())
        } else {
            roots.first()
        }
        .ok_or("The proposal has no file in this project.")?;
        relative = path.strip_prefix(root).unwrap_or(path);
        Some(root)
    } else {
        None
    };
    relative_path(relative)?;
    let slot = nav.store.lock().snapshots.entry(key).or_default().clone();
    let mut cached = slot.lock();
    let snapshot = match cached.upgrade() {
        Some(s) => s,
        None => {
            let dir = tempfile::Builder::new()
                .prefix("cide-diff-")
                .tempdir()
                .map_err(reason)?;
            let label = match &source {
                Source::Commit { repo, oid } | Source::Index { repo, tree: oid } => {
                    let root = super::git::repo_root(&roots, *repo).map_err(reason)?;
                    cide_git::navigation::checkout(&root, oid, dir.path()).map_err(reason)?;
                    if matches!(source, Source::Index { .. }) {
                        format!("Index {}", oid.chars().take(7).collect::<String>())
                    } else {
                        oid.chars().take(7).collect()
                    }
                }
                Source::Review { review, sha, base } => {
                    let service = app.state::<super::gitlab::GitLabState>().service()?;
                    service.set_proxy(ws.with(|s| s.settings.proxy.clone()));
                    let root = match service.workspace_root(review, sha) {
                        Some(path) => path,
                        None => {
                            let answer =
                                service.execute(cide_ipc::gitlab::GitLabRequest::Checkout {
                                    review: review.clone(),
                                    sha: sha.clone(),
                                    base: Some(*base),
                                })?;
                            PathBuf::from(
                                answer.data["root"]
                                    .as_str()
                                    .ok_or("Missing review checkout")?,
                            )
                        }
                    };
                    cide_git::navigation::checkout(&root, sha, dir.path()).map_err(reason)?;
                    format!("MR {}", sha.chars().take(7).collect::<String>())
                }
                Source::Proposal {
                    text,
                    original,
                    old_path,
                    ..
                } => {
                    proposal_tree(
                        proposal_root.expect("proposal root"),
                        relative,
                        old_path.as_deref(),
                        text,
                        dir.path(),
                    )?;
                    if *original {
                        "Original".into()
                    } else {
                        "Proposal".into()
                    }
                }
                Source::Working { .. } => unreachable!(),
            };
            let snapshot = Arc::new(Snapshot {
                host: project,
                id: ProjectId::new(),
                label,
                app: app.clone(),
                root: dir.path().canonicalize().map_err(reason)?,
                dir: Some(dir),
                opened: Mutex::default(),
            });
            *cached = Arc::downgrade(&snapshot);
            snapshot
        }
    };
    drop(cached);
    let path = snapshot.file(relative)?;
    if symbols {
        snapshot.open_for_lookup(&path)?;
    }
    let lease = Uuid::new_v4();
    let result = Prepared {
        project: snapshot.id,
        root: snapshot.root().into(),
        path,
        lease: Some(lease),
    };
    ws.with(|ws| {
        if !ws.projects.contains_key(&project) || app.get_webview_window(window).is_none() {
            return Err("The diff is closed.".into());
        }
        nav.store
            .lock()
            .leases
            .insert(lease, (window.into(), snapshot));
        Ok(result)
    })
}

#[tauri::command(rename_all = "camelCase")]
pub async fn diff_navigation_prepare(
    app: AppHandle,
    window: tauri::Window,
    project: ProjectId,
    source: Source,
    path: PathBuf,
    symbols: bool,
) -> Result<Prepared, String> {
    tauri::async_runtime::spawn_blocking(move || {
        prepare(&app, window.label(), project, source, &path, symbols)
    })
    .await
    .map_err(reason)?
}

#[tauri::command(rename_all = "camelCase")]
pub fn diff_navigation_release(nav: State<'_, Navigation>, lease: Uuid) {
    let mut store = nav.store.lock();
    store.leases.remove(&lease);
    store.prune_snapshots();
}

#[tauri::command(rename_all = "camelCase")]
pub async fn diff_source_open(app: AppHandle, lease: Uuid, path: PathBuf) -> Result<TabId, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let nav = app.state::<Navigation>();
        let snapshot = nav
            .store
            .lock()
            .leases
            .get(&lease)
            .map(|(_, s)| s.clone())
            .ok_or("This diff snapshot has expired.")?;
        let relative = path.strip_prefix(snapshot.root()).map_err(reason)?;
        snapshot.file(relative)?;
        let relative = relative
            .to_str()
            .ok_or("Invalid source file name")?
            .to_owned();
        let title = format!(
            "{} @ {}",
            path.file_name().unwrap_or_default().to_string_lossy(),
            snapshot.label
        );
        app.state::<WorkspaceState>()
            .update(|ws| {
                let kind = TabKind::DiffSource {
                    snapshot: snapshot.id,
                    path: relative,
                    title: title.clone(),
                };
                let existing = workspace::project(ws, snapshot.host)?
                    .tabs
                    .iter()
                    .find(|t| t.kind == kind)
                    .map(|t| t.id);
                let tab = if let Some(tab) = existing {
                    workspace::activate_tab(ws, snapshot.host, tab)?;
                    tab
                } else {
                    workspace::open_tab(ws, snapshot.host, kind, super::file::revision_pane(title))?
                };
                nav.store.lock().tabs.insert(tab, snapshot);
                Ok(tab)
            })
            .map_err(reason)
    })
    .await
    .map_err(reason)?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn diff_source_read(app: AppHandle, tab: TabId) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let scope = app
            .state::<Navigation>()
            .store
            .lock()
            .tabs
            .get(&tab)
            .cloned()
            .ok_or("This diff snapshot has expired.")?;
        let path = app
            .state::<WorkspaceState>()
            .with(|ws| {
                let t = workspace::tab(ws, scope.host, tab)?;
                match &t.kind {
                    TabKind::DiffSource { path, .. } => Ok(path.clone()),
                    _ => Err(CoreError::Invariant("The snapshot tab has closed".into())),
                }
            })
            .map_err(reason)?;
        cide_fs::ops::read_to_string(&scope.file(path.as_ref())?).map_err(reason)
    })
    .await
    .map_err(reason)?
}

#[tauri::command(rename_all = "camelCase")]
pub fn diff_source_reveal(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    tab: TabId,
    line: u32,
    column: u32,
    end_column: u32,
) -> Result<(), String> {
    let window: WindowLabel = state
        .update_cosmetic(|ws| {
            let window = if let Some(window) = workspace::detached_tab_window(ws, tab) {
                window
            } else {
                if workspace::project(ws, project)?.active_tab != tab {
                    return Err(CoreError::Invariant(
                        "The destination tab is no longer active.".into(),
                    ));
                }
                workspace::activate_project(ws, project);
                ws.windows
                    .iter()
                    .find_map(|(id, role)| {
                        matches!(role, WindowRole::Shell { projects, .. }
                if projects.contains(&project))
                        .then(|| id.clone())
                    })
                    .ok_or_else(|| CoreError::Invariant("The project window is closed.".into()))?
            };
            let tree = &mut workspace::tab_mut(ws, project, tab)?.tree;
            if let Some(pane) = tree
                .panes
                .values()
                .find(|p| matches!(p.kind, PaneKind::Editor | PaneKind::Diff))
            {
                let id = pane.id;
                cide_core::layout::focus(tree, id)?;
            }
            Ok(window)
        })
        .map_err(reason)?;
    crate::emit::diff_source_reveal(&app, &window, tab, line, column, end_column);
    crate::windows::raise(&app, &window);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proposal_rename_keeps_dependencies_and_only_the_proposed_path() {
        let project = tempfile::tempdir().unwrap();
        let copy = tempfile::tempdir().unwrap();
        let root = project.path();
        std::fs::write(root.join(".gitignore"), "build/\n").unwrap();
        std::fs::create_dir(root.join("build")).unwrap();
        std::fs::write(root.join("build/generated.go"), "generated").unwrap();
        std::fs::write(root.join("before.go"), "original").unwrap();
        std::fs::write(root.join("dependency.go"), "a local dependency").unwrap();
        proposal_tree(
            root,
            Path::new("pkg/after.go"),
            Some(&root.join("before.go")),
            "proposed",
            copy.path(),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(copy.path().join("pkg/after.go")).unwrap(),
            "proposed"
        );
        assert_eq!(
            std::fs::read_to_string(copy.path().join("dependency.go")).unwrap(),
            "a local dependency"
        );
        assert!(!copy.path().join("before.go").exists());
        assert!(!copy.path().join("build").exists());
        assert_eq!(
            std::fs::read_to_string(root.join("before.go")).unwrap(),
            "original"
        );
        assert!(!root.join("pkg").exists());
        assert!(
            proposal_tree(root, Path::new("../invalid"), None, "outside", copy.path()).is_err()
        );
    }
}
