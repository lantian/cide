//! AppKit window placement. All screen and NSWindow access, including notification
//! delivery, happens on the main queue. Shutdown only reads the saved Rust records.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::ptr::NonNull;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use block2::RcBlock;
use core_foundation::base::TCFType;
use core_foundation::uuid::{CFUUID, CFUUIDRef};
use core_graphics::display::CGDisplay;
use dispatch2::{DispatchQueue, DispatchTime};
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, ProtocolObject};
use objc2_app_kit::*;
use objc2_foundation::{
    MainThreadMarker, NSNotification, NSNotificationCenter, NSNotificationName, NSNumber,
    NSObjectProtocol, NSOperationQueue, NSPoint, NSRect, NSSize, ns_string,
};
use parking_lot::Mutex;
use tauri::{AppHandle, Manager, WebviewWindow, Window};

use super::placement::{Display, Placement, Rect, SavedPlacements, screen_for};
use super::{MIN_HEIGHT, MIN_WIDTH};
use crate::workspace_state::WorkspaceState;

struct Store {
    path: Option<PathBuf>,
    saved: Mutex<SavedPlacements>,
}

fn workspace_labels(app: &AppHandle) -> BTreeSet<String> {
    app.state::<WorkspaceState>()
        .with(|ws| ws.windows.keys().map(|label| label.0.clone()).collect())
}

pub(crate) fn load(app: &AppHandle) {
    let path = std::env::var_os("CIDE_AUDIT")
        .is_none()
        .then(|| cide_core::persist::state_dir().join("window-placements.json"));
    let saved = path
        .as_ref()
        .map(|path| {
            let legacy = app
                .path()
                .app_config_dir()
                .ok()
                .map(|dir| dir.join(tauri_plugin_window_state::DEFAULT_FILENAME));
            SavedPlacements::load(path, legacy.as_deref(), &workspace_labels(app))
        })
        .unwrap_or_default();
    app.manage(Arc::new(Store {
        path,
        saved: Mutex::new(saved),
    }));
}

pub(crate) fn save(app: &AppHandle) {
    if let Some(store) = app.try_state::<Arc<Store>>()
        && let Some(path) = &store.path
    {
        let labels = workspace_labels(app);
        if let Err(error) = store.saved.lock().save(path, &labels) {
            tracing::warn!(%error, "could not save Mac window placements");
        }
    }
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn CGDisplayCreateUUIDFromDisplayID(display: u32) -> CFUUIDRef;
}

fn display_id(number: u32) -> String {
    // The Window Server can assign a new numeric ID on reconnect. The Create function
    // returns an owned CFUUID, which wrap_under_create_rule releases after conversion.
    let uuid = unsafe { CGDisplayCreateUUIDFromDisplayID(number) };
    if uuid.is_null() {
        return format!("display-{number}");
    }
    let uuid = unsafe { CFUUID::wrap_under_create_rule(uuid) };
    uuid::Uuid::from(uuid).to_string()
}

fn desktop(rect: NSRect) -> Rect {
    Rect {
        x: rect.origin.x,
        y: -(rect.origin.y + rect.size.height),
        width: rect.size.width,
        height: rect.size.height,
    }
}

fn native(rect: Rect) -> NSRect {
    NSRect::new(
        NSPoint::new(rect.x, -(rect.y + rect.height)),
        NSSize::new(rect.width, rect.height),
    )
}

fn displays(mtm: MainThreadMarker) -> Vec<Display> {
    NSScreen::screens(mtm)
        .iter()
        .filter_map(|screen| {
            let number = screen
                .deviceDescription()
                .objectForKey(ns_string!("NSScreenNumber"))?
                .downcast::<NSNumber>()
                .ok()?
                .unsignedIntValue();
            let display = CGDisplay::new(number);
            if display.is_asleep() || !display.is_active() {
                return None;
            }
            let frame = desktop(screen.frame());
            let work = desktop(screen.visibleFrame());
            if !frame.valid() || !work.valid() {
                return None;
            }
            Some(Display {
                id: display_id(number),
                frame,
                work,
                scale: screen.backingScaleFactor(),
            })
        })
        .collect()
}

struct Observer {
    center: Retained<NSNotificationCenter>,
    token: Retained<ProtocolObject<dyn NSObjectProtocol>>,
}

impl Drop for Observer {
    fn drop(&mut self) {
        // The token belongs to this center. Window teardown runs on the main queue.
        unsafe { self.center.removeObserver(self.token.as_ref()) }
    }
}

#[derive(Clone, Copy)]
enum Notice {
    Recover,
    ScreenChanged,
    MoveStart,
    ResizeStart,
    ResizeEnd,
    FrameChanged,
    FullscreenStart,
    FullscreenEnd,
    Closed,
}

