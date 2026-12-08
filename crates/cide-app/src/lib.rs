//! The Tauri shell.
//!
//! This crate is glue. It owns window creation, the command surface and process
//! lifecycle; everything else lives in a domain crate that does not link a webview.

// M18: the `$CIDE_AGENT_SOCK` server — the task tools a dispatched agent and the project's own
// orchestrator reach over a unix socket, scoped from the connection's header line.
pub mod agent_rpc;
pub mod app_menu;
pub mod caps;
// M18: the run registry — the queue, the slots and every dispatched subagent run. The spawn
// itself is the ordinary session path (`SpawnSpec` -> `PtySession` -> `SessionRegistry`), which
// is what makes the shutdown ladder and the orphan sweep cover runs with no second
// implementation of either.
pub mod agents;
/// Arguments this binary understands, and the refusal for the ones it does not.
///
/// `cide --help` used to start a whole IDE; its header records what that cost. Runs in `main`,
/// after `edit_wait::cli` and before anything touches GTK.
/// A Claude tab cide opened by itself — the reviewer a finished run gets, the planner a quiet
/// project gets. Its header argues why a pane built in Rust is right here and was not in M42.
mod claude_tab;
pub mod cli;
pub mod closed_tabs;
pub mod cmd;
mod codex_console;
mod commit_message;
mod conversations;
mod decision;
/// The macOS dock icon's own menu: every open project, one click from the front.
///
/// Platform-neutral model, `cfg`-gated AppKit glue, and a no-op on Linux — its header says why
/// the dock is the *only* surface that can name projects the desktop cannot see.
pub mod dock;
pub mod docker_state;
pub mod dotcide;
pub mod edit_wait;
pub mod emit;
mod event_tap;
/// The `cide-ext://` scheme: an installed extension's own files, path-jailed and read-only.
pub mod ext_assets;
/// The extension registry: marketplaces, installs, and the contribution set they resolve to.
///
/// One store and not one per project — an extension is a tool the user chose, not a fact about a
/// repository. `ext_state.rs`'s header argues it, and `cide_ext::config`'s argues the file layout.
pub mod ext_state;
mod image_snapshots;
mod opencode_console;
mod peer_chat;
mod reaper;
/// What is working in each project, for the header's project-tab badge — and the arithmetic
/// [`spinner`] reads to decide a project has gone quiet. (M94)
///
/// One definition of *busy* serving both, deliberately: its header says why a second would be
/// wrong, and why this one is Rust's to compute rather than the webview's.
pub mod running;
mod spec_cache;
mod spec_reveal;
mod spec_state;
mod spec_triggers;
/// The timer that wakes a project which has gone quiet with work still open. (M79)
///
/// The one thing in cide that acts on *nothing happening*; its header argues the dwell and the
/// five conditions, and `should_spin` is where the rules actually live.
pub mod spinner;
// M8: one file index, picker and watcher per project.
mod file_clipboard;
mod file_drag;
pub mod files;
pub mod graphics;
pub mod groups;
pub mod hooks;
pub mod ide;
/// One cide per profile: the claim, and the sentence a second one is refused with.
///
/// The companion to `cli` — that module closes the door second instances came through, this one
/// stops the ones that get in anyway before they can overwrite a workspace they did not restore.
pub mod instance;
pub mod libraries;
pub mod lifecycle;
#[cfg(target_os = "linux")]
pub mod logind;
pub mod logring;
pub mod lsp;
pub mod milestones;
/// Reviewing a GitLab merge request with an agent, and the tools that review is served. (M85)
pub mod mr_review;
mod native_plan;
mod native_questions;
pub mod notes;
pub mod positions_state;
pub mod proposals;
pub mod remote;
pub mod scratches;
pub mod sessions_state;
pub mod worktree_fs;
// Comment stripping for this crate's structural source assertions. Test-only: a source
// assertion is a gate, not a product feature, and shipping the stripper in the binary would
// invite it to be used for something.
#[cfg(test)]
pub mod srcgrep;
pub mod state;
pub mod symbols;
pub mod task_dispatch;
pub mod task_triggers;
// M18: one `.cide/tasks.json` store per open project, and the thread that ticks them.
pub mod tasks_state;
pub mod updater;
pub mod user_requests;
pub mod windows;
pub mod workspace_state;

use state::SessionRegistry;
use tauri::Manager;
use workspace_state::WorkspaceState;

/// Recreate the windows a saved workspace describes.
///
/// Two failures this replaces, both reported by review and both silent:
///
/// * A workspace saved in `PerProject` mode could not relaunch at all. Startup always made
///   one fresh `shell:<uuid>` and `adopt_shell_window` is deliberately a no-op outside
///   `Stacked`, so the live window carried a label the workspace had never heard of — every
///   lookup missed and the window showed no project while holding several.
/// * Detached-pane windows were never recreated. Detaching a pane and quitting left it in
///   `project.detached` with no window and no gesture that could reach it: the pane existed,
///   its conversation was resumable, and nothing rendered either.
///
/// A first launch has no windows recorded, so one shell is created and the domain is told
/// its real label.
fn restore_windows(app: &tauri::AppHandle) -> tauri::Result<()> {
    let state = app.state::<WorkspaceState>();
    let saved = state.snapshot();

    let recorded: Vec<_> = saved
        .windows
        .iter()
        .map(|(l, r)| (l.clone(), r.clone()))
        .collect();

    // A hard ceiling on how many windows a saved file may cause to open.
    //
    // This is not defensive programming for its own sake — it is here because the absence of
    // it made a development machine nearly unusable. A workspace accumulated 242 projects,
    // was left in `PerProject` mode, and this function faithfully opened a window for every
    // one of them on the next launch. Restoring state is exactly the path where a corrupt or
    // pathological file turns into an action the user cannot interrupt, so the restore
    // refuses rather than obeys, and says why.
    //
    // The excess windows are not lost: their roles stay in the workspace, so raising the cap
    // or fixing the file recovers them.
    const MAX_RESTORED_WINDOWS: usize = 8;
    if recorded.len() > MAX_RESTORED_WINDOWS {
        tracing::error!(
            recorded = recorded.len(),
            cap = MAX_RESTORED_WINDOWS,
            "refusing to restore this many windows; opening one shell instead"
        );
        eprintln!(
            "[cide] workspace records {} windows, which is past the {} the restore will open. \n\
             [cide] Opening a single window. The saved layout is untouched at {}.",
            recorded.len(),
            MAX_RESTORED_WINDOWS,
            state_path_hint()
        );
        let window = windows::create_shell(app)?;
        let label = cide_ipc::WindowLabel(window.label().to_string());
        let _ = state.update(|ws| {
            cide_core::workspace::adopt_shell_window(ws, label);
            Ok(())
        });
        return Ok(());
    }

    if recorded.is_empty() {
        let window = windows::create_shell(app)?;
        let label = cide_ipc::WindowLabel(window.label().to_string());
        let _ = state.update(|ws| {
            cide_core::workspace::adopt_shell_window(ws, label);
            Ok(())
        });
        return Ok(());
    }

    for (label, role) in recorded {
        let title = match &role {
            cide_ipc::WindowRole::Shell { .. } => "cide".to_string(),
            // A detached window is named for what it shows, since it has no tab strip to
            // say so and its own titlebar is all the user gets.
            cide_ipc::WindowRole::DetachedPane { project, pane, .. } => saved
                .projects
                .get(project)
                .and_then(|p| p.detached.get(pane))
                .map(|p| p.title.clone())
                .unwrap_or_else(|| "cide".to_string()),
            cide_ipc::WindowRole::DetachedTab { .. } => "cide".to_string(),
        };
        windows::create(app, &label, &title, None)?;
    }

    // Every window above was built with a placeholder name — "cide" for a shell, whatever the
    // pane was last called for a detached one — because this runs before anything has read the
    // workspace for a *title*. `retitle` derives all of them from the tree that was just
    // loaded, so a `PerProject` shell comes back named after its project instead of after the
    // application. The awaiting count is zero at this point and adds nothing.
    crate::cmd::window::retitle(app, &saved);
    Ok(())
}

