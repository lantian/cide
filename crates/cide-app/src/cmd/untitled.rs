//! Draft editor tabs and their first, native Save As.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Sender};

use cide_core::{CoreError, Result, document, workspace};
use cide_ipc::{PaneKind, ProjectId, TabId, TabKind, UntitledFileType};
use parking_lot::Mutex;
use tauri::{Manager, State};

use crate::workspace_state::WorkspaceState;

#[tauri::command(rename_all = "camelCase")]
pub fn tab_open_untitled(state: State<'_, WorkspaceState>, project: ProjectId) -> Result<TabId> {
    state.update(|ws| open_draft(ws, project))
}

fn open_draft(ws: &mut cide_ipc::Workspace, project: ProjectId) -> Result<TabId> {
    let open = &workspace::project(ws, project)?.tabs;
    let title = (1..)
        .map(|number| format!("Untitled-{number}"))
        .find(|name| {
            !open.iter().any(|tab| {
                matches!(
                    &tab.kind, TabKind::Untitled { title, .. } if title == name
                )
            })
        })
        .expect("a project has finitely many tabs");
    let mut pane = super::file::diff_pane(title.clone());
    pane.kind = PaneKind::Editor;
    workspace::open_tab(
        ws,
        project,
        TabKind::Untitled {
            title,
            dirty: false,
            file_type: None,
        },
        pane,
    )
}

pub(super) fn clear_recovery(tab: TabId) {
    let key = cide_ipc::untitled_document_key(tab);
    if let Err(error) = cide_core::buffers::clear(&cide_core::buffers::dir(), &key) {
        tracing::warn!(%error, %tab, "could not clear untitled recovery data");
    }
}
#[tauri::command(rename_all = "camelCase")]
pub fn tab_set_untitled_type(
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    tab: TabId,
    file_type: UntitledFileType,
) -> Result<()> {
    if !valid_file_type(&file_type) {
        return Err(CoreError::Io("Invalid file type name.".into()));
    }
    state.update(|ws| {
        let TabKind::Untitled {
            file_type: current, ..
        } = &mut workspace::tab_mut(ws, project, tab)?.kind
        else {
            return Err(CoreError::Io("This tab already has a filename.".into()));
        };
        if file_type.manual || current.is_none() {
            *current = Some(file_type);
        }
        Ok(())
    })
}

fn valid_file_type(file_type: &UntitledFileType) -> bool {
    let name = &file_type.name;
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains(['/', '\\', '\0'])
        && !name.chars().any(char::is_control)
}

fn suggested_name(title: &str, file_type: Option<&UntitledFileType>) -> String {
    match file_type.filter(|file_type| valid_file_type(file_type)) {
        Some(file_type) if file_type.extension => format!("{title}.{}", file_type.name),
        Some(file_type) => file_type.name.clone(),
        None => format!("{title}.txt"),
    }
}

static SAVING: Mutex<Vec<TabId>> = Mutex::new(Vec::new());

struct SaveGuard(TabId);

impl SaveGuard {
    fn acquire(tab: TabId) -> Result<Self> {
        let mut saving = SAVING.lock();
        if saving.contains(&tab) {
            return Err(CoreError::Io("This tab is already being saved.".into()));
        }
        saving.push(tab);
        Ok(Self(tab))
    }
}