thread_local! {
    static WINDOWS: RefCell<BTreeMap<String, Rc<Tracked>>> = const { RefCell::new(BTreeMap::new()) };
}

fn lookup(label: &str) -> Option<Rc<Tracked>> {
    WINDOWS.with_borrow(|windows| windows.get(label).cloned())
}

fn observe(
    center: &Retained<NSNotificationCenter>,
    name: &NSNotificationName,
    object: Option<&AnyObject>,
    label: &str,
    notice: Notice,
) -> Observer {
    let label = label.to_owned();
    let block = RcBlock::new(move |_: NonNull<NSNotification>| {
        if let Some(tracked) = lookup(&label) {
            tracked.notified(notice);
        }
    });
    // The block captures a Send label and an enum. AppKit invokes it on the main queue.
    let token = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(name),
            object,
            Some(&NSOperationQueue::mainQueue()),
            &block,
        )
    };
    Observer {
        center: center.clone(),
        token,
    }
}

struct Tracked {
    label: String,
    _observers: Vec<Observer>,
    window: Retained<NSWindow>,
    store: Arc<Store>,
    mtm: MainThreadMarker,
    layout: RefCell<Vec<Display>>,
    last_frame: Cell<Rect>,
    gesture_start: Cell<Option<Rect>>,
    applying: Cell<bool>,
    fullscreen_transition: Cell<bool>,
    recovery_pending: Cell<bool>,
    last_recovery: Cell<Option<Instant>>,
    native_move: Cell<bool>,
    scheduled: Cell<bool>,
}

impl Tracked {
    fn frame(&self) -> Rect {
        desktop(self.window.frame())
    }

    fn fullscreen(&self) -> bool {
        self.fullscreen_transition.get()
            || self
                .window
                .styleMask()
                .contains(NSWindowStyleMask::FullScreen)
    }

    fn zoomed(&self) -> bool {
        !self.fullscreen()
            && self
                .window
                .screen()
                .is_some_and(|screen| self.frame().matches(desktop(screen.visibleFrame())))
    }

    fn notified(&self, notice: Notice) {
        match notice {
            Notice::Closed => {
                // Never hold the map borrow while delivering a notification or setting a frame.
                WINDOWS.with_borrow_mut(|windows| windows.remove(&self.label));
            }
            Notice::FullscreenStart => {
                self.gesture_start.set(None);
                self.fullscreen_transition.set(true);
            }
            Notice::FullscreenEnd => {
                self.fullscreen_transition.set(false);
                self.request_recovery();
            }
            Notice::Recover => self.request_recovery(),
            Notice::ScreenChanged => {
                if !self.applying.get() && self.gesture_start.get().is_none() {
                    // A normal drag or Window menu action can also change the NSWindow's
                    // screen. settle compares the display configuration before correcting it.
                    self.schedule();
                }
            }
            Notice::MoveStart | Notice::ResizeStart => {
                if !self.applying.get()
                    && !self.fullscreen()
                    && (matches!(notice, Notice::ResizeStart)
                        || NSEvent::pressedMouseButtons() & 1 != 0)
                {
                    self.begin_gesture(self.frame());
                }
            }
            Notice::FrameChanged => {
                let frame = self.frame();
                let previous = self.last_frame.replace(frame);
                if self.applying.get()
                    || self.fullscreen()
                    || self.window.isMiniaturized()
                    || self.gesture_start.get().is_some()
                    || frame.matches(previous)
                {
                    return;
                }
                // performWindowDragWithEvent hands the drag to WindowServer. Some drags
                // first report a new frame rather than a willMove notification.
                if self.window.inLiveResize() || self.dragging_this_window() {
                    self.begin_gesture(previous);
                } else if NSApplication::sharedApplication(self.mtm).isActive() {
                    // Window menu zoom and native tiling can change the frame without
                    // a drag. Let any accompanying display or wake notification settle.
                    self.native_move.set(true);
                    self.schedule();
                } else {
                    self.request_recovery();
                }
            }
            Notice::ResizeEnd => self.settle(),
        }
    }

    fn dragging_this_window(&self) -> bool {
        NSEvent::pressedMouseButtons() & 1 != 0
            && NSApplication::sharedApplication(self.mtm)
                .currentEvent()
                .is_some_and(|event| {
                    event.r#type() == NSEventType::LeftMouseDragged
                        && event.windowNumber() == self.window.windowNumber()
                })
    }

    fn begin_gesture(&self, start: Rect) {
        if self.gesture_start.get().is_none() {
            self.gesture_start.set(Some(start));
            self.schedule();
        }
    }

    fn request_recovery(&self) {
        if self.store.path.is_some() {
            self.recovery_pending.set(true);
            self.schedule();
        }
    }

