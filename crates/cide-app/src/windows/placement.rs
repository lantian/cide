//! Geometry in desktop points, with Y increasing downwards. Only the AppKit adapter
//! converts coordinates. The file on disk holds offsets from a display's usable top left.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{MIN_HEIGHT, MIN_WIDTH};

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize)]
pub(super) struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    pub fn valid(self) -> bool {
        self.x.is_finite()
            && self.y.is_finite()
            && self.width.is_finite()
            && self.width > 0.0
            && self.height.is_finite()
            && self.height > 0.0
    }

    fn translated(self, dx: f64, dy: f64) -> Self {
        Self {
            x: self.x + dx,
            y: self.y + dy,
            ..self
        }
    }

    fn contains(self, x: f64, y: f64) -> bool {
        self.x <= x && x < self.x + self.width && self.y <= y && y < self.y + self.height
    }

    fn overlap(self, other: Self) -> f64 {
        let w = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let h = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        w.max(0.0) * h.max(0.0)
    }

    fn fully_visible(self, displays: &[Display]) -> bool {
        displays.iter().map(|d| d.work.overlap(self)).sum::<f64>() >= self.width * self.height
    }

    pub fn fitted(self, area: Self) -> Self {
        let width = self.width.max(MIN_WIDTH).min(area.width);
        let height = self.height.max(MIN_HEIGHT).min(area.height);
        Self {
            // Clamp the offset first so a fractional desktop origin cannot invert the range.
            x: area.x + (self.x - area.x).clamp(0.0, area.width - width),
            y: area.y + (self.y - area.y).clamp(0.0, area.height - height),
            width,
            height,
        }
    }

    pub fn matches(self, other: Self) -> bool {
        (self.x - other.x).abs() < 1.0
            && (self.y - other.y).abs() < 1.0
            && (self.width - other.width).abs() < 1.0
            && (self.height - other.height).abs() < 1.0
    }

    fn normal_frame(self, area: Self) -> Self {
        let fitted = self.fitted(area);
        if !fitted.matches(area) {
            return fitted;
        }
        // A normal window restored from a large monitor needs a reachable resize edge.
        // Reserve some room so the next double-click on the laptop can still maximize it.
        Self {
            x: area.x + area.width * 0.05,
            y: area.y + area.height * 0.05,
            width: area.width * 0.9,
            height: area.height * 0.9,
        }
        .fitted(area)
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct Display {
    pub id: String,
    pub frame: Rect,
    pub work: Rect,
    /// Only needed to interpret geometry saved by the old pixel-based plugin.
    pub scale: f64,
}

/// A pointer gesture belongs to the screen containing the click, even when most of a
/// wide window is still on the other screen. Keyboard gestures use the window itself.
pub(super) fn screen_for(
    displays: &[Display],
    frame: Rect,
    anchor: Option<[f64; 2]>,
) -> Option<&Display> {
    if let Some([u, v]) = anchor
        && (0.0..=1.0).contains(&u)
        && (0.0..=1.0).contains(&v)
        && let Some(hit) = displays.iter().find(|d| {
            d.frame
                .contains(frame.x + u * frame.width, frame.y + v * frame.height)
        })
    {
        return Some(hit);
    }
    // NSScreen.screens supplies the primary display first. Keep it on zero overlap or a tie.
    displays.iter().reduce(|best, next| {
        if next.frame.overlap(frame) > best.frame.overlap(frame) {
            next
        } else {
            best
        }
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Placement {
    pub display: String,
    pub normal: Rect,
    pub zoomed: bool,
}

impl Placement {
    pub fn normal(screen: &Display, frame: Rect) -> Self {
        Self {
            display: screen.id.clone(),
            normal: frame.translated(-screen.work.x, -screen.work.y),
            zoomed: false,
        }
    }

    pub fn frame_on(&self, screen: &Display) -> Rect {
        if self.zoomed {
            screen.work
        } else {
            self.normal
                .translated(screen.work.x, screen.work.y)
                .normal_frame(screen.work)
        }
    }

    /// Calculate a temporary frame when the preferred display is absent. Only a user
    /// gesture changes the preferred display, so successive disconnect events are harmless.
    pub fn recover<'a>(
        &self,
        displays: &'a [Display],
        actual: Rect,
    ) -> Option<(&'a Display, Rect)> {
        let screen = displays
            .iter()
            .find(|d| d.id == self.display)
            .or_else(|| screen_for(displays, actual, None))?;
        // A user can deliberately leave a window spanning adjacent screens. Reactivating
        // the app shouldn't pull that window onto one of them. A missing display removes
        // the overlap, so recovery after unplugging still fits the whole window.
        let desired = self.normal.translated(screen.work.x, screen.work.y);
        if !self.zoomed
            && self.display == screen.id
            && desired.matches(actual)
            && screen.work.overlap(actual) < actual.width * actual.height
            && actual.fully_visible(displays)
        {
            return Some((screen, actual));
        }
        Some((screen, self.frame_on(screen)))
    }

    /// AppKit can move a window again after a wake notification. Once the desktop has
    /// settled, system tiling and keyboard window managers can move it between displays.
    pub fn accepts_native_frame(
        &self,
        screen: &Display,
        frame: Rect,
        displays: &[Display],
        settling: bool,
    ) -> bool {
        frame.fully_visible(displays)
            && (self.display == screen.id
                || (!settling && displays.iter().any(|d| d.id == self.display)))
    }

    pub fn finish_gesture(&mut self, screen: &Display, frame: Rect) -> Rect {
        if frame.matches(screen.work) {
            self.display.clone_from(&screen.id);
            self.zoomed = true;
            return frame;
        }
        let moved_to_smaller = self.display != screen.id
            && (frame.width > screen.work.width || frame.height > screen.work.height);
        let actual = if moved_to_smaller {
            frame.normal_frame(screen.work)
        } else {
            frame
        };
        *self = Self::normal(screen, actual);
        actual
    }

    pub fn toggle(&mut self, screen: &Display, frame: Rect) -> Rect {
        if !frame.matches(screen.work) {
            *self = Self::normal(screen, frame);
            self.zoomed = true;
            return screen.work;
        }
        self.display.clone_from(&screen.id);
        self.zoomed = false;
        let restored = self.frame_on(screen);
        *self = Self::normal(screen, restored);
        restored
    }
}

#[derive(Deserialize)]
pub(super) struct LegacyPlacement {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

impl LegacyPlacement {
    /// Tao saved the global top-left and size multiplied by the window's backing scale.
    /// There is no source display ID or scale in the file. Import only a unique match.
    pub fn import(&self, displays: &[Display], primary_top: f64) -> Option<Placement> {
        let mut candidates = displays.iter().filter_map(|screen| {
            let frame = Rect {
                x: f64::from(self.x) / screen.scale,
                y: primary_top + f64::from(self.y) / screen.scale,
                width: f64::from(self.width) / screen.scale,
                height: f64::from(self.height) / screen.scale,
            };
            if !frame.valid() || !screen.frame.contains(frame.x, frame.y) {
                return None;
            }
            let mut placement = Placement::normal(screen, frame.fitted(screen.work));
            placement.zoomed = self.maximized;
            Some(placement)
        });
        let only = candidates.next()?;
        candidates.next().is_none().then_some(only)
    }
}

/// Only normal placements selected by the user go on disk. Working frames produced
/// during a display outage never replace these records.
#[derive(Default)]
pub(super) struct SavedPlacements {
    pub windows: BTreeMap<String, Placement>,
    legacy: BTreeMap<String, LegacyPlacement>,
}

impl SavedPlacements {
    pub fn load(path: &Path, legacy_path: Option<&Path>, labels: &BTreeSet<String>) -> Self {
        let mut saved = Self::default();
        match std::fs::read(path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(windows) => saved.windows = windows,
                Err(error) => tracing::warn!(%error, "invalid saved Mac window placements"),
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let by_role: BTreeMap<String, LegacyPlacement> = legacy_path
                    .and_then(|p| std::fs::read(p).ok())
                    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                    .unwrap_or_default();
                // A shared entry cannot identify which of several project windows it came from.
                for (role, record) in by_role {
                    let mut matches = labels
                        .iter()
                        .filter(|label| cide_ipc::state_key_of(label) == role);
                    if let Some(label) = matches.next()
                        && matches.next().is_none()
                    {
                        saved.legacy.insert(label.clone(), record);
                    } else if labels.is_empty() && role == "shell" {
                        // The first shell's UUID is minted after setup.
                        saved.legacy.insert(role, record);
                    }
                }
            }
            Err(error) => tracing::warn!(%error, "could not read Mac window placements"),
        }
        saved
            .windows
            .retain(|label, p| labels.contains(label) && !p.display.is_empty() && p.normal.valid());
        saved
    }

    pub fn initial(
        &mut self,
        label: &str,
        displays: &[Display],
        frame: Rect,
        fresh: bool,
        legacy_primary_top: impl FnOnce() -> f64,
    ) -> Option<&Placement> {
        if !self.windows.contains_key(label) {
            let screen = screen_for(displays, frame, None)?;
            let placement = if fresh {
                None
            } else {
                self.legacy
                    .remove(label)
                    .or_else(|| self.legacy.remove(cide_ipc::state_key_of(label)))
                    .and_then(|p| p.import(displays, legacy_primary_top()))
            };
            self.windows.insert(
                label.to_owned(),
                placement.unwrap_or_else(|| Placement::normal(screen, frame)),
            );
        }
        self.windows.get(label)
    }

    pub fn save(&self, path: &Path, labels: &BTreeSet<String>) -> cide_core::Result<()> {
        let open: BTreeMap<_, _> = self
            .windows
            .iter()
            .filter(|(label, _)| labels.contains(*label))
            .collect();
        let bytes = serde_json::to_vec(&open)?;
        cide_core::persist::write_atomic(path, &bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn screens() -> [Display; 2] {
        [
            Display {
                id: "laptop".into(),
                frame: rect(0., -900., 1440., 900.),
                work: rect(0., -868., 1440., 818.),
                scale: 2.,
            },
            Display {
                id: "desk".into(),
                frame: rect(-3440., -1440., 3440., 1440.),
                work: rect(-3380., -1416., 3380., 1416.),
                scale: 1.,
            },
        ]
    }

    #[test]
    fn zoom_on_the_clicked_display_then_restore_there() {
        let screens = screens();
        let frame = rect(-950., -810., 1300., 720.);
        let mut placement = Placement::normal(&screens[1], frame);
        assert_eq!(screen_for(&screens, frame, None).unwrap().id, "desk");
        let clicked = screen_for(&screens, frame, Some([0.9, 0.02])).unwrap();
        assert_eq!(clicked.id, "laptop");
        let filled = placement.toggle(clicked, frame);
        assert_eq!(filled, screens[0].work);
        assert_eq!(
            placement.toggle(clicked, filled),
            rect(0., -810., 1300., 720.)
        );
        assert!(!placement.zoomed);
        // A left-hand Dock moves the usable origin away from the screen's origin.
        assert_eq!(placement.toggle(&screens[1], frame), screens[1].work);
    }

    #[test]
    fn disconnect_and_wake_preserve_the_original_frame_until_a_user_gesture() {
        let screens = screens();
        let big = rect(-3000., -1320., 2600., 1200.);
        let mut placement = Placement::normal(&screens[1], big);
        let recover = |p: &Placement, screens: &[Display], actual| {
            p.recover(screens, actual).map(|(_, frame)| frame)
        };
        assert_eq!(recover(&placement, &[], big), None);
        let fallback = recover(&placement, &screens[..1], big).unwrap();
        assert!(fallback.width < screens[0].work.width && fallback.height < screens[0].work.height);
        assert_eq!(fallback.fitted(screens[0].work), fallback);
        assert_eq!(recover(&placement, &screens[..1], fallback), Some(fallback));
        assert_eq!(recover(&placement, &screens, fallback), Some(big));
        let filled = placement.toggle(&screens[1], big);
        assert_eq!(
            recover(&placement, &screens[..1], filled),
            Some(screens[0].work)
        );
        assert_eq!(recover(&placement, &screens, fallback), Some(filled));

        let resized = rect(12., -840., 1000., 610.);
        assert_eq!(placement.finish_gesture(&screens[0], resized), resized);
        assert_eq!(recover(&placement, &screens, resized), Some(resized));
        // Explicitly maximizing on the fallback display cancels the return, too.
        let mut big_placement = Placement::normal(&screens[1], big);
        let filled = big_placement.toggle(&screens[0], fallback);
        assert_eq!(filled, screens[0].work);
        assert_eq!(recover(&big_placement, &screens, filled), Some(filled));
        assert_eq!(big_placement.toggle(&screens[0], filled), fallback);
    }

    #[test]
    fn rearranging_a_display_preserves_offsets_in_points() {
        let mut screens = screens();
        let normal = rect(-3000., -1320., 1200., 750.);
        let placement = Placement::normal(&screens[1], normal);
        // Move the monitor directly above the MacBook and change its scaling.
        let (dx, dy) = (3440., -900.);
        screens[1].frame = screens[1].frame.translated(dx, dy);
        screens[1].work = screens[1].work.translated(dx, dy);
        screens[1].scale = 2.;
        let (_, moved) = placement.recover(&screens, screens[0].work).unwrap();
        assert_eq!(moved, normal.translated(dx, dy));
        assert_eq!(
            screen_for(&screens, moved, Some([0.5, 0.02])).unwrap().id,
            "desk"
        );
    }

    #[test]
    fn late_system_moves_cannot_claim_a_fallback_or_strand_a_resize_edge() {
        let screens = screens();
        let laptop = &screens[0];
        let desk = &screens[1];
        let normal = rect(-3000., -1320., 2600., 1200.);
        let placement = Placement::normal(desk, normal);
        let oversized = rect(0., -868., normal.width, normal.height);
        assert!(!placement.accepts_native_frame(laptop, oversized, &screens[..1], true));
        let fallback = placement.recover(&screens[..1], oversized).unwrap().1;
        assert!(fallback.fully_visible(&screens[..1]));
        // The OS can send the fallback frame again after both screens report awake.
        assert!(!placement.accepts_native_frame(laptop, fallback, &screens[..1], false));
        assert!(!placement.accepts_native_frame(laptop, fallback, &screens, true));
        assert_eq!(placement.recover(&screens, fallback).unwrap().1, normal);
        assert!(!placement.accepts_native_frame(
            desk,
            normal.translated(0., -750.),
            &screens,
            false
        ));
        assert!(placement.accepts_native_frame(desk, desk.work, &screens, false));
        assert!(placement.accepts_native_frame(laptop, fallback, &screens, false));
    }

    #[test]
    fn a_drag_can_span_screens_and_a_later_zoom_uses_the_receiving_screen() {
        let screens = screens();
        let start = rect(-2900., -1230., 1200., 650.);
        let spanning = rect(-800., -790., 1200., 650.);
        let mut placement = Placement::normal(&screens[1], start);
        assert_eq!(placement.finish_gesture(&screens[0], spanning), spanning);
        // A regular app activation preserves the intentional span. Disconnecting the desk fits it.
        assert_eq!(placement.recover(&screens, spanning).unwrap().1, spanning);
        assert_eq!(
            placement.recover(&screens[..1], spanning).unwrap().1,
            rect(0., -790., 1200., 650.)
        );
        let oversized = rect(-1100., -780., 2600., 1280.);
        placement = Placement::normal(&screens[1], oversized);
        let landed = placement.finish_gesture(&screens[0], oversized);
        assert!(landed.width < screens[0].work.width);
        let filled = placement.toggle(&screens[0], landed);
        assert_eq!(filled, screens[0].work);
        assert_eq!(placement.toggle(&screens[0], filled), landed);
    }

    #[test]
    fn legacy_pixels_are_imported_only_for_an_unambiguous_display() {
        let mut screens = screens();
        let legacy = LegacyPlacement {
            x: 120,
            y: 120,
            width: 2000,
            height: 1200,
            maximized: false,
        };
        let placement = legacy.import(&screens, -900.).unwrap();
        assert_eq!(
            placement.frame_on(&screens[0]),
            rect(60., -840., 1000., 600.)
        );
        // On this arrangement the same saved numbers describe a point on both screens,
        // depending on which scale generated them.
        screens[1].frame.x = 1440.;
        let ambiguous = LegacyPlacement { x: 1800, ..legacy };
        assert!(ambiguous.import(&screens, -900.).is_none());
        let offscreen = LegacyPlacement {
            x: -20000,
            ..ambiguous
        };
        assert!(offscreen.import(&screens, -900.).is_none());
    }

    #[test]
    fn relaunch_restores_independent_windows_and_prunes_closed_labels() {
        let screens = screens();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("window-placements.json");
        let legacy = dir.path().join(".window-state.json");
        std::fs::write(
            &legacy,
            r#"{"shell":{"x":120,"y":120,"width":2000,"height":1200,"maximized":false}}"#,
        )
        .unwrap();
        let labels = BTreeSet::from(["shell:a".into(), "shell:b".into(), "tab:c".into()]);
        let mut saved = SavedPlacements::load(&path, Some(&legacy), &labels);
        let left = rect(-3000., -1200., 1400., 900.);
        let right = rect(15., -800., 930., 600.);
        // Two shells share the old plugin entry. Neither inherits a guessed position.
        assert_eq!(
            saved
                .initial("shell:a", &screens, left, false, || -900.)
                .unwrap()
                .frame_on(&screens[1]),
            left
        );
        saved
            .initial("shell:b", &screens, right, false, || -900.)
            .unwrap();
        saved
            .initial("tab:c", &screens, right, true, || -900.)
            .unwrap();
        let open = BTreeSet::from(["shell:a".into(), "shell:b".into()]);
        saved.save(&path, &open).unwrap();
        let mut reopened = SavedPlacements::load(&path, Some(&legacy), &labels);
        assert!(!reopened.windows.contains_key("tab:c"));
        assert_eq!(
            reopened
                .initial("shell:b", &screens, left, false, || -900.)
                .unwrap()
                .frame_on(&screens[0]),
            right
        );
        assert_eq!(
            reopened
                .initial("shell:a", &screens, right, false, || -900.)
                .unwrap()
                .frame_on(&screens[1]),
            left
        );
    }

    #[test]
    fn a_fresh_window_cannot_consume_an_existing_shells_legacy_placement() {
        let screens = screens();
        let dir = tempfile::tempdir().unwrap();
        let legacy = dir.path().join(".window-state.json");
        std::fs::write(
            &legacy,
            r#"{"shell":{"x":120,"y":120,"width":2000,"height":1200,"maximized":true}}"#,
        )
        .unwrap();
        let mut saved = SavedPlacements::load(
            &dir.path().join("new.json"),
            Some(&legacy),
            &BTreeSet::from(["shell:existing".into()]),
        );
        let frame = rect(-2800., -750., 950., 650.);
        assert!(
            !saved
                .initial("shell:new", &screens, frame, false, || -900.)
                .unwrap()
                .zoomed
        );
        assert!(
            saved
                .initial("shell:existing", &[], frame, false, || -900.)
                .is_none()
        );
        let restored = saved
            .initial("shell:existing", &screens, frame, false, || -900.)
            .unwrap();
        assert_eq!(restored.display, "laptop");
        assert!(restored.zoomed);
        assert_eq!(restored.frame_on(&screens[0]), screens[0].work);
    }
}