impl Drop for SaveGuard {
    fn drop(&mut self) {
        SAVING.lock().retain(|tab| *tab != self.0);
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn tab_save_untitled(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    project: ProjectId,
    tab: TabId,
    text: String,
) -> Result<Option<String>> {
    let _saving = SaveGuard::acquire(tab)?;
    let state = app.state::<WorkspaceState>();
    let (root, suggestion) = state.with(|ws| {
        let TabKind::Untitled {
            title, file_type, ..
        } = &workspace::tab(ws, project, tab)?.kind
        else {
            return Err(CoreError::Io("This tab already has a filename.".into()));
        };
        let root = workspace::project(ws, project)?
            .roots
            .first()
            .ok_or(CoreError::NoRoots)?;
        Ok((root.path.clone(), suggested_name(title, file_type.as_ref())))
    })?;

    let (tx, rx) = mpsc::channel();
    show_save_picker(&app, window, root, suggestion, tx)?;
    let picked = super::spec::blocking(move || {
        rx.recv()
            .map_err(|error| CoreError::Io(format!("Save dialog: {error}")))?
    })
    .await?;
    let Some(path) = picked else { return Ok(None) };
    let name = path
        .to_str()
        .ok_or_else(|| CoreError::Io("The selected path is not UTF-8.".into()))?
        .to_owned();
    super::spec::blocking(move || {
        let state = app.state::<WorkspaceState>();
        let comparisons = app.state::<super::compare_clipboard::Comparisons>();
        let caches = cide_core::toolchain::dependency_roots();
        state.update(|ws| {
            let stamp = save_draft(ws, project, tab, &path, &text, &caches)?;
            comparisons.mark_untitled_saved(tab, &text, stamp);
            Ok(())
        })?;
        Ok(Some(name))
    })
    .await
}

fn save_draft(
    ws: &mut cide_ipc::Workspace,
    project: ProjectId,
    tab: TabId,
    path: &Path,
    text: &str,
    caches: &[PathBuf],
) -> Result<Option<cide_ipc::FileStamp>> {
    let draft = workspace::tab(ws, project, tab)?;
    if !matches!(draft.kind, TabKind::Untitled { .. })
        || !draft
            .tree
            .panes
            .values()
            .any(|p| p.kind == PaneKind::Editor)
    {
        return Err(CoreError::Io(
            "The draft editor has changed. Save it again from its tab.".into(),
        ));
    }
    let title = path
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|_| path.is_absolute())
        .ok_or_else(|| CoreError::Io("Choose a local file with a valid name.".into()))?
        .to_owned();
    let existing = match std::fs::symlink_metadata(path) {
        Ok(_) => Some(path.canonicalize()?),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let resolved = match &existing {
        Some(path) => path.clone(),
        None => path
            .parent()
            .expect("an absolute file path has a parent")
            .canonicalize()?
            .join(&title),
    };
    if ws
        .projects
        .values()
        .flat_map(|project| &project.tabs)
        .any(|tab| match &tab.kind {
            TabKind::File { path: open, .. } | TabKind::ClipboardDiff { path: open, .. } => {
                open == path
                    || open == &resolved
                    || open.canonicalize().is_ok_and(|open| open == resolved)
            }
            _ => false,
        })
    {
        return Err(CoreError::Io(
            "That file is already open for editing. Choose another filename.".into(),
        ));
    }
    let roots: Vec<_> = ws
        .projects
        .values()
        .flat_map(|p| p.roots.iter().map(|r| r.path.clone()))
        .collect();
    if let Some(reason) = cide_core::toolchain::read_only_reason_in(&resolved, &roots, caches) {
        return Err(CoreError::Io(reason));
    }
    let stamp = if existing.is_some() {
        if !resolved.is_file() {
            return Err(CoreError::Io(
                "The selected destination is not a regular file.".into(),
            ));
        }
        let original = document::stamp_at(path);
        document::write_if_unchanged(path, text, original)?
    } else {
        document::create(path, text)?;
        document::stamp_at(path)
    };
    let draft = workspace::tab_mut(ws, project, tab)?;
    draft.kind = TabKind::File {
        path: path.to_owned(),
        dirty: false,
    };
    for pane in draft
        .tree
        .panes
        .values_mut()
        .filter(|pane| pane.kind == PaneKind::Editor)
    {
        pane.title.clone_from(&title);
    }
    Ok(stamp)
}

type SaveReply = Result<Option<PathBuf>>;

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
))]
fn show_save_picker(
    app: &tauri::AppHandle,
    window: tauri::WebviewWindow,
    root: PathBuf,
    suggestion: String,
    tx: Sender<SaveReply>,
) -> Result<()> {
    app.run_on_main_thread(move || {
        use gtk::prelude::*;

        let parent = match window.gtk_window() {
            Ok(parent) => parent,
            Err(error) => {
                let _ = tx.send(Err(CoreError::Io(format!("Save dialog parent: {error}"))));
                return;
            }
        };
        let dialog = gtk::FileChooserNative::new(
            Some("Save file"),
            Some(&parent),
            gtk::FileChooserAction::Save,
            Some("Save"),
            Some("Cancel"),
        );
        dialog.set_modal(true);
        dialog.set_current_folder(&root);
        dialog.set_current_name(&suggestion);
        dialog.set_do_overwrite_confirmation(true);
        let held = std::cell::RefCell::new(Some(dialog.clone()));
        dialog.connect_response(move |dialog, response| {
            let answer = if response == gtk::ResponseType::Accept {
                dialog.filename().map(Some).ok_or_else(|| {
                    CoreError::Io("The Save dialog did not return a local file.".into())
                })
            } else {
                Ok(None)
            };
            dialog.hide();
            let _ = tx.send(answer);
            held.borrow_mut().take();
        });
        dialog.show();
    })
    .map_err(|error| CoreError::Io(format!("Save dialog: {error}")))
}