/// Where the workspace file lives, for a message a user can act on.
fn state_path_hint() -> String {
    cide_core::persist::workspace_path().display().to_string()
}

/// The log destination, configured so that it can still hold anything worth reading.
///
/// **`Builder::default()` was making the log eat itself.** Its defaults are level `Trace`,
/// `max_file_size` 40 000 bytes and `RotationStrategy::KeepOne`, and the `notify` inotify
/// backend emits a TRACE line per watch descriptor — roughly 27 KB during start-up alone on a
/// project of any size. Everything written before that point was rotated out within a second
/// of launch, so by the time anyone opened the file the only thing in it was inotify
/// bookkeeping. That is why `app_open_log_dir` exists and why it has never been useful, and it
/// is what has to be fixed before any diagnostic added here is worth adding.
///
/// The noisy targets are pinned to `Info` rather than raising the global floor: a
/// `tracing::debug!` from this workspace is exactly the thing a user is asked to send back.
/// The console receives only warnings and errors; the file keeps the detailed diagnostics.
fn log_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_log::{Target, TargetKind};

    tauri_plugin_log::Builder::default()
        .targets([
            Target::new(TargetKind::Stdout).filter(|metadata| metadata.level() <= log::Level::Warn),
            Target::new(TargetKind::LogDir { file_name: None }),
        ])
        .level_for("notify", log::LevelFilter::Info)
        .level_for("notify_debouncer_full", log::LevelFilter::Info)
        // The third noisy target, and the only one cide names itself: everything a language
        // server writes after being told to exit. `sqls` answers `exit` with a forty-line Go
        // traceback — its own double-`Stop` bug, one per server per project root, on every
        // orderly quit — and that was the last thing in the log a user is asked to send back.
        // See `cide_lsp::server::EXIT_LOG_TARGET` for why this is a target and not a level.
        .level_for(cide_lsp::server::EXIT_LOG_TARGET, log::LevelFilter::Info)
        /*
         * The fourth, and this one is not only about noise. (M52)
         *
         * `bollard` logs every decoded response body at DEBUG — `Decoded into string: [{"Name":
         * "none","Id":…` — so a single board read writes the full JSON for every container, image,
         * volume and network on the machine. That is tens of kilobytes per read, and it rotated
         * the log the way `notify` used to.
         *
         * **And a container's JSON carries its environment.** `docker inspect` reports `Env`
         * verbatim: database passwords, API tokens, whatever the user's compose file sets. cide's
         * log is the file users are asked to send back when something breaks, and it must not be
         * a place secrets accumulate — `redact`ing a third-party crate's own formatting is not
         * possible, so the level is the control.
         *
         * `Info` rather than `Warn`: bollard says nothing at `Info`, and a genuine transport
         * failure is reported at `Warn`/`Error` and still arrives. `RUST_LOG=bollard=debug` is
         * the deliberate override for someone debugging the wire, who is then choosing to write
         * those bodies to disk.
         */
        .level_for("bollard", log::LevelFilter::Info)
        // A connected Codex console polls both sides of its WebSocket. TRACE logs
        // each poll and frame, including the payload, on the forwarding thread.
        .level_for("tokio_tungstenite", log::LevelFilter::Info)
        .level_for("tungstenite", log::LevelFilter::Info)
        // Two megabytes, three files. A session's worth of diagnostics is a few hundred
        // kilobytes; the old 40 KB could not hold one project's start-up. `KeepSome` rather
        // than `KeepAll` because a log directory that grows for ever is the other way to
        // make a log useless.
        .max_file_size(2 * 1024 * 1024)
        .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
        .build()
}

