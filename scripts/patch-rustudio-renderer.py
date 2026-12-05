#!/usr/bin/env python3
"""Apply WEBBlox's sharp, responsive Rustudio Web renderer patches."""
from pathlib import Path
import sys

root = Path(sys.argv[1] if len(sys.argv) > 1 else "rustudio-src")

def replace_once(relative, old, new):
    path = root / relative
    source = path.read_text()
    if new in source:
        return
    count = source.count(old)
    if count != 1:
        raise SystemExit(f"{relative}: expected one patch target, found {count}")
    path.write_text(source.replace(old, new, 1))

replace_once(
    "crates/rustudio-core/src/rustudio_settings.rs",
    '''fn choice_default(key: &str) -> Option<&'static str> {
    (key == "quality" && weak_gpu()).then_some("automatic")
}''',
    '''fn choice_default(key: &str) -> Option<&'static str> {
    // Native-resolution output with the full visual feature set on mobile.
    // Manual avoids the mobile automatic-quality cap; users can still change
    // every setting explicitly in Studio Settings.
    if cfg!(target_arch = "wasm32") && mobile_ui() {
        return match key {
            "quality" => Some("manual"),
            "resolution" => Some("100"),
            "detail" => Some("high"),
            "ssao" => Some("on"),
            "shadows" => Some("full"),
            "grass" => Some("full"),
            "bloom" => Some("on"),
            "present" => Some("mailbox"),
            _ => None,
        };
    }
    (key == "quality" && weak_gpu()).then_some("automatic")
}'''
)

replace_once(
    "crates/rustudio-engine/src/gui_walk.rs",
    '''        if d.workspace().is_some_and(|w| d.is_ancestor(w, r)) {
            return;
        }
''',
    '''        // Workspace ViewportFrames are valid under SurfaceGui and
        // BillboardGui. Register them for their independent render targets.
'''
)

replace_once(
    "crates/rustudio-engine/src/gui_walk.rs",
    '''let size = [(rect.width() * self.ctx.pixels_per_point()).ceil().clamp(1.0, 4096.0) as u32,
                    (rect.height() * self.ctx.pixels_per_point()).ceil().clamp(1.0, 4096.0) as u32];''',
    '''// Respect the configured 3D scale for separate ViewportFrame targets.
        let vf_scale = rustudio_core::rustudio_settings::performance_value("resolution")
            .parse::<f32>()
            .unwrap_or(100.0)
            .clamp(25.0, 100.0)
            / 100.0;
        let size = [
            (rect.width() * self.ctx.pixels_per_point() * vf_scale).ceil().clamp(1.0, 4096.0) as u32,
            (rect.height() * self.ctx.pixels_per_point() * vf_scale).ceil().clamp(1.0, 4096.0) as u32,
        ];'''
)

replace_once(
    "crates/rustudio-render/src/scene.rs",
    '''    pub fn set_viewport_frames(&mut self, doc: &Document, roots: &HashSet<Ref>) {
        let Some(old) = self.vf_roots.as_ref() else { return };
        if old == roots {
            return;
        }''',
    '''    pub fn set_viewport_frames(&mut self, doc: &Document, roots: &HashSet<Ref>) -> bool {
        let Some(old) = self.vf_roots.as_ref() else { return false };
        if old == roots {
            return false;
        }'''
)
replace_once(
    "crates/rustudio-render/src/scene.rs",
    '''        if self.doc_id != doc.id {
            // (the next sync rebuilds)
            return;
        }
        let drop: Vec<Ref>''',
    '''        if self.doc_id != doc.id {
            // (the next sync rebuilds)
            return true;
        }
        let drop: Vec<Ref>'''
)
replace_once(
    "crates/rustudio-render/src/scene.rs",
    '''            for r in refs {
                self.add(doc, r);
            }
        }
    }

    /// Whether `r` (a part) is in this scene''',
    '''            for r in refs {
                self.add(doc, r);
            }
        }
        true
    }

    /// Whether `r` (a part) is in this scene'''
)

replace_once(
    "crates/rustudio-player/src/game_view.rs",
    '''        let gui_took = self.draw_view_gui(&ctx, &painter, rect, &resp, true);
        self.render_viewport_frames(&Default::default());''',
    '''        let gui_took = self.draw_view_gui(&ctx, &painter, rect, &resp, true);
        // GUI roots are discovered during draw_view_gui. Sync newly-added
        // ViewportFrames before building their renderer draw lists; otherwise
        // the first request creates a blank target and can remain blank.
        if self.vf_scene.set_viewport_frames(&self.doc, self.gui.viewport_frames()) {
            self.vf_scene.sync(&mut self.doc);
            self.sync_view_draws(&ctx);
        }
        self.render_viewport_frames(&Default::default());'''
)

print("Applied WEBBlox native-resolution defaults and dynamic Workspace ViewportFrame registration, scene synchronization, and scaled VPF targets.")