#[cfg(target_os = "macos")]
fn show_save_picker(
    app: &tauri::AppHandle,
    window: tauri::WebviewWindow,
    root: PathBuf,
    suggestion: String,
    tx: Sender<SaveReply>,
) -> Result<()> {
    use block2::RcBlock;
    use objc2::{ClassType, MainThreadMarker, msg_send, rc::Retained};
    use objc2_app_kit::{NSModalResponseCancel, NSModalResponseOK, NSSavePanel, NSWindow};
    use objc2_foundation::{NSString, NSURL};

    app.run_on_main_thread(move || {
        let show = || -> Result<()> {
            let _main = MainThreadMarker::new()
                .ok_or_else(|| CoreError::Io("The Save dialog needs the main thread.".into()))?;
            // AppKit can return nil when its panel service is unavailable.
            let panel: Option<Retained<NSSavePanel>> =
                unsafe { msg_send![NSSavePanel::class(), savePanel] };
            let panel = panel
                .ok_or_else(|| CoreError::Io("macOS could not open the Save dialog.".into()))?;
            let parent = window
                .ns_window()
                .map_err(|error| CoreError::Io(format!("Save dialog parent: {error}")))?;
            let parent =
                unsafe { Retained::retain(parent.cast::<NSWindow>()) }.ok_or_else(|| {
                    CoreError::Io("The Save dialog’s parent window is closed.".into())
                })?;
            let folder = NSURL::fileURLWithPath_isDirectory(
                &NSString::from_str(&root.to_string_lossy()),
                true,
            );
            panel.setDirectoryURL(Some(&folder));
            panel.setNameFieldStringValue(&NSString::from_str(&suggestion));
            panel.setCanCreateDirectories(true);
            let held = panel.clone();
            let answer = tx.clone();
            let completion = RcBlock::new(move |response| {
                let picked = if response == NSModalResponseOK {
                    held.URL()
                        .and_then(|url| url.to_file_path())
                        .map(Some)
                        .ok_or_else(|| {
                            CoreError::Io("The Save dialog did not return a local file.".into())
                        })
                } else if response == NSModalResponseCancel {
                    Ok(None)
                } else {
                    Err(CoreError::Io(
                        "macOS could not complete the Save dialog.".into(),
                    ))
                };
                let _ = answer.send(picked);
            });
            panel.beginSheetModalForWindow_completionHandler(&parent, &completion);
            Ok(())
        };
        if let Err(error) = show() {
            let _ = tx.send(Err(error));
        }
    })
    .map_err(|error| CoreError::Io(format!("Save dialog: {error}")))
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "netbsd",
    target_os = "openbsd"
)))]
fn show_save_picker(
    _app: &tauri::AppHandle,
    window: tauri::WebviewWindow,
    root: PathBuf,
    suggestion: String,
    tx: Sender<SaveReply>,
) -> Result<()> {
    use tauri_plugin_dialog::DialogExt;
    window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Save file")
        .set_directory(root)
        .set_file_name(&suggestion)
        .save_file(move |picked| {
            let answer = picked
                .map(|path| {
                    path.into_path()
                        .map_err(|error| CoreError::Io(error.to_string()))
                })
                .transpose();
            let _ = tx.send(answer);
        });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_save_promotes_a_draft_and_keeps_its_identity() {
        let root = std::env::temp_dir().join(format!("cide-draft-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let mut ws = cide_ipc::Workspace::default();
        let project = workspace::open_project(&mut ws, vec![root.clone()], None).unwrap();
        let draft = open_draft(&mut ws, project).unwrap();
        let next = open_draft(&mut ws, project).unwrap();
        let pane = workspace::tab(&ws, project, draft).unwrap().tree.focused;
        assert_eq!(
            workspace::tab(&ws, project, draft).unwrap().kind.title(),
            "Untitled-1"
        );
        assert_eq!(
            workspace::tab(&ws, project, next).unwrap().kind.title(),
            "Untitled-2"
        );

        let TabKind::Untitled {
            dirty, file_type, ..
        } = &mut workspace::tab_mut(&mut ws, project, draft).unwrap().kind
        else {
            panic!("expected a draft")
        };
        *dirty = true;
        *file_type = Some(UntitledFileType {
            name: "rs".into(),
            extension: true,
            manual: true,
        });
        let unsaved = workspace::unsaved_tabs(&ws, Some(project));
        assert_eq!(unsaved.len(), 1);
        assert_eq!(unsaved[0].tab, draft);
        assert_eq!(unsaved[0].path, None);
        assert!(workspace::close_tab(&mut ws, project, draft, false).is_err());

        let path = root.join("different.txt");
        let invalid = root.join("missing").join("file.txt");
        assert!(save_draft(&mut ws, project, draft, &invalid, "fn main() {}\n", &[]).is_err());
        assert!(
            workspace::unsaved_in_tab(&ws, project, draft)
                .unwrap()
                .is_some()
        );
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 0);
        save_draft(&mut ws, project, draft, &path, "fn main() {}\n", &[]).unwrap();
        let saved = workspace::tab(&ws, project, draft).unwrap();
        assert_eq!(saved.tree.focused, pane);
        assert_eq!(saved.tree.panes[&pane].title, "different.txt");
        assert_eq!(
            saved.kind,
            TabKind::File {
                path: path.clone(),
                dirty: false
            }
        );
        assert!(save_draft(&mut ws, project, next, &path, "overwritten", &[]).is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "fn main() {}\n");
        workspace::validate(&ws).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn suggestions_follow_the_draft_type() {
        let extension = UntitledFileType {
            name: "rs".into(),
            extension: true,
            manual: false,
        };
        let filename = UntitledFileType {
            name: "dockerfile".into(),
            extension: false,
            manual: true,
        };
        assert_eq!(suggested_name("Untitled-1", None), "Untitled-1.txt");
        assert_eq!(
            suggested_name("Untitled-1", Some(&extension)),
            "Untitled-1.rs"
        );
        assert_eq!(suggested_name("Untitled-1", Some(&filename)), "dockerfile");
    }
}