/// `deny(unused_variables)` is scoped to this function on purpose.
///
/// `run` is where every subsystem is built and handed to the app, so an unused binding here
/// means precisely one thing: something was constructed and then never wired up. That is not a
/// style problem, it is the shape of the bug this function keeps producing — `IdeServers` built
/// at launch and never offered the restored workspace, so every project came up with no
/// lockfile and no `CLAUDE_CODE_SSE_PORT` and nothing failed. Deleting the `install` call
/// leaves `ide` unused, and a warning in a build that emits none is still a thing a person has
/// to notice. This makes it stop the build instead.
#[deny(unused_variables)]
pub fn run() {
    // **Ask the user's login shell what it thinks `PATH` is, now, in the background.**
    //
    // First line of the launch and off the main thread, because the answer is wanted by the
    // first child cide forks and the question can take seconds — an interactive rc file is
    // arbitrary code. `cide_core::login_path` carries the whole argument: what a desktop launch
    // inherits instead, why no static list can name a directory that exists only inside a
    // `~/.zshrc`, the deadline, and the marker protocol that stops a chatty rc file
    // contributing its banner as a directory.
    //
    // This is the **only** call to `warm` in the workspace, and that is the design: every other
    // binary here — `cide-headless`, `cide-hook`, every test — never starts a probe, so
    // `login_path::dirs` answers empty immediately for them and their children's `PATH` is
    // composed exactly as it was before M35.
    cide_core::login_path::warm();

    // The audit compares against a mock stated at 1440x900, and this plugin restores
    // whatever size the window was last left at — quietly measuring some other viewport and
    // still reporting PASS. A diagnostic run starts from the stated geometry instead.
    #[cfg(not(target_os = "macos"))]
    let restore_geometry = std::env::var_os("CIDE_AUDIT").is_none();

    // Everything Tauri stores per application, moved onto the profile.
    //
    // `cide-core::persist` already moved every path this workspace computes for itself, but
    // four locations belong to Tauri and are resolved from the bundle identifier rather than
    // from us: the WebKit data directory (Tauri *forces* it to `LocalData/<identifier>` on
    // Linux, so localstorage, the cache and the cookie jar all live under it),
    // `tauri-plugin-log`'s output, `tauri-plugin-store`'s file, and
    // `tauri-plugin-window-state`'s geometry. Two instances sharing them means two processes
    // appending to one log and fighting over one remembered window size.
    //
    // Every one of those reads `config.identifier` at **runtime**, from this context — so
    // suffixing it here is the whole fix, and it is why the plugins registered below are not
    // a problem despite being registered first: each resolves its directory inside a `setup`
    // hook, which needs an `AppHandle` and therefore does not run until `build` below.
    //
    // `tauri.conf.json` is untouched, so packaging still asserts the shipped identifier.
    let mut context = tauri::generate_context!();
    if cide_core::profile::active().is_some() {
        let identifier = cide_core::profile::identifier(&context.config().identifier);
        tracing::info!(%identifier, "running under a profile");
        context.config_mut().identifier = identifier;
    }

    let mut builder = tauri::Builder::default()
        .manage(image_snapshots::ImageSnapshots::default())
        .manage(cmd::compare_clipboard::Comparisons::default())
        .manage(cmd::diff_navigation::Navigation::default())
        // `cide-ext://localhost/<marketplace>/<extension>/<path>`. Registered here rather than
        // in `setup`
        // because a scheme handler has to exist before the first webview is created — a window
        // that opened first would have a renderer for which the scheme does not resolve, and the
        // failure shows as a worker that never loads rather than as anything about registration.
        .register_uri_scheme_protocol(cide_ext::assets::SCHEME, ext_assets::respond)
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        // Self-update (`updater.rs`). Its config — the endpoint and the public key — is
        // `plugins.updater` in tauri.conf.json, and the plugin refuses to start without that
        // block, so the block stays even while its key is empty (which `updater::check` reads
        // as "not set up yet" and never asks).
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(log_plugin());

    #[cfg(not(target_os = "macos"))]
    if restore_geometry {
        builder = builder.plugin(
            tauri_plugin_window_state::Builder::default()
                // Geometry only. DECORATIONS is deliberately excluded — we draw the
                // titlebar, so letting the plugin restore a decoration state would fight
                // `decorations(false)` on the next launch.
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                // Windows are labelled `shell:<uuid>` / `pane:<uuid>`, so without this
                // every launch would add a fresh geometry entry and the file would grow
                // without bound.
                .map_label(cide_ipc::state_key_of)
                .build(),
        );
    }

    // A failure here costs IDE integration, not the app: without it panes still spawn, the
    // terminal still works, and Claude prints its diffs as text in the pane the way it does
    // in any other terminal. Refusing to launch over it would trade a degraded feature for
    // no editor at all.
    let ide = match ide::PendingIdeServers::new() {
        Ok(servers) => Some(servers),
        Err(error) => {
            tracing::error!(%error, "could not start the IDE subsystem; panes will run without it");
            None
        }
    };

    // The remote listener, on the same trade as the IDE subsystem above: a failure here costs a
    // feature that is off by default, and refusing to launch over it would be absurd.
    let remote = match remote::PendingRemote::new() {
        Ok(pending) => Some(pending),
        Err(error) => {
            tracing::error!(%error, "could not start the remote subsystem; no device can connect");
            None
        }
    };

    builder = builder.manage(SessionRegistry::default());
    builder = builder.manage(peer_chat::Runtime::default());
    builder = builder.manage(decision::Runtime::default());
    builder = builder
        .manage(native_plan::Runtime::default())
        .manage(native_questions::Runtime::default());
    builder = builder.manage(updater::UpdaterState::default());
    builder = builder.manage(cmd::gitlab::GitLabState::default());
    // The raw text behind rendered log lines, one bounded ring per session. See `logring`.
    builder = builder.manage(std::sync::Arc::new(logring::JsonLogRing::default()));
    // Empty until a project asks to be indexed; managed from the start so that a `fs.*`
    // command arriving before any `fs.index` answers `NoIndex` rather than failing to
    // resolve its state.
    builder = builder.manage(files::FsRegistry::default());
    builder = builder.manage(cmd::fs::FileClipState::default());
    builder = builder.manage(file_drag::DesktopDrops::default());
    // Likewise: empty until the search panel asks for something, and managed from the start
    // so that `search.query` resolves its state and answers `NoIndex` rather than failing to
    // resolve at all.
    builder = builder.manage(cmd::search::SearchRegistry::default());
    // M20. Empty until a tool tab asks for a page of log, and managed from the start for the
    // reason the one above is: `git_log` claims its job before it dispatches the walk, so a
    // command that could not resolve this state would fail outright — and `git_log_cancel` would
    // fail on the very path whose whole job is to stop a walk that is already running.
    builder = builder.manage(cmd::log::LogRegistry::default());
    // M12. Empty until a project opens, and managed from the start for the same reason as the two
    // above: `diagnostics.get` must resolve its state and answer `unavailable` with a sentence
    // rather than failing to resolve at all — a panel that cannot reach its state looks exactly
    // like a workspace with no problems.
    builder = builder.manage(lsp::DiagnosticsRegistry::default());
    // M18. Empty until a project opens, and managed from the start for the reason the three
    // above are: `tasks_board` must resolve its state and answer with a `TaskBoard` — which has a
    // word for every one of "no tracker", "an empty tracker" and "a tracker that will not parse"
    // — rather than failing to resolve at all, which the panel could only draw as a blank list.
    //
    // Behind an `Arc` because the flusher thread outlives the call that starts it; Tauri's
    // `State` hands out a reference, which a `thread::spawn` cannot keep.
    builder = builder.manage(std::sync::Arc::new(tasks_state::TasksStores::default()));
    // M28. Behind an `Arc` for the same reason and one more: its coalescer spawns the flusher
    // thread that reads a board and emits it, and being the *only* thing that does so is what
    // lets `cide://spec-changed` carry no revision. See `emit::spec_changed`.
    builder = builder.manage(std::sync::Arc::new(spec_state::SpecBoards::default()));
    // M41. Holds the machine's Docker connection and the coalescer behind
    // `cide://docker-changed`. Managed from the start rather than on first use, `SpecBoards`'
    // reason: `docker_board` resolves it on every call, and a command that cannot resolve its
    // state fails in a way the panel cannot distinguish from a daemon that is down.
    builder = builder.manage(std::sync::Arc::new(docker_state::DockerState::default()));
    // M18. Empty until something is dispatched, and managed from the start for the same reason:
    // `agents_roster` reads it on every call, and a command that cannot resolve its state fails
    // rather than answering "nothing is running", which is what an empty registry already says.
    //
    // Behind an `Arc` because the coalescer's flusher thread and every `on_exit` callback outlive
    // the call that registered them; Tauri's `State` hands out a reference, which a
    // `thread::spawn` cannot keep.
    builder = builder.manage(std::sync::Arc::new(agents::AgentRegistry::default()));
    // Milestone gates and branch verification (M83): the last results survive a restart in the
    // profile's state directory, loaded on first use rather than here.
    builder = builder.manage(std::sync::Arc::new(milestones::Checks::default()));
    builder = builder.manage(std::sync::Arc::new(proposals::Proposals::default()));
    // `ide` is deliberately *not* managed here. It is a `PendingIdeServers`, whose one method
    // ensures every restored project's server and registers the state together — so it has to
    // wait for `setup`, where the restored workspace exists to be offered. Registering it here
    // is what used to let the two steps drift apart. See `ide::PendingIdeServers`.

    builder
        // Loaded before the first window exists, so `app.get_bootstrap` can answer from a
        // real tree on the very first call rather than serving defaults and correcting
        // itself a frame later.
        .manage(WorkspaceState::load())
        // Per-file view memory. Loaded here rather than in `setup` for the same reason the
        // workspace is: `file_position` can be asked the instant a restored editor mounts, and
        // a store that resolved to nothing for the first few hundred milliseconds would put
        // every restored tab at line 1 — precisely the bug it exists to fix.
        //
        // Behind an `Arc` because the flusher thread outlives the call that starts it; Tauri's
        // `State` hands out a reference, which a `thread::spawn` cannot keep.
        .manage(std::sync::Arc::new(positions_state::PositionsState::load()))
        .manage(std::sync::Arc::new(sessions_state::SessionsState::load()))
        .manage(std::sync::Arc::new(cide_core::user_requests::Requests::load(cide_core::persist::state_dir().join("user-requests.json"))))
        // The Ctrl+Shift+T stack. Empty at launch by design — see `closed_tabs`'s note on why
        // it does not survive a restart — and managed here rather than in `setup` for the
        // plainer reason the two above are: `tab_close` pushes to it, and a command that cannot
        // resolve its state fails rather than merely losing a record.
        .manage(closed_tabs::ClosedTabs::default())
        // M22. Loaded here rather than in `setup` for the strongest version of the reason the
        // workspace is: `app_get_bootstrap` reads the resolved language table out of it, and that
        // table decides how the first editor folds. A registry that resolved to nothing for the
        // first few hundred milliseconds would mean every restored tab mounting with no fold spec
        // — precisely the failure `FoldSpecDto`'s note describes.
        //
        // Constructing it reads `extensions.json`, every marketplace clone and every installed
        // manifest, and publishes the result into `cide-lsp`'s server registry. That is disk work
        // on the main thread before the first window, and it is deliberate: it is bounded by the
        // number of installed extensions, and doing it lazily would mean the first window's
        // bootstrap raced it.
        .manage(ext_state::ExtState::new())
        // The cached `claude --version`. Managed empty and warmed from `setup` on a blocking
        // worker, so the first window's bootstrap is a cache hit instead of a fork on the
        // main loop — see `caps::ClaudeVersion`.
        .manage(caps::ClaudeVersion::default())
        .manage(caps::HarnessVersions::default())
        .invoke_handler(tauri::generate_handler![
            cmd::gitlab::gitlab_request,
            cmd::gitlab::gitlab_open_document,
            cmd::gitlab::gitlab_review_launch,
            cmd::gitlab::gitlab_draft_discuss,
            cmd::gitlab::gitlab_review_harnesses,
            cmd::gitlab::gitlab_review_run,
            cmd::gitlab::gitlab_open_url,
            cmd::gitlab::gitlab_after_push,
            cmd::gitlab::gitlab_local_file,
            cmd::app::app_quit_requested,
            cmd::app::app_ready,
            cmd::app::app_open_url,
            cmd::update::update_status,
            cmd::update::update_check,
            cmd::update::update_install,
            cmd::update::update_restart,
            cmd::app::app_get_bootstrap,
            cmd::app::workspace_rev,
            cmd::app::window_set_viewport,
            cmd::diag::diag_echo_bytes,
            cmd::diag::diag_push_bytes,
            cmd::diag::diag_report_ipc,
            cmd::diag::diag_bench_report,
            cmd::diag::diag_log,
            cmd::git::git_status,
            cmd::git::git_repos,
            cmd::git::git_worktrees,
            cmd::git::git_locate,
            cmd::git::file_properties_git,
            cmd::git::git_blame,
            cmd::git::git_blame_parent,
            cmd::git::git_log,
            cmd::log::git_log_cancel,
            cmd::git::git_commit_detail,
            cmd::git::git_commit_line_counts,
            cmd::git::git_diff_revision,
            cmd::git::git_diff_revision_files,
            cmd::git::git_file_at_revision,
            cmd::git::git_resolve_rev,
            cmd::git::git_tree_status,
            cmd::git::git_branch_info,
            cmd::git::git_branch_list,
            cmd::git::git_branch_create,
            cmd::git::git_branch_checkout,
            cmd::git::git_branch_blockers,
            cmd::git::git_branch_rename,
            cmd::git::git_branch_delete,
            cmd::git::git_fetch,
            cmd::git::git_pull,
            cmd::git::git_merge,
            cmd::file::tab_open_merge,
            cmd::git::git_conflicts,
            cmd::git::git_conflict_read,
            cmd::git::git_conflict_resolve,
            cmd::git::git_conflict_take,
            cmd::git::git_conflict_unresolve,
            cmd::git::git_merge_continue,
            cmd::git::git_merge_abort,
            cmd::file::git_diff_document,
            cmd::git::git_diff_file,
            cmd::local_review::git_review_state,
            cmd::local_review::git_review_note,
            cmd::local_review::git_review_launch,
            cmd::local_review::git_review_discuss,
            cmd::git::git_resolve_selection,
            cmd::git::git_stage,
            cmd::git::git_unstage,
            cmd::git::git_rollback,
            cmd::git::git_commit,
            cmd::git::git_push,
            cmd::git::git_push_plan,
            cmd::git::git_adopt_index,
            cmd::git::git_set_use_staging_area,
            cmd::git::git_changelist_create,
            cmd::git::git_changelist_rename,
            cmd::git::git_changelist_delete,
            cmd::git::git_changelist_move_paths,
            cmd::git::git_changelist_set_active,
            cmd::git::git_shelve,
            cmd::git::git_unshelve,
            cmd::git::git_shelf_list,
            cmd::git::git_shelf_patch,
            cmd::git::git_shelf_drop,
            cmd::git::git_stash_save,
            cmd::git::git_stash_list,
            cmd::git::git_stash_pop,
            cmd::git::git_stash_apply,
            cmd::git::git_stash_drop,
            // The commit actions — the log's right-click menu. `git_reset_preview` is the
            // read that has to answer before the confirmation dialog can be honest; the other
            // five mutate and each broadcasts `cide://git-status`. Amend and *branch from
            // here* are absent on purpose: they are `git_commit` with `amendOf` and
            // `git_branch_create` with a `startPoint`. See `cmd/git.rs`'s block header.
            cmd::git::git_revert,
            cmd::git::git_cherry_pick,
            cmd::git::git_rename_commit_preview,
            cmd::git::git_rename_commit,
            cmd::git::git_reset_preview,
            cmd::git::git_reset,
            cmd::git::git_tag_create,
            cmd::git::git_checkout_detached,
            cmd::file::claude_send_lines,
            cmd::file::claude_session_names,
            cmd::file::file_read,
            cmd::file::image_read,
            cmd::file::file_write,
            cmd::file::file_stat,
            cmd::file::file_properties,
            cmd::file::file_properties_dir,
            cmd::file::file_read_bytes,
            cmd::file::file_write_bytes,
            cmd::file::file_backup_write,
            cmd::file::file_backup_read,
            cmd::file::file_backup_clear,
            cmd::file::file_note_position,
            cmd::file::file_position,
            cmd::file::tab_open_file,
            cmd::untitled::tab_open_untitled,
            cmd::untitled::tab_set_untitled_type,
            cmd::untitled::tab_save_untitled,
            cmd::file::tab_reopen_file,
            cmd::file::terminal_open_path,
            cmd::file::tab_open_diff,
            cmd::diff_navigation::diff_navigation_prepare,
            cmd::diff_navigation::diff_navigation_release,
            cmd::diff_navigation::diff_source_open,
            cmd::diff_navigation::diff_source_read,
            cmd::diff_navigation::diff_source_reveal,
            cmd::compare_clipboard::tab_open_clipboard_diff,
            cmd::compare_clipboard::clipboard_diff_content,
            cmd::compare_clipboard::shared_document_sync,
            cmd::file::tab_retarget_diff,
            cmd::file::tab_open_revision_diff,
            cmd::file::tab_retarget_revision_diff,
            cmd::file::tab_open_revision,
            cmd::file::tab_set_dirty,
            cmd::lifecycle::app_restore_plan,
            cmd::pane::pane_split,
            cmd::pane::pane_add_row,
            cmd::pane::tab_new_run,
            cmd::pane::tab_open_conversation,
            cmd::pane::pane_close,
            cmd::pane::pane_focus,
            cmd::pane::pane_maximize,
            cmd::pane::pane_set_ratio,
            cmd::pane::pane_distribute,
            cmd::pane::pane_navigate,
            cmd::pane::pane_move,
            cmd::pane::pane_swap,
            cmd::pane::pane_bind_session,
            cmd::project::project_open,
            cmd::project::project_activate,
            cmd::project::project_close,
            cmd::project::project_reorder,
            cmd::project::project_pick,
            cmd::new_project::project_new_probe,
            cmd::new_project::project_pick_location,
            cmd::new_project::project_new,
            cmd::project::project_recent,
            cmd::project::project_open_recent,
            cmd::project::project_forget_recent,
            cmd::project::project_reveal,
            cmd::project::tab_new_claude,
            cmd::peer_chat::peer_chat_open,
            cmd::peer_chat::peer_chat_configure,
            cmd::peer_chat::peer_chat_pause,
            cmd::peer_chat::peer_chat_receipts,
            cmd::peer_chat::peer_chat_reviews,
            cmd::peer_chat::peer_chat_plan,
            cmd::project::tab_activate,
            cmd::project::tab_close,
            cmd::project::tab_reorder,
            cmd::project::tab_reopen_closed,
            cmd::session::session_spawn,
            cmd::session::session_attach,
            cmd::session::claude_diff_content,
            cmd::session::claude_diff_result,
            cmd::session::session_ack,
            cmd::session::session_detach,
            cmd::session::session_scrollback,
            cmd::session::session_cwd,
            cmd::session::session_in_alternate_screen,
            cmd::session::session_write,
            cmd::session::session_resize,
            cmd::session::session_exit,
            cmd::session::session_has_exited,
            cmd::session::session_list,
            cmd::session::session_kill,
            cmd::session::session_log_detail,
            cmd::session::session_resumable,
            cmd::settings::settings_get,
            cmd::settings::settings_defaults,
            cmd::settings::project_harness_get,
            cmd::settings::project_indexing_get,
            cmd::settings::project_indexing_set,
            cmd::settings::project_harness_set,
            decision::decision_snapshot,
            decision::decision_clear,
            decision::decision_feedback,
            decision::decision_auto,
            decision::decision_probe,
            cmd::settings::project_harness_effective,
            cmd::settings::harness_cli_version,
            cmd::settings::opencode_cli_support,
            cmd::settings::settings_set,
            cmd::settings::tab_open_settings,
            cmd::settings::keymap_report,
            cmd::settings::keymap_edit,
            cmd::settings::graphics_status,
            cmd::settings::claude_headless,
            cmd::settings::claude_commit_message,
            cmd::settings::claude_commit_message_cancel,
            cmd::settings::claude_explain_selection,
            cmd::settings::claude_cli_support,
            cmd::settings::codex_cli_support,
            cmd::settings::app_open_log_dir,
            cmd::clipboard::clipboard_write_image,
            cmd::settings::scheme_import,
            cmd::settings::scheme_remove,
            cmd::window::window_detach_pane,
            cmd::window::window_redock_pane,
            cmd::window::window_detach_tab,
            cmd::window::window_redock_tab,
            cmd::window::window_reveal_pane,
            cmd::window::window_set_mode,
            cmd::window::window_close,
            cmd::window::window_list,
            cmd::window::window_is_zoomed,
            cmd::window::window_toggle_zoom,
            cmd::window::window_set_awaiting,
            cmd::remote::remote_status,
            cmd::remote::remote_devices,
            cmd::remote::remote_pairing_start,
            cmd::remote::remote_pairing_progress,
            cmd::remote::remote_pairing_cancel,
            cmd::remote::remote_device_forget,
            cmd::remote::remote_device_rename,
            cmd::window::window_awaiting_sessions,
            cmd::project::project_running_counts,
            cmd::fs::fs_index,
            cmd::fs::fs_close,
            cmd::fs::fs_status,
            cmd::fs::fs_index_diagnostics,
            cmd::fs::fs_restart_index,
            cmd::fs::fs_tree_count,
            cmd::fs::fs_tree_rows,
            cmd::fs::fs_tree_match,
            cmd::fs::tree_match_labels,
            cmd::fs::fs_expand,
            cmd::fs::fs_browse_page,
            cmd::fs::fs_refresh,
            cmd::fs::fs_collapse,
            cmd::fs::fs_collapse_all,
            cmd::fs::fs_expand_all,
            cmd::fs::fs_reveal,
            cmd::fs::fs_show_in_manager,
            cmd::fs::fs_open_external,
            cmd::fs::fs_paths_exist,
            cmd::fs::fs_stat_paths,
            cmd::fs::fs_read_file,
            cmd::fs::fs_write_file,
            cmd::fs::fs_create,
            cmd::fs::fs_create_in,
            cmd::fs::fs_paste_image,
            cmd::fs::fs_scratch_new,
            cmd::fs::fs_notes_ensure,
            cmd::fs::fs_writable_roots,
            cmd::fs::fs_reveal_roots,
            cmd::fs::fs_rename,
            cmd::fs::fs_delete,
            cmd::fs::fs_paste,
            cmd::fs::fs_paste_plan,
            file_drag::fs_drop_claim,
            file_drag::fs_drop_plan,
            file_drag::fs_drop_paste,
            file_drag::fs_drop_open,
            file_drag::fs_drag_start,
            cmd::fs::fs_clip_get,
            cmd::fs::fs_clip_set,
            cmd::fs::fs_clip_clear,
            cmd::picker::picker_query,
            cmd::picker::picker_rank,
            cmd::picker::picker_index_libraries,
            cmd::search::search_query,
            cmd::search::search_cancel,
            cmd::search::search_scope_suggest,
            cmd::search::search_session_start,
            cmd::search::search_session_page,
            cmd::search::search_session_pin,
            cmd::search::search_session_list,
            cmd::search::search_session_rerun,
            cmd::search::search_session_cancel,
            cmd::search::search_session_close,
            cmd::symbols::symbols_outline,
            cmd::symbols::symbols_index,
            cmd::symbols::symbol_query,
            cmd::diagnostics::diagnostics_get,
            cmd::diagnostics::language_servers_get,
            cmd::diagnostics::language_servers_control,
            cmd::diagnostics::language_servers_logs,
            cmd::diagnostics::diagnostics_did_open,
            cmd::diagnostics::diagnostics_did_change,
            cmd::diagnostics::diagnostics_did_save,
            cmd::diagnostics::diagnostics_did_close,
            cmd::diagnostics::diagnostics_definition,
            cmd::diagnostics::docs_lookup,
            cmd::diagnostics::docs_page,
            cmd::diagnostics::tab_open_docs,
            cmd::diagnostics::diagnostics_probe,
            cmd::diagnostics::diagnostics_usages,
            cmd::diagnostics::diagnostics_usages_cancel,
            cmd::diagnostics::diagnostics_completion,
            cmd::diagnostics::diagnostics_completion_cancel,
            cmd::diagnostics::diagnostics_completion_resolve,
            cmd::diagnostics::diagnostics_implementations,
            cmd::diagnostics::diagnostics_refresh,
            cmd::diagnostics::diagnostics_restart,
            // --- M26: Reformat code ---
            cmd::format::format_document,
            cmd::diagnostics::diagnostics_invalidate_caches,
            // --- M18: the git tool window ---
            cmd::toolwindow::tool_window_set_layout,
            cmd::toolwindow::tool_window_activate,
            cmd::toolwindow::tool_window_open_history,
            cmd::toolwindow::tool_window_close_history,
            // --- M18: the task tracker ---
            cmd::tasks::tasks_board,
            // M68: the board carries rows, so a body and a log are fetched, and searching them
            // happens where they live.
            cmd::tasks::task_get,
            cmd::tasks::task_dispatch_status,
            cmd::tasks::task_search,
            cmd::tasks::task_new,
            cmd::tasks::task_new_with_proposal,
            cmd::tasks::task_propose,
            cmd::tasks::task_edit,
            cmd::tasks::task_respond,
            user_requests::user_requests_list,
            user_requests::user_request_dismiss,
            user_requests::user_request_respond,
            cmd::tasks::task_delete,
            // M39: attachments.
            cmd::tasks::task_attach,
            cmd::tasks::task_attach_clipboard,
            cmd::tasks::task_attachment_stage_clipboard,
            cmd::tasks::task_pick_attachments,
            cmd::tasks::task_attachment_image,
            cmd::tasks::task_attachment_open,
            cmd::tasks::task_attachment_reveal,
            // M28: OpenSpec.
            cmd::spec::spec_board,
            cmd::spec::spec_change,
            cmd::spec::spec_artifact,
            cmd::spec::spec_validate,
            cmd::spec::spec_init,
            cmd::spec::spec_propose,
            cmd::spec::spec_propose_for_task,
            cmd::spec::spec_split_work,
            cmd::spec::spec_run_command,
            cmd::spec::spec_dispatch_to_session,
            cmd::spec::spec_requirement_set,
            cmd::spec::spec_task_set,
            cmd::spec::spec_change_plan,
            cmd::spec::spec_change_archive,
            cmd::spec_sessions::spec_harnesses,
            cmd::spec_sessions::spec_settings_get,
            cmd::spec_sessions::spec_settings_set,
            cmd::spec_sessions::spec_session_start,
            cmd::spec_images::spec_images_stage,
            cmd::spec_images::spec_images_release,
            cmd::spec_images::spec_images_pick,
            cmd::spec_sessions::spec_runs,
            cmd::spec_sessions::spec_session_dismiss,
            cmd::spec_sessions::spec_checkouts,
            cmd::spec_sessions::spec_publish,
            cmd::spec_sessions::spec_integrate,
            cmd::spec::spec_accept_preview,
            cmd::spec::spec_accept,
            cmd::spec::tab_open_spec,
            cmd::spec::spec_config_get,
            cmd::spec::spec_config_set,
            cmd::spec::spec_schemas,
            // M41: Docker.
            cmd::docker::docker_board,
            cmd::docker::docker_container_action,
            cmd::docker::docker_remove,
            cmd::docker::docker_volume_size,
            cmd::docker::docker_use_endpoint,
            cmd::docker::docker_session_open,
            cmd::docker::docker_inspect,
            cmd::docker::docker_compose_action,
            cmd::docker::docker_compose_plan,
            cmd::docker::docker_watch,
            cmd::docker::docker_open_inspect,
            cmd::docker::docker_files_list,
            cmd::docker::docker_files_read,
            cmd::docker::docker_open_files,
            cmd::docker::docker_detail,
            cmd::docker::docker_recreate,
            cmd::docker::docker_files_download,
            // --- M18: subagent orchestration ---
            cmd::agents::agents_roster,
            cmd::agents::agents_config_get,
            cmd::agents::agents_config_set,
            cmd::agents::agents_dispatch,
            cmd::agents::agents_stop,
            cmd::agents::agents_pause,
            cmd::agents::agents_resume,
            cmd::agents::agents_retry_turn,
            cmd::agents::agents_ack_stale_turn,
            cmd::agents::agents_run_open,
            cmd::sessions::sessions_list,
            cmd::sessions::sessions_conversation_read,
            cmd::sessions::sessions_conversation_detail,
            cmd::sessions::sessions_user_inputs,
            cmd::sessions::sessions_search,
            cmd::sessions::sessions_open,
            cmd::sessions::sessions_organize,
            cmd::agents::agents_integrate,
            cmd::agents::agents_plan_now,
            cmd::agents::milestones_get,
            cmd::agents::milestones_set,
            cmd::agents::milestones_gate_run,
            cmd::agents::milestones_accept,
            cmd::agents::milestones_detach_inbox,
            cmd::agents::milestones_check_log,
            cmd::agents::proposal_accept,
            cmd::agents::proposal_reject,
            cmd::agents::agents_draft,
            cmd::agents::agents_models,
            cmd::agents::llm_test_model,
            cmd::agents::llm_pool_state,
            cmd::agents::llm_pool_reset,
            cmd::agents::llm_probe_limits,
            cmd::agents::agent_overrides_get,
            cmd::agents::agent_overrides_set,
            cmd::agents::agent_override_profiles,
            cmd::agents::agents_save,
            cmd::agents::agents_delete,
            // --- M22: extensions and their marketplaces ---
            cmd::ext::ext_snapshot,
            cmd::ext::ext_reload,
            cmd::ext::ext_connect,
            cmd::ext::ext_disconnect,
            cmd::ext::ext_refresh,
            cmd::ext::ext_install,
            cmd::ext::ext_uninstall,
            cmd::ext::ext_set_enabled,
            cmd::ext::ext_set_rail_icon,
            cmd::ext::ext_set_setting,
            cmd::ext::ext_publish_diagnostics,
            cmd::ext::ext_page,
            cmd::ext::tab_open_extension,
            cmd::ext::ext_open_link,
        ])
        .on_window_event(|window, event| {
            match event {
                // A close from the window manager — Alt+F4, the compositor's own button —
                // never reaches a command, and for a detached pane the difference is the pane
                // itself: it has to go back in its tab rather than disappear with the window
                // that was showing it, taking a live session out of reach.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if cmd::window::intercept_close(
                        window.app_handle(),
                        &cide_ipc::WindowLabel(window.label().to_string()),
                    ) {
                        api.prevent_close();
                    }
                }

                /*
                 * Where the user is, which is half of whether a window should be asking for
                 * them.
                 *
                 * **Both directions, and the `false` one is the fix for "i saw it once only".**
                 * The old arm was `Focused(true)` alone, lowering the urgency hint because
                 * Tauri documents that a window manager "might not" clear it on input. That
                 * half is still here and still required. What was missing is that an urgency
                 * hint on the *active* window is meaningless — KWin's `demandAttention` starts
                 * `if (isActive()) set = false;` — so the request made the instant a turn
                 * finished was **dropped** whenever the user happened to be in the window, and
                 * the old comment here ("the hint goes back up when the count next changes")
                 * was wrong about the one case that matters: for a session that is already
                 * waiting, the count never changes again. The user's loop after the first turn
                 * is come back, read it, type the next thing, stay in the window while it runs
                 * — so every turn after the first raised a hint into a focused window, had it
                 * dropped, and nothing re-asked when they walked away.
                 *
                 * So the hint is a level now, not an edge: `focus_changed` records where the
                 * user is and re-runs `retitle`, which recomputes both surfaces of every
                 * window from `windows::announce`. Coming to a window lowers its hint; leaving
                 * a window that still holds an unread finished turn raises it.
                 *
                 * Deliberately **still only the window's own surfaces**, and not the awaiting
                 * set. Coming to a window is not "I have read every session in it": a shell
                 * holds every tab of every project it shows, and clearing those markers on a
                 * window focus would wipe the pane and project badges for conversations the
                 * user has not opened. Those clear per pane, on a click or a keystroke into
                 * that pane, which is the act that actually means someone read it. The hint is
                 * about the *window*; the markers are about the sessions.
                 */
                tauri::WindowEvent::Focused(has_focus) => {
                    cmd::window::focus_changed(
                        window.app_handle(),
                        &cide_ipc::WindowLabel(window.label().to_string()),
                        *has_focus,
                    );
                }

                // A window that has gone takes its focus record with it, so a reused label
                // can never inherit "the user is already in there" and fall silent for ever.
                // The announcement cache goes with it for the same reason: a stale entry
                // would swallow the first real title of a window that reused the label.
                tauri::WindowEvent::Destroyed => {
                    window.app_handle().state::<lsp::DiagnosticsRegistry>().forget_window(window.label());
                    window.app_handle().state::<cmd::diff_navigation::Navigation>().forget_window(window.label());
                    let label = cide_ipc::WindowLabel(window.label().to_string());
                    window.app_handle().state::<cmd::search::SearchRegistry>()
                        .cancel_search_window(window.label());
                    window.app_handle().state::<decision::Runtime>().forget_window(window.label());
                    crate::windows::forget_focused(&label);
                    crate::windows::forget_announced(&label);
                }

                _ => {}
            }
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            windows::macos::load(app.handle());
            // Before any window exists, so the first mutation can already broadcast.
            app.state::<WorkspaceState>()
                .attach_app(app.handle().clone());
            // Before the first window, so a signal arriving during startup still finds a
            // shutdown path rather than the default disposition.
            lifecycle::install_signal_handlers(app.handle());
            // And the other half of an OS shutdown: logind announces it before systemd
            // signals anything, so the quit can run as a quit. See `logind`'s header.
            #[cfg(target_os = "linux")]
            logind::watch(app.handle());

            // Before any pane can spawn a shell. The renderer's flag defaults to on, so
            // without this a profile that had turned it off would render the first lines of
            // every shell it opened before the user next touched the settings form — the
            // one write `settings_set` cannot do, because it only ever sees a change.
            lifecycle::set_json_logs(
                app.state::<WorkspaceState>()
                    .with(|ws| ws.settings.terminal.json_logs),
            );

            // Warm the `claude --version` cache off the main thread, against the binary the
            // restored workspace names, so the first window's bootstrap is a lookup rather
            // than a fork racing the fork. Losing the race costs one extra probe, not a
            // wrong answer — see `caps::ClaudeVersion::get`.
            {
                let versions = app.state::<caps::ClaudeVersion>().inner().clone();
                let binary = app
                    .state::<WorkspaceState>()
                    .with(|ws| ws.settings.claude.cli.binary.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    versions.get(&binary, cmd::app::claude_version);
                });
            }

            // The workspace's own flusher, and it is first because it is the file whose loss
            // costs the most: until M73 nothing called `flush_if_due` at all — there is no app
            // tick — so `workspace.json` was written exactly once per run, at teardown, and a
            // session that did not exit cleanly lost every layout change and every setting it
            // had made. See `workspace_state::start_flusher`.
            WorkspaceState::start_flusher(app.handle().clone());

            // The view-position store's own flusher. Its own thread and its own timer, for the
            // same reason and by the same pattern. See `positions_state.rs`.
            app.state::<std::sync::Arc<positions_state::PositionsState>>()
                .start_flusher();

            // The session journal's (M133), by the same pattern. See `sessions_state.rs`.
            app.state::<std::sync::Arc<sessions_state::SessionsState>>()
                .start_flusher(app.handle().clone());

            // And the task trackers'. Same shape, same reason, and one more of its own: this is
            // the only store in the process whose file has writers cide does not control, so its
            // tick is also what notices a `git pull` moving `.cide/tasks.json` under an open
            // panel and broadcasts the merged board. See `tasks_state`.
            app.state::<std::sync::Arc<tasks_state::TasksStores>>()
                .start_flusher(app.handle().clone());

            // Unsaved buffers a crash kept (M117) that no tab can ask for any more — closed with
            // Discard, or a month old. Before any editor mounts, from the tree as it was loaded.
            // A snapshot, not `with`: the sweep reads `closed.json`, and no disk read belongs
            // under the workspace lock.
            cmd::file::sweep_backups(&app.state::<WorkspaceState>().snapshot());

            // Before the listener binds, so a `SIGKILL`ed previous run's socket is gone
            // rather than accumulating one file per hard kill for the life of the account.
            // Keyed on pid liveness and refuses anything it cannot establish as dead — see
            // `cide_claude::orphans::sweep_hook_sockets`.
            let swept = cide_claude::orphans::sweep_hook_sockets();
            if swept > 0 {
                tracing::info!(swept, "removed hook sockets left by a previous run");
            }

            // Before any pane spawns, because a child that starts without `CIDE_HOOK_SOCK`
            // in its environment never reports at all — there is no later moment at which it
            // can be told where to send hooks.
            match hooks::HookServer::start(app.handle().clone()) {
                Ok(server) => {
                    app.manage(server);
                }
                // Costs live token figures, the fast buffer reload, and a close confirm that
                // can tell busy from idle. Claude Code runs fine with no hooks configured, so
                // this degrades rather than refusing to launch.
                Err(error) => {
                    tracing::error!(%error, "no hook socket; sessions will report no state")
                }
            }

            // And the agent-RPC socket, beside it and for the identical ordering reason: a child
            // that starts without `CIDE_AGENT_SOCK` in its environment can never be told where
            // the task tools are, because `--mcp-config` is read at exec and the bridge reads the
            // variable once, on connect.
            //
            // A *separate* socket from the one above rather than a second vocabulary on it — the
            // hook socket is write-and-forget and strictly serialised, this one is a
            // request/response conversation that does file I/O. See `agent_rpc`'s header.
            match agent_rpc::AgentRpcServer::start(app.handle().clone()) {
                Ok(server) => {
                    app.manage(server);
                }
                // Costs every session its `cide_task_*` tools; costs nothing else. The bridge is
                // written to degrade into a valid MCP server with an empty tool list when it
                // cannot connect, precisely so that this failure is not a broken `claude`.
                Err(error) => {
                    tracing::error!(%error, "no agent rpc socket; sessions get no task tools")
                }
            }

            // And the editor socket, third and last of the three, for the same ordering reason
            // again: `CIDE_EDIT_SOCK` is read out of a child's environment at exec, so a pane
            // spawned before this binds has no way to be told about it later.
            //
            // A *separate* socket from both above rather than a fourth verb on either — the hook
            // socket is write-and-forget and strictly serialised, the agent socket's header line
            // is an authorisation decision about MCP tools, and this one blocks a thread for as
            // long as a human is editing a file. See `edit_wait`'s header.
            match edit_wait::EditWaitServer::start(app.handle().clone()) {
                Ok(server) => {
                    app.manage(server);
                }
                // Costs Ctrl+G in a Claude pane and nothing else: `child_env::editor_env` sets
                // `EDITOR` only when there is a socket to name, so a child gets exactly the
                // environment it had before this feature existed and the CLI falls back to its
                // own guess.
                Err(error) => {
                    tracing::error!(%error, "no edit socket; $EDITOR is left to the user's own")
                }
            }

            // The spinner, **after** the three sockets and deliberately so: a project it wakes
            // gets a `claude` that needs `CIDE_HOOK_SOCK` and `CIDE_AGENT_SOCK` in its
            // environment at exec — without the first it reports no state and the spun tab's
            // own pane never counts as busy, and without the second the run it is being asked
            // to plan has no tracker tools to plan with. It sleeps a full `POLL` before its
            // first pass, so nothing here is racing it, but the ordering states the dependency
            // rather than relying on that.
            spinner::start(app.handle().clone());
            user_requests::start(app.handle().clone());

            // One IDE server per restored project, for the same ordering reason as the hook
            // socket above and with the same consequence for getting it wrong: a pane spawns
            // with `CLAUDE_CODE_SSE_PORT` read out of the environment at exec, and a `claude`
            // that starts without it never finds this project's server at all.
            //
            // `ensure` is otherwise called only from `project_open`, which a restoring launch
            // never reaches — the projects arrive from `workspace.json` — so without this the
            // headline feature was missing on every launch but the first.
            if let Some(pending) = ide {
                // The snapshot is taken and dropped before any server starts: `ensure` blocks
                // on a runtime, and holding the workspace lock across that would stall every
                // command behind a port bind.
                let ws = app.state::<WorkspaceState>().snapshot();
                // Ensuring and managing are one call because they were two, and the bug was
                // that they could disagree. See `ide::PendingIdeServers`.
                pending.install(app.handle(), &ws);
            }

            // And the remote listener, from the same snapshot and for the same reason the block
            // above gives: a subsystem installed only by a command is one every restoring launch
            // comes up without, and this one's whole job is to be there before anybody looks.
            if let Some(pending) = remote {
                let ws = app.state::<WorkspaceState>().snapshot();
                pending.install(app.handle(), &ws);
            }

            // And one set of language servers per restored project — the exact same omission as
            // the block above, one feature over, with the same cause and the same symptom.
            //
            // `DiagnosticsRegistry::ensure` is otherwise called only from `project_open`, which a
            // restoring launch never reaches, so every launch but the one where the user opened
            // the project by hand came up with no analyser at all: no rust-analyzer process, an
            // `unavailable` panel, `✗ — ⚠ —` in the status bar, and `getDiagnostics` answering
            // `[]` to Claude. Each of those is individually indistinguishable from "this
            // workspace is fine", which is what made it survive a full green gate.
            //
            // After `pending.install`, deliberately: `ensure` here links each project's store
            // into the IDE server that the line above just started, so `getDiagnostics` answers
            // from live data on a restored launch too. `ide::link_diagnostics` documents why the
            // link is made from both ends rather than by fixing an order.
            {
                let ws = app.state::<WorkspaceState>().snapshot();
                if let Some(registry) = app.try_state::<lsp::DiagnosticsRegistry>() {
                    for (project, roots) in ide::servable_projects(&ws) {
                        registry.ensure(app.handle(), project, roots);
                        ide::link_diagnostics(app.handle(), project);
                    }
                }
            }

            // And one task tracker per restored project — the *third* registry to need this line,
            // written here because the two blocks above are each a record of what happens without
            // it: a registry reachable only from `project_open` is a registry every restoring
            // launch comes up without, and in all three cases the absence has no symptom of its
            // own. A project with no store here would have a Tasks panel that works (the commands
            // `ensure` for themselves) and a flusher that watches nothing — so an agent's comment
            // or a teammate's `git pull` would sit unwritten and unseen until the next mutation,
            // which is precisely the class of failure that has no error message.
            //
            // `servable_projects` rather than a walk of its own, for the reason its doc gives
            // about the language servers: every one of these features needs "every project the
            // restored workspace holds", and two walks of one tree are two chances for a project
            // to get one half and not the other. Its 32-project cap costs nothing here — the
            // commands `ensure` on their own — beyond the tick, which the next `project_open`
            // restores.
            {
                let ws = app.state::<WorkspaceState>().snapshot();
                let stores = app.state::<std::sync::Arc<tasks_state::TasksStores>>();
                for (project, roots) in ide::servable_projects(&ws) {
                    // `roots[0]`: one project, one tracker. A project with no roots fails
                    // validation, so this only ever skips a file we could not have named.
                    if let Some(root) = roots.first() {
                        stores.ensure(project, root);
                    }
                }

                // The runs the last process could not take with it, back as `Interrupted` rows
                // — and paused queues back as paused. Filtered to the projects the restored
                // workspace actually holds; before any window exists, so the first roster a
                // panel reads already carries them and no emit is owed.
                let agents = app.state::<std::sync::Arc<agents::AgentRegistry>>();
                agents.restore_snapshot(
                    |project| ws.projects.contains_key(&project),
                    // The root a finished row's conversation is filed under, for the one
                    // filesystem check restore makes per row (M42). A rootless project fails
                    // validation, so `None` here only ever skips a row we could not open.
                    |project| {
                        ws.projects
                            .get(&project)
                            .and_then(|p| p.roots.first().map(|root| root.path.clone()))
                    },
                    ws.settings.claude.cli.inject.resume.enabled,
                );

                // What the last cide's runs left running in their worktrees — every run from
                // before M119, and any run whose cide crashed before `end_tree` could finish it.
                // Nothing of this process's is running yet, and a run another profile's cide is
                // hosting in the same project has a live parent, so only orphans are taken; see
                // `agents::end_leftovers_in`. A thread, because it is a `/proc` walk per project
                // and a launch waits for nothing it does not need. (M119)
                let worktree_dirs: Vec<std::path::PathBuf> = ws
                    .projects
                    .values()
                    .filter_map(|p| p.roots.first())
                    .map(|root| cide_git::worktree::path_of(&root.path, ""))
                    .collect();
                if let Err(error) = std::thread::Builder::new()
                    .name("cide-leftovers".into())
                    .spawn(move || {
                        for dir in worktree_dirs.iter().filter(|d| d.is_dir()) {
                            agents::end_leftovers_in(dir);
                        }
                    })
                {
                    tracing::warn!(%error, "no thread to end what the last runs left running");
                }
            }

            restore_windows(app.handle())?;

            // The runs the last cide's restart interrupted, continued (M118). After the windows,
            // on a thread of its own and a moment later: each project's config is read off the
            // disk, and a child forked before the hook and agent sockets answer would be a run
            // cide cannot hear.
            {
                let app = app.handle().clone();
                if let Err(error) = std::thread::Builder::new()
                    .name("cide-resume-runs".into())
                    .spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(3));
                        let agents = app.state::<std::sync::Arc<agents::AgentRegistry>>();
                        agents.resume_after_restart(&app);
                    })
                {
                    tracing::warn!(%error, "no thread to resume interrupted runs; Resume still does it");
                }
            }

            // Whether GitHub has a newer release. After the windows, so the check never
            // competes with the restore, and on a thread of its own that sleeps first — see
            // `updater::start`. The windows also pull `update_status` on mount, so one whose
            // listener is not up yet when the event fires still hears about it.
            updater::start(app.handle());

            // Sessions no pane has shown for a while. See `reaper` for what holds one.
            reaper::start(app.handle().clone());

            // After the windows, because the dock menu is a *view* of the projects those
            // windows show and installing it first would put a menu on screen before there was
            // anything for a pick to raise. A no-op off macOS; `dock`'s header says why there
            // is no Linux counterpart to write.
            dock::install(app.handle());
            // *Check for Updates…* under *About cide*. A no-op off macOS, where cide has no
            // menu bar; `app_menu`'s header says why the default menu is kept whole.
            app_menu::install(app.handle());
            Ok(())
        })
        .build(context)
        .expect("failed to build the cide application")
        .run(|app, event| {
            match event {
                // `ExitRequested` covers a window close and a quit from the UI. A SIGTERM
                // never reaches it, which is why `lifecycle` also owns a signal thread.
                //
                // It is answered by `lifecycle::exit_requested` rather than by `shutdown`
                // directly, because this arm runs **on the GTK main thread** and the teardown
                // it used to run inline takes seconds: two file writes, the IDE servers, every
                // language server's own kill ladder and then the children's. Nothing repainted
                // for the whole of it and the compositor greyed the window out — the "closing
                // freezes the window" report. `exit_requested` holds the exit with
                // `api.prevent_exit()`, runs the teardown on a worker, and asks for the exit
                // again when it is done; `api` is what makes that possible, so this arm has to
                // bind it rather than match `{ .. }`.
                //
                // `Exit` is the *other* way out, and on macOS it is the only one the common
                // gesture takes. ⌘Q goes `NSApp terminate:` → `applicationWillTerminate` →
                // `AppState::exit()` → `Event::LoopDestroyed`, which tauri-runtime-wry turns
                // into `RunEvent::Exit` — `ExitRequested` is never raised and no signal is
                // sent, so with only the arm above a ⌘Q would skip `shutdown` entirely: the
                // 500 ms workspace debounce would go unflushed and the SIGHUP→SIGTERM→SIGKILL
                // ladder would never run, orphaning every `claude` and every language server.
                // That is the whole of the quit path on a Mac, because cide binds no quit
                // command of its own and ⌘Q comes from tauri's default macOS menu.
                //
                // Costs Linux nothing and is a small correctness win there too: `Exit` also
                // follows `app.exit(code)` and a runtime-initiated teardown, both of which
                // reach here without an `ExitRequested`. `shutdown` sets `SHUTTING_DOWN`
                // first, so the ordinary Linux sequence — `ExitRequested`, the teardown on its
                // worker, the worker's own `app.exit`, a second `ExitRequested`, then `Exit` —
                // still runs the ladder exactly once. What the later calls do is *wait* for
                // the one in flight, which by then has already finished.
                tauri::RunEvent::ExitRequested { code, api, .. } => {
                    lifecycle::exit_requested(app, code, &api);
                }
                tauri::RunEvent::Exit => {
                    app.state::<cmd::fs::FileClipState>().release_on_exit();
                    lifecycle::shutdown(app);
                    app.state::<image_snapshots::ImageSnapshots>().clear();
                }
                _ => {}
            }
        });
}