    fn schedule(&self) {
        if self.scheduled.replace(true) {
            return;
        }
        let label = self.label.clone();
        // Display-change notifications arrive in bursts. A WindowServer drag can also
        // finish without a mouseup in the webview. Recheck on the main queue after either.
        let when =
            DispatchTime::try_from(Duration::from_millis(120)).expect("short dispatch interval");
        DispatchQueue::main()
            .after(when, move || {
                if let Some(tracked) = lookup(&label) {
                    tracked.scheduled.set(false);
                    tracked.settle();
                }
            })
            .expect("valid dispatch deadline");
    }

    fn apply(&self, rect: Rect, screen: &Display) {
        // setFrame and the minimum-size setter can synchronously post more notifications.
        self.applying.set(true);
        let minimum = NSSize::new(
            MIN_WIDTH.min(screen.work.width),
            MIN_HEIGHT.min(screen.work.height),
        );
        if self.window.minSize() != minimum {
            self.window.setMinSize(minimum);
        }
        if !self.frame().matches(rect) {
            self.window.setFrame_display(native(rect), true);
        }
        self.last_frame.set(self.frame());
        self.applying.set(false);
    }

    fn settle(&self) {
        if self.fullscreen() || self.window.isMiniaturized() {
            return; // fullscreen exit and deminiaturize both request another pass
        }
        if self.window.inLiveResize() || NSEvent::pressedMouseButtons() & 1 != 0 {
            self.schedule();
            return;
        }
        let displays = displays(self.mtm);
        let frame = self.frame();
        if displays.is_empty() || !frame.valid() {
            return; // the next screen-parameters or wake notification retries
        }
        let changed_layout = *self.layout.borrow() != displays;
        if changed_layout {
            self.layout.replace(displays.clone());
        }
        let recover = self.recovery_pending.replace(false) || changed_layout;
        let native_move = self.native_move.replace(false);
        if let Some(start) = self.gesture_start.take()
            && !frame.matches(start)
        {
            // For a drag, the grabbed title can already be on the laptop while most
            // of a large window still overlaps the external display.
            let anchor = if start.width == frame.width && start.height == frame.height {
                let point = NSEvent::mouseLocation();
                Some([
                    (point.x - frame.x) / frame.width,
                    (-point.y - frame.y) / frame.height,
                ])
            } else {
                None
            };
            if let Some(screen) = screen_for(&displays, frame, anchor) {
                self.remember_gesture(screen, frame);
            }
            return;
        }
        if recover && self.store.path.is_some() {
            self.last_recovery.set(Some(Instant::now()));
            self.recover(&displays, frame, false);
        } else if native_move && let Some(screen) = screen_for(&displays, frame, None) {
            // WindowServer can finish moving windows after it has delivered the screen
            // notifications. Gestures still take effect immediately during this interval.
            let settling = self
                .last_recovery
                .get()
                .is_some_and(|t| t.elapsed() < Duration::from_secs(2));
            let accept = self
                .store
                .saved
                .lock()
                .windows
                .get(&self.label)
                .is_some_and(|p| p.accepts_native_frame(screen, frame, &displays, settling));
            if accept {
                self.remember_gesture(screen, frame);
            } else if self.store.path.is_some() {
                self.recover(&displays, frame, false);
            }
        }
    }

    fn remember_gesture(&self, screen: &Display, frame: Rect) {
        let mut saved = self.store.saved.lock();
        let placed = saved
            .windows
            .entry(self.label.clone())
            .or_insert_with(|| Placement::normal(screen, frame));
        let actual = placed.finish_gesture(screen, frame);
        drop(saved);
        self.apply(actual, screen);
    }

    fn recover(&self, displays: &[Display], frame: Rect, fresh: bool) {
        if !frame.valid() {
            return;
        }
        let mut saved = self.store.saved.lock();
        let Some(placement) = saved.initial(&self.label, displays, frame, fresh, || {
            -(CGDisplay::main().pixels_high() as f64)
        }) else {
            return;
        };
        let Some((screen, target)) = placement.recover(displays, frame) else {
            return;
        };
        drop(saved);
        self.apply(target, screen);
    }

    fn toggle(&self, anchor: Option<[f64; 2]>) -> Result<bool, String> {
        if self.fullscreen() || self.window.isMiniaturized() || self.window.inLiveResize() {
            return Ok(self.zoomed());
        }
        let frame = self.frame();
        let displays = displays(self.mtm);
        let screen = screen_for(&displays, frame, anchor).ok_or("no display has a usable frame")?;
        // A double-click often comes immediately after dropping the window on its new
        // screen, before the queued end-of-drag check. The explicit action takes ownership.
        self.gesture_start.set(None);
        self.recovery_pending.set(false);
        self.native_move.set(false);
        let mut saved = self.store.saved.lock();
        let placement = saved
            .windows
            .entry(self.label.clone())
            .or_insert_with(|| Placement::normal(screen, frame));
        let target = placement.toggle(screen, frame);
        drop(saved);
        self.apply(target, screen);
        Ok(self.zoomed())
    }
}

