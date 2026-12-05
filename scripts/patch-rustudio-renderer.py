#!/usr/bin/env python3
"""Apply WEBBlox's mobile renderer tuning to the pinned Rustudio Web source."""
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
    // Keep the 3D target at native device resolution by default. The
    // previous 50% default made Studio and every ViewportFrame visibly blurry.
    // Keep this as a default only; explicit user settings still take priority.
    if cfg!(target_arch = "wasm32") && mobile_ui() {
        return match key {
            "quality" => Some("automatic"),
            "resolution" => Some("100"),
            _ => None,
        };
    }
    (key == "quality" && weak_gpu()).then_some("automatic")
}'''
)

replace_once(
    "crates/rustudio-engine/src/gui_walk.rs",
    '''let size = [(rect.width() * self.ctx.pixels_per_point()).ceil().clamp(1.0, 4096.0) as u32,
                    (rect.height() * self.ctx.pixels_per_point()).ceil().clamp(1.0, 4096.0) as u32];''',
    '''// Match the 3D viewport's configured resolution. ViewportFrames are
        // separate GPU targets, so leaving them at full DPR defeated the
        // mobile resolution setting and could dominate frame time.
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
    "crates/rustudio-engine/src/gui_walk.rs",
    '''    fn viewport_frame(&mut self, r: Ref, rect: Rect, me: &Down) {
        let d = self.input.doc;
        if d.workspace().is_some_and(|w| d.is_ancestor(w, r)) {
            return;
        }
        let it = num(d, r, "ImageTransparency", 0.0);''',
    '''    fn viewport_frame(&mut self, r: Ref, rect: Rect, me: &Down) {
        let d = self.input.doc;
        // WEBBlox Studio also renders ViewportFrames inside Workspace
        // SurfaceGuis and BillboardGuis. Their WorldModel descendants are
        // collected by the dedicated viewport scene and composited here.
        let it = num(d, r, "ImageTransparency", 0.0);'''
)

print("Applied WEBBlox mobile render-scale and ViewportFrame rendering patches.")
