use rbx_binary::from_reader;
use rbx_dom_weak::{types::Ref, Instance, WeakDom};
use serde_json::{json, Map, Value};
use std::{env, fs::File, io::BufReader, process};

fn property(instance: &Instance, name: &str) -> Value {
    instance.properties.get(name)
        .and_then(|value| serde_json::to_value(value).ok())
        .unwrap_or(Value::Null)
}

fn encode_instance(dom: &WeakDom, referent: Ref, count: &mut usize,
                   physics: &mut Vec<Value>, scripts: &mut Vec<Value>,
                   meshes: &mut Vec<Value>, terrain: &mut Vec<Value>,
                   path: &str) -> Value {
    let instance = dom.get_by_ref(referent).expect("invalid instance reference");
    *count += 1;
    let class = instance.class.to_string();
    let name = instance.name.to_string();
    let full_path = if path.is_empty() { name.clone() } else { format!("{path}/{name}") };

    let mut properties = Map::new();
    for (key, value) in &instance.properties {
        let encoded = serde_json::to_value(value)
            .unwrap_or_else(|_| Value::String(format!("{value:?}")));
        properties.insert(key.to_string(), encoded);
    }

    let is_base_part = matches!(class.as_str(),
        "Part" | "MeshPart" | "WedgePart" | "CornerWedgePart" | "TrussPart" |
        "UnionOperation" | "Seat" | "VehicleSeat" | "SpawnLocation" |
        "PartOperation" | "NegateOperation");
    if is_base_part {
        physics.push(json!({
            "path": full_path, "className": class, "name": name,
            "anchored": property(instance, "Anchored"),
            "canCollide": property(instance, "CanCollide"),
            "canTouch": property(instance, "CanTouch"),
            "canQuery": property(instance, "CanQuery"),
            "massless": property(instance, "Massless"),
            "material": property(instance, "Material"),
            "customPhysicalProperties": property(instance, "CustomPhysicalProperties"),
            "assemblyLinearVelocity": property(instance, "AssemblyLinearVelocity"),
            "assemblyAngularVelocity": property(instance, "AssemblyAngularVelocity"),
            "size": property(instance, "Size"),
            "cframe": property(instance, "CFrame"),
            "position": property(instance, "Position")
        }));
    }

    if matches!(class.as_str(), "Script" | "LocalScript" | "ModuleScript") {
        scripts.push(json!({
            "path": full_path, "className": class, "name": name,
            "disabled": property(instance, "Disabled"),
            "runContext": property(instance, "RunContext"),
            "source": property(instance, "Source")
        }));
    }

    if matches!(class.as_str(), "MeshPart" | "SpecialMesh" | "BlockMesh" | "CylinderMesh" | "FileMesh" |
                "UnionOperation" | "PartOperation" | "NegateOperation") {
        meshes.push(json!({
            "path": full_path, "className": class, "name": name,
            "meshId": property(instance, "MeshId"),
            "textureId": property(instance, "TextureID"),
            "textureIdAlt": property(instance, "TextureId"),
            "meshType": property(instance, "MeshType"),
            "meshSize": property(instance, "MeshSize"),
            "scale": property(instance, "Scale"),
            "offset": property(instance, "Offset"),
            "vertexColor": property(instance, "VertexColor"),
            "collisionFidelity": property(instance, "CollisionFidelity"),
            "renderFidelity": property(instance, "RenderFidelity")
        }));
    }

    if class == "Terrain" {
        terrain.push(json!({
            "path": full_path, "name": name,
            "smoothGrid": property(instance, "SmoothGrid"),
            "voxelGridAssetContentMap": property(instance, "VoxelGridAssetContentMap"),
            "materialColors": property(instance, "MaterialColors")
        }));
    }

    let children: Vec<Value> = instance.children().iter()
        .map(|child| encode_instance(dom, *child, count, physics, scripts, meshes, terrain, &full_path))
        .collect();

    json!({
        "className": instance.class.to_string(),
        "name": instance.name,
        "properties": properties,
        "children": children
    })
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let path = env::args().nth(1).ok_or("usage: webblox-rbxl-parser PLACE.rbxl")?;
    let file = BufReader::new(File::open(path)?);
    let dom = from_reader(file)?;
    let mut count = 0usize;
    let (mut physics, mut scripts, mut meshes, mut terrain) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    let roots: Vec<Value> = dom.root().children().iter()
        .map(|child| encode_instance(&dom, *child, &mut count, &mut physics,
             &mut scripts, &mut meshes, &mut terrain, ""))
        .collect();

    let output = json!({
        "format": "webblox-rbxl-dom-v2",
        "instanceCount": count,
        "counts": {
            "physicsParts": physics.len(), "scripts": scripts.len(),
            "meshInstances": meshes.len(), "terrainInstances": terrain.len()
        },
        "physics": physics,
        "scripts": scripts,
        "meshes": meshes,
        "terrain": terrain,
        "roots": roots
    });
    println!("{}", serde_json::to_string(&output)?);
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("RBXL parse failed: {error}");
        process::exit(1);
    }
}