fn track(window: &WebviewWindow, mtm: MainThreadMarker, fresh: bool) -> tauri::Result<()> {
    let raw = window.ns_window()?;
    // Tauri owns this NSWindow. Retain it on the main thread through NSWindowWillClose.
    let ns =
        unsafe { Retained::retain(raw.cast::<NSWindow>()) }.ok_or(tauri::Error::WindowNotFound)?;
    for button in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(button) = ns.standardWindowButton(button) {
            button.setHidden(true);
        }
    }

    let label = window.label();
    let center = NSNotificationCenter::defaultCenter();
    let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
    let mut observers = Vec::new();
    // AppKit and NSWorkspace publish through different notification centers.
    unsafe {
        for (name, notice) in [
            (NSWindowWillMoveNotification, Notice::MoveStart),
            (NSWindowWillStartLiveResizeNotification, Notice::ResizeStart),
            (NSWindowDidEndLiveResizeNotification, Notice::ResizeEnd),
            (NSWindowDidMoveNotification, Notice::FrameChanged),
            (NSWindowDidResizeNotification, Notice::FrameChanged),
            (NSWindowDidChangeScreenNotification, Notice::ScreenChanged),
            (NSWindowDidDeminiaturizeNotification, Notice::Recover),
            (
                NSWindowWillEnterFullScreenNotification,
                Notice::FullscreenStart,
            ),
            (
                NSWindowDidEnterFullScreenNotification,
                Notice::FullscreenEnd,
            ),
            (
                NSWindowWillExitFullScreenNotification,
                Notice::FullscreenStart,
            ),
            (NSWindowDidExitFullScreenNotification, Notice::FullscreenEnd),
            (NSWindowWillCloseNotification, Notice::Closed),
        ] {
            observers.push(observe(&center, name, Some(&ns), label, notice));
        }
        for name in [
            NSApplicationDidChangeScreenParametersNotification,
            NSApplicationDidBecomeActiveNotification,
        ] {
            observers.push(observe(&center, name, None, label, Notice::Recover));
        }
        for name in [
            NSWorkspaceDidWakeNotification,
            NSWorkspaceScreensDidWakeNotification,
            NSWorkspaceSessionDidBecomeActiveNotification,
        ] {
            observers.push(observe(&workspace, name, None, label, Notice::Recover));
        }
    }
    let frame = desktop(ns.frame());
    let layout = displays(mtm);
    let tracked = Rc::new(Tracked {
        label: label.to_owned(),
        window: ns,
        mtm,
        store: window.state::<Arc<Store>>().inner().clone(),
        _observers: observers,
        layout: RefCell::new(layout.clone()),
        last_frame: Cell::new(frame),
        gesture_start: Cell::new(None),
        applying: Cell::new(false),
        fullscreen_transition: Cell::new(false),
        recovery_pending: Cell::new(false),
        last_recovery: Cell::new(None),
        native_move: Cell::new(false),
        scheduled: Cell::new(false),
    });
    WINDOWS.with_borrow_mut(|windows| windows.insert(label.to_owned(), tracked.clone()));
    if tracked.store.path.is_some() {
        tracked.recover(&layout, frame, fresh);
    }
    Ok(())
}

pub(crate) fn attach(window: &WebviewWindow, fresh: bool) -> tauri::Result<()> {
    let owned = window.clone();
    window.run_on_main_thread(move || {
        let mtm = MainThreadMarker::new().expect("Tauri main thread");
        if let Err(error) = track(&owned, mtm, fresh) {
            tracing::warn!(%error, "could not configure Mac window placement");
        }
        if let Err(error) = owned.show() {
            tracing::warn!(%error, "could not show Mac window");
        }
    })
}

pub(crate) async fn zoom(
    window: Window,
    toggle: bool,
    anchor: Option<[f64; 2]>,
) -> Result<bool, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let label = window.label().to_owned();
    window
        .run_on_main_thread(move || {
            let result = lookup(&label)
                .ok_or_else(|| format!("window {label} is unavailable"))
                .and_then(|tracked| {
                    if toggle {
                        tracked.toggle(anchor)
                    } else {
                        Ok(tracked.zoomed())
                    }
                });
            let _ = tx.send(result);
        })
        .map_err(|e| e.to_string())?;
    rx.await.map_err(|e| e.to_string())?
}
