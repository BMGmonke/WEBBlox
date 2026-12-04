// Pack the downloaded WebClient into exactly three GitHub-safe files, then
// restore those files into webblox/engine when a fresh checkout starts.
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile, open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = join(ROOT, "webblox", "engine");
const PARTS = join(ROOT, "webblox", "engine-parts");
const MANIFEST = join(PARTS, "manifest.json");
const ARCHIVE = join(ROOT, ".webclient-engine.tar.gz");
const MAX_PART = 95 * 1024 * 1024;

function run(command, args, cwd = ROOT) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)));
  });
}

export async function pack() {
  const version = JSON.parse(await readFile(join(ENGINE, "version.json"), "utf8"));
  if (!version.complete) throw new Error("Refusing to package an incomplete WebClient download.");
  await rm(PARTS, { recursive: true, force: true });
  await mkdir(PARTS, { recursive: true });
  // gzip-compress the complete engine tree. The separately generated .wasm.gz
  // is omitted because it is reproducible from WebClient.wasm after extraction.
  await run("tar", ["-czf", ARCHIVE, "--exclude=./WebClient.wasm.gz", "-C", ENGINE, "."]);
  const total = (await stat(ARCHIVE)).size;
  const chunkSize = Math.ceil(total / 3);
  if (chunkSize > MAX_PART) {
    await rm(ARCHIVE, { force: true });
    throw new Error(`WebClient archive is ${(total/1048576).toFixed(1)} MiB; three parts would exceed the 95 MiB safety limit. Nothing was split.`);
  }

  const hash = createHash("sha256");
  const handles = [];
  const sizes = [0, 0, 0];
  for (let i = 0; i < 3; i++) handles.push(await open(join(PARTS, `part-00${i+1}.bin`), "w"));
  let part = 0;
  let position = 0;
  try {
    for await (const chunk of createReadStream(ARCHIVE)) {
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        while (part < 2 && position >= chunkSize) { part++; position = 0; }
        const count = Math.min(chunk.length - offset, chunkSize - position);
        await handles[part].write(chunk, offset, count, position);
        offset += count;
        position += count;
        sizes[part] += count;
      }
    }
  } finally {
    await Promise.all(handles.map(h => h.close()));
  }
  await rm(ARCHIVE, { force: true });
  const manifest = {
    format: "webblox-webclient-tar-gzip-v1",
    parts: ["part-001.bin", "part-002.bin", "part-003.bin"],
    sizes,
    archiveSize: total,
    archiveSha256: hash.digest("hex"),
    maxPartBytes: MAX_PART,
    createdAt: new Date().toISOString()
  };
  await writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`[webblox] packaged ${(total/1048576).toFixed(1)} MiB into exactly 3 parts: ${sizes.map(n => (n/1048576).toFixed(1)+" MiB").join(", ")}`);
  console.log(`[webblox] GitHub bundle: ${PARTS}`);
}

export async function restoreParts() {
  try {
    const current = JSON.parse(await readFile(join(ENGINE, "version.json"), "utf8"));
    if (current.complete) return false;
  } catch {}
  let manifest;
  try { manifest = JSON.parse(await readFile(MANIFEST, "utf8")); }
  catch { return false; }
  if (manifest.format !== "webblox-webclient-tar-gzip-v1" || manifest.parts?.length !== 3)
    throw new Error("Invalid WEBBlox engine-parts manifest.");
  await mkdir(ENGINE, { recursive: true });
  const hash = createHash("sha256");
  const out = createWriteStream(ARCHIVE);
  let total = 0;
  try {
    for (let i = 0; i < 3; i++) {
      const path = join(PARTS, manifest.parts[i]);
      const actual = (await stat(path)).size;
      if (actual !== manifest.sizes[i]) throw new Error(`Engine part ${i+1} size mismatch.`);
      for await (const chunk of createReadStream(path)) {
        hash.update(chunk); total += chunk.length;
        if (!out.write(chunk)) await new Promise(resolvePromise => out.once("drain", resolvePromise));
      }
    }
    await new Promise((resolvePromise, reject) => out.end(err => err ? reject(err) : resolvePromise()));
    if (total !== manifest.archiveSize || hash.digest("hex") !== manifest.archiveSha256)
      throw new Error("WEBBlox engine bundle checksum mismatch.");
    await run("tar", ["-xzf", ARCHIVE, "-C", ENGINE]);
    const wasm = join(ENGINE, "WebClient.wasm");
    try {
      await stat(wasm);
      await run("sh", ["-c", 'gzip -c -9 "$1" > "$1.gz"', "webblox", wasm]);
    } catch {}
    await rm(ARCHIVE, { force: true });
    console.log("[webblox] restored WebClient from its 3 GitHub parts.");
    return true;
  } catch (error) {
    out.destroy();
    await rm(ARCHIVE, { force: true });
    await rm(ENGINE, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "pack") throw new Error("Usage: node scripts/webclient-bundle.mjs pack");
  pack().catch(error => { console.error("[webblox]", error.message); process.exit(1); });
}
