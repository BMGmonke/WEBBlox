# WEBBlox RBXL parser

This small Rust command-line adapter uses the MIT-licensed `rbx-dom` crates from
https://github.com/rojo-rbx/rbx-dom to deserialize real Roblox binary place files.

Build/run from the repository root:

```sh
cargo run --release --manifest-path tools/rbxl-parser/Cargo.toml -- path/to/place.rbxl
```

It emits a JSON tree containing each instance's class, name, serialized properties,
and children. The parser does not execute Luau scripts or emulate Roblox services;
the browser runtime consumes the resulting DataModel for rendering and gameplay.
