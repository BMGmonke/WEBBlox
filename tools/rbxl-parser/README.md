# WEBBlox RBXL extraction pipeline

The Rust adapter reads real binary Roblox place files with `rbx_binary` / `rbx_dom_weak`.

It emits `webblox-rbxl-dom-v2` JSON containing:
- The complete serialized instance tree and properties
- BasePart physics inputs: Anchored, CanCollide, CanTouch, CanQuery, Massless, Material, CustomPhysicalProperties, assembly velocities, Size and transforms
- Script, LocalScript and ModuleScript source plus Disabled and RunContext
- MeshPart / SpecialMesh / UnionOperation IDs, texture references, scale, offsets and fidelity settings
- Terrain SmoothGrid, VoxelGridAssetContentMap and MaterialColors properties when present in the source file

Build/run from the repository root:

```sh
cargo run --release --manifest-path tools/rbxl-parser/Cargo.toml -- path/to/place.rbxl
```

The offline viewer displays the extracted inventory and script source. Its optional Luau button runs source in a separate sandboxed Luau WASM worker. That VM currently has standard Luau libraries only: it does not provide Roblox globals, Instances, services, networking, or a scheduler. Script execution is therefore a language/runtime test, not full Roblox game execution.

Extraction is not simulation: rigid-body collision/solver, mesh decoding/rendering, voxel terrain decoding/rendering, and Roblox API compatibility still need implementation. The viewer currently draws primitive BasePart placeholders. Expanded Terrain's voxel map is a binary AssetContentMap; retaining the property is not the same as decoding its voxel chunks.
