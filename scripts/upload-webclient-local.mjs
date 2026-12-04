// Upload the three packed WebClient chunks to the local WEBBlox HTTP server.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const partsDir = join(root, "webblox", "engine-parts");
const base = (process.argv[2] || `http://127.0.0.1:${process.env.PORT || 8080}`).replace(/\/$/, "");
async function check(response, label) {
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status} ${await response.text()}`);
}
const manifest = JSON.parse(await readFile(join(partsDir, "manifest.json"), "utf8"));
await check(await fetch(`${base}/api/import/upload/manifest`, {
  method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(manifest)
}), "Send manifest");
for (let i = 0; i < manifest.parts.length; i++) {
  const name = manifest.parts[i], path = join(partsDir, name), info = await stat(path);
  if (info.size !== manifest.sizes[i]) throw new Error(`${name} size differs from manifest`);
  console.log(`[webblox] uploading ${name} (${(info.size / 1048576).toFixed(1)} MiB)`);
  await check(await fetch(`${base}/api/import/upload/${name}`, {
    method: "PUT", headers: { "content-length": String(info.size), "content-type": "application/octet-stream" },
    body: createReadStream(path), duplex: "half"
  }), `Upload ${name}`);
}
await check(await fetch(`${base}/api/import/upload/complete`, { method: "POST" }), "Install uploaded WebClient");
console.log("[webblox] all three chunks transferred and installed by localhost.");
