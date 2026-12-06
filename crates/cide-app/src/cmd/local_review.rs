//! Run the MR reviewer against a repository's working changes. Only the data source and
//! destination for findings differ. Snapshot selection and ownership live on the host.
use crate::{
    agents::AgentRegistry,
    mr_review::{Target, dispatch_spec},
    workspace_state::WorkspaceState,
};
use cide_git::review::{self, Notes, Snapshot};
use cide_ipc::{
    Harness, ProjectId, RepoId, RunId,
    git::{LocalNoteAction, LocalReviewState},
};
use std::{path::Path, sync::Arc};
use tauri::{AppHandle, Manager, State};

static SNAPSHOTS: parking_lot::Mutex<()> = parking_lot::Mutex::new(());

/// Resolve a repository under this project and keep all filesystem I/O off the GUI thread.
async fn in_repo<T: Send + 'static>(
    state: &WorkspaceState,
    project: ProjectId,
    repo: RepoId,
    f: impl FnOnce(&Path) -> review::Result<T> + Send + 'static,
) -> Result<T, String> {
    let roots = super::git::roots(state, project).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let root = super::git::repo_root(&roots, repo).map_err(|e| e.to_string())?;
        f(&root).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command(rename_all = "camelCase")]
pub async fn git_review_state(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    repo: RepoId,
) -> Result<LocalReviewState, String> {
    let registry = app.state::<Arc<AgentRegistry>>().inner().clone();
    in_repo(&state, project, repo, move |root| {
        let notes = Notes::new(root);
        let _gate = SNAPSHOTS.lock();
        let mut keep = registry.local_review_snapshots(root);
        keep.extend(notes.saved_snapshots()?);
        let notes = notes.list()?;
        if let Err(error) = Snapshot::prune(root, &keep) {
            tracing::warn!(%error, "could not remove an unused review checkout");
        }
        let key = review::key(root);
        let active = registry.review_runs(&key);
        let run = registry
            .runs_for(project)
            .into_iter()
            .filter(|r| {
                active.contains(&(project, r.run)) && r.state != cide_ipc::RunState::Interrupted
            })
            .max_by_key(|r| r.started_unix_ms)
            .map(|r| (r.run, r.harness));
        Ok(LocalReviewState {
            remote: review::remote(root)?,
            notes,
            run,
        })
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn git_review_note(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    repo: RepoId,
    action: LocalNoteAction,
) -> Result<(), String> {
    in_repo(&state, project, repo, move |root| {
        let notes = Notes::new(root);
        match action {
            LocalNoteAction::Create {
                path,
                comparison,
                side,
                line,
                rev,
                body,
            } => {
                notes.manual(
                    review::SourceLine {
                        path: &path,
                        comparison,
                        side,
                        line,
                        rev: &rev,
                    },
                    body,
                )?;
            }
            LocalNoteAction::Edit { id, body } => {
                notes.edit(
                    &id,
                    review::NoteEdit {
                        body: Some(body),
                        severity: None,
                    },
                    None,
                )?;
            }
            LocalNoteAction::Remove { id } => notes.remove(&id, None)?,
        }
        crate::emit::local_review_changed(&app, repo);
        Ok(())
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn git_review_launch(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    repo: RepoId,
    harness: Harness,
    prompt: String,
) -> Result<RunId, String> {
    let registry = app.state::<Arc<AgentRegistry>>().inner().clone();
    let host = super::git::roots(&state, project)
        .map_err(|e| e.to_string())?
        .into_iter()
        .next()
        .ok_or("Project has no folders")?;
    in_repo(&state, project, repo, move |root| {
        let _gate = SNAPSHOTS.lock();
        let snap = Arc::new(Snapshot::capture(root)?);
        let label = format!(
            "Review {}",
            root.file_name().unwrap_or_default().to_string_lossy()
        );
        let line = crate::agent_rpc::one_line(&format!(
            "Review all local changes in the captured checkout at {}. {prompt}",
            snap.checkout().display()
        ));
        let spec = dispatch_spec(
            &host,
            project,
            harness,
            line,
            label,
            Target::WorkingTree(snap),
        )?;
        let run = registry
            .enqueue_unique(spec)
            .map_err(|_| "Review already queued")?;
        registry.mark_changed(&app, project);
        registry.pump(&app);
        crate::emit::local_review_changed(&app, repo);
        Ok(run)
    })
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn git_review_discuss(
    app: AppHandle,
    state: State<'_, WorkspaceState>,
    project: ProjectId,
    repo: RepoId,
    id: String,
    body: String,
) -> Result<Option<RunId>, String> {
    let registry = app.state::<Arc<AgentRegistry>>().inner().clone();
    let host = super::git::roots(&state, project)
        .map_err(|e| e.to_string())?
        .into_iter()
        .next()
        .ok_or("Project has no folders")?;
    in_repo(&state, project, repo, move |root| {
        let _gate = SNAPSHOTS.lock();
        let notes = Notes::new(root);
        let (draft, snapshot_id) = notes.discussion(&id)?;
        let harness = draft
            .author
            .harness
            .ok_or("Only agent findings have a reviewer to discuss them with")?;
        let old_run = draft.author.run.as_deref().ok_or("Missing reviewer")?;
        let line = super::gitlab::discuss_line(&draft, &body, harness);
        notes.reply(&id, body, review::user(), None)?;
        crate::emit::local_review_changed(&app, repo);
        if let Some((host, run)) = registry
            .review_runs(&draft.review)
            .into_iter()
            .find(|(p, r)| r.to_string() == old_run && registry.follow_up_reachable(*p, *r))
        {
            registry
                .follow_up(&app, host, run, &line)
                .map_err(|e| format!("Message saved. Could not reach reviewer: {e}"))?;
            return Ok(None);
        }
        let conv = draft
            .author
            .conversation
            .ok_or("Message saved. The reviewer has no recorded conversation to resume")?;
        let snap = Snapshot::load(root, snapshot_id)?;
        let spec = dispatch_spec(
            &host,
            project,
            harness,
            line,
            draft.author.label,
            Target::WorkingTree(Arc::new(snap)),
        )?;
        let run = registry
            .enqueue_continuing(spec, conv)
            .map_err(|_| "Message saved. Review already queued")?;
        notes.reassign(old_run, &run.to_string())?;
        registry.mark_changed(&app, project);
        registry.pump(&app);
        crate::emit::local_review_changed(&app, repo);
        Ok(Some(run))
    })
    .await
}
