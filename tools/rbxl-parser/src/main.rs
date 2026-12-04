use rbx_binary::from_reader;
use rbx_dom_weak::{types::Ref, Instance, WeakDom};
use serde_json::{json, Map, Value};
use std::{env, fs::File, io::BufReader, process};

fn encode_instance(dom: &WeakDom, referent: Ref, count: &mut usize) -> Value {
    let instance = dom.get_by_ref(referent).expect("invalid instance reference");
    *count += 1;

    let mut properties = Map::new();
    for (name, value) in &instance.properties {
        let encoded = serde_json::to_value(value)
            .unwrap_or_else(|_| Value::String(format!("{value:?}")));
        properties.insert(name.to_string(), encoded);
    }

    let children: Vec<Value> = instance.children()
        .iter()
        .map(|child| encode_instance(dom, *child, count))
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
    let roots: Vec<Value> = dom.root().children()
        .iter()
        .map(|child| encode_instance(&dom, *child, &mut count))
        .collect();

    let output = json!({
        "format": "webblox-rbxl-dom-v1",
        "instanceCount": count,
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
