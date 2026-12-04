// Pull Roblox's official browser client (binary type "WebClientApp") from
// setup.rbxcdn.com into webblox/engine/, plus a pinned copy of its live
// FFlags. The engine is an Emscripten build: WasmPlayer.js boots WebClient.js +
// WebClient.wasm and prefetches every file listed in WebClient.metadata.json
// from the same base URL.
//
// Run: bun run fetch:webblox [version-xxxxxxxxxxxxxxxx]
// Without an argument the current production version is resolved from
// clientsettings.roblox.com. Files already on disk with the expected size are
// skipped, so an interrupted run resumes. WebClient.wasm (about 100 MB) also
// gets a gzip copy beside it, which the server sends to browsers that accept it.

import { createReadStream, createWriteStream } from "node:fs";
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import { pack } from "./webclient-bundle.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "webblox", "engine");
const VERSION_FILE = join(OUT, "version.json");

const BINARY_TYPE = "WebClientApp";
const CLIENT_VERSION_URL = `https://clientsettings.roblox.com/v2/client-version/${BINARY_TYPE}`;
const FLAGS_URL = `https://clientsettingscdn.roblox.com/v2/settings/application/${BINARY_TYPE}`;
const CDN = "https://setup.rbxcdn.com/webclient";
// Roblox setup assets are mirrored; the balanced host can return 403 while a
// regional mirror still has the exact same versioned object.
const CDN_MIRRORS = [
  "https://setup.rbxcdn.com",
  "https://setup-ak.rbxcdn.com",
  "https://setup-aws.rbxcdn.com",
  "https://setup-cfly.rbxcdn.com",
  "https://roblox-setup.cachefly.net",
];
// Loaded by WasmPlayer.js by name; everything else comes from the metadata list.
const CORE = ["WasmPlayer.js", "WebClient.js", "WebClient.wasm"];
const CONCURRENCY = 16;
const RETRIES = 3;
const VERSION_RE = /^version-[0-9a-f]{16}$/;
const GZIP = ["WebClient.wasm"];

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

async function sizeOnDisk(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return -1;
  }
}

// Downloads url to path, writing through a .part file so a crash never leaves a
// truncated file that a later run would mistake for complete. Anything already
// on disk was therefore fully written for the version recorded in version.json.
async function download(url, path, expectedSize) {
  const existing = await sizeOnDisk(path);
  if (existing >= 0 && (expectedSize === undefined || existing === expectedSize)) return false;
  const parsed = new URL(url);
  const suffix = parsed.pathname;
  const hosts = parsed.hostname === "setup.rbxcdn.com"
    ? CDN_MIRRORS
    : [parsed.origin];
  let lastError;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    for (const host of hosts) {
      const candidate = `${host}${suffix}${parsed.search}`;
      try {
        const res = await fetch(candidate);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = Buffer.from(await res.arrayBuffer());
        const declared = res.headers.get("content-encoding") ? NaN : Number(res.headers.get("content-length"));
        const want = expectedSize ?? (Number.isFinite(declared) ? declared : undefined);
        if (want !== undefined && body.length !== want) throw new Error(`size ${body.length}, expected ${want}`);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(`${path}.part`, body);
        await rename(`${path}.part`, path);
        if (host !== hosts[0]) console.log(`[webblox] mirror fallback succeeded: ${host}`);
        return true;
      } catch (err) {
        lastError = new Error(`${host}: ${err.message}`);
      }
    }
  }
  throw new Error(`${url}: all CDN mirrors failed; last error: ${lastError?.message ?? "unknown"}`);
}

async function findEngineRoot(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  if (entries.some(entry => entry.isFile() && entry.name === "WebClient.js")) return dir;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = await findEngineRoot(join(dir, entry.name));
    if (found) return found;
  }
  return null;
}

async function restoreArchivedBuild(upload) {
  console.log("[webblox] CDN metadata unavailable; checking the community WebClient build archive.");
  const release = await getJson(`https://api.github.com/repos/setup-rbxcdn/webclient-archive/releases/tags/webclient-${upload}`);
  if (!String(release.body ?? "").includes("Archive status: **complete**")) throw new Error("The archived WebClient build is not marked complete.");
  const asset = release.assets?.find(item => item.name.endsWith(".zip"));
  if (!asset?.browser_download_url) throw new Error("No complete archived WebClient ZIP exists for " + upload);
  const temp = join(ROOT, ".webclient-archive-import");
  const zip = join(ROOT, ".webclient-archive-import.zip");
  await rm(temp, { recursive: true, force: true });
  await rm(zip, { force: true });
  await mkdir(temp, { recursive: true });
  try {
    await download(asset.browser_download_url, zip, asset.size);
    await runCommand("unzip", ["-q", zip, "-d", temp]);
    const engineRoot = await findEngineRoot(temp);
    if (!engineRoot) throw new Error("Archived ZIP did not contain WebClient.js");
    await cp(engineRoot, OUT, { recursive: true, force: true });
    for (const required of CORE) {
      if ((await sizeOnDisk(join(OUT, required))) <= 0) {
        throw new Error("Archived build is missing required file " + required);
      }
    }
    const indexPath = join(OUT, "WebClient.fsindex.txt");
    if ((await sizeOnDisk(indexPath)) < 0 && (await sizeOnDisk(join(OUT, "WebClient.metadata.json"))) < 0) {
      throw new Error("Archived build contains neither WebClient.fsindex.txt nor WebClient.metadata.json.");
    }
    console.log("[webblox] restored complete archived engine files (including the archived filesystem index).");
  } finally {
    await rm(temp, { recursive: true, force: true });
    await rm(zip, { force: true });
  }
}

function runCommand(command, args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolvePromise() : reject(new Error(`${command} exited ${code}`)));
  });
}

async function pool(items, worker) {
  let next = 0;
  let done = 0;
  const failures = [];
  const run = async () => {
    while (next < items.length) {
      const item = items[next++];
      try {
        await worker(item);
      } catch (err) {
        failures.push(err.message);
      }
      if (++done % 250 === 0 || done === items.length) console.log(`[webblox] ${done}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, run));
  return failures;
}

async function main() {
  const args = process.argv.slice(2);
  const fresh = args.includes("--fresh");
  const pinned = args.find(arg => arg !== "--fresh");
  if (pinned !== undefined && !VERSION_RE.test(pinned)) {
    console.error(`[webblox] "${pinned}" is not a version-<16 hex> upload id`);
    process.exit(1);
  }
  const live = pinned ? null : await getJson(CLIENT_VERSION_URL);
  const upload = pinned ?? live.clientVersionUpload;
  if (!VERSION_RE.test(upload ?? "")) throw new Error(`unexpected client-version response: ${JSON.stringify(live)}`);
  const base = `${CDN}/${upload}-RobloxWebClient`;
  console.log(`[webblox] engine ${upload}${live ? ` (${live.version})` : " (pinned)"}`);
  console.log(`[webblox] from ${base}`);

  // A different version shares almost nothing byte-for-byte; start clean rather
  // than leave stale assets next to the new engine. The marker is written before
  // any download so an interrupted run can only ever resume the same version.
  let previous = null;
  try {
    previous = JSON.parse(await readFile(VERSION_FILE, "utf8")).clientVersionUpload;
  } catch {}
  if (fresh || previous !== upload) {
    console.log(fresh
      ? "[webblox] fresh import requested; removing every previously downloaded engine file."
      : previous ? `[webblox] replacing ${previous}` : "[webblox] preparing a clean engine directory.");
    await rm(OUT, { recursive: true, force: true });
  }
  await mkdir(OUT, { recursive: true });
  const record = { clientVersionUpload: upload, version: live?.version ?? null, source: base, complete: false };
  await writeFile(VERSION_FILE, `${JSON.stringify(record, null, 2)}\n`);

  for (const name of CORE) {
    const fetched = await download(`${base}/${name}`, join(OUT, name));
    console.log(`[webblox] ${fetched ? "fetched" : "kept"} ${name}`);
  }

  let metadataAvailable = true;
  try {
    const fetched = await download(`${base}/WebClient.metadata.json`, join(OUT, "WebClient.metadata.json"));
    console.log(`[webblox] ${fetched ? "fetched" : "kept"} WebClient.metadata.json`);
  } catch (error) {
    // Roblox may return 403, 404, or a CDN-level failure when the metadata
    // object is unavailable. The archive is keyed to this exact upload hash,
    // so use it for any metadata fetch failure rather than aborting here.
    metadataAvailable = false;
    console.warn(`[webblox] metadata fetch failed (${error.message}); restoring exact build ${upload} from the versioned archive.`);
    await restoreArchivedBuild(upload);
  }

  for (const name of GZIP) {
    const path = join(OUT, name);
    if ((await sizeOnDisk(`${path}.gz`)) >= 0) continue;
    await pipeline(createReadStream(path), createGzip({ level: 9 }), createWriteStream(`${path}.gz.part`));
    await rename(`${path}.gz.part`, `${path}.gz`);
    console.log(`[webblox] gzipped ${name} (${((await sizeOnDisk(`${path}.gz`)) / 1e6).toFixed(1)} MB)`);
  }

  if (metadataAvailable) {
    const metadata = JSON.parse(await readFile(join(OUT, "WebClient.metadata.json"), "utf8"));
    if (!Array.isArray(metadata)) throw new Error("WebClient.metadata.json is not a file list");
    const files = metadata.filter(entry => {
      const ok = typeof entry?.path === "string" && entry.path.startsWith("/") && !entry.path.split("/").includes("..");
      if (!ok) console.warn(`[webblox] skipping bad metadata entry ${JSON.stringify(entry)}`);
      return ok;
    });
    const total = files.reduce((sum, entry) => sum + entry.size, 0);
    console.log(`[webblox] ${files.length} content files, ${(total / 1e6).toFixed(1)} MB`);
    const failures = await pool(files, entry =>
      download(`${base}${encodeURI(entry.path)}`, join(OUT, entry.path), entry.size));
    if (failures.length) {
      for (const message of failures) console.error(`[webblox] failed ${message}`);
      process.exit(1);
    }
  }

  // Same shape the player page reads: flags pinned to the engine they came from,
  // so a later Roblox flag push cannot break this build.
  const flags = await getJson(FLAGS_URL);
  const pinnedAt = new Date().toISOString();
  await writeFile(join(OUT, "PinnedFlags.json"),
    JSON.stringify({ engine: upload, pinnedAt, applicationSettings: flags.applicationSettings }));
  console.log(`[webblox] pinned ${Object.keys(flags.applicationSettings).length} flags`);

  // Inspect the actual downloaded JS/WASM before bundling it for GitHub.
  await runCommand(process.execPath, [join(ROOT, "scripts", "inspect-webclient.mjs")]);

  await writeFile(VERSION_FILE, `${JSON.stringify({ ...record, complete: true, fetchedAt: pinnedAt }, null, 2)}\n`);
  console.log(`[webblox] download complete: ${OUT}`);
  await pack();
}

main().catch(err => {
  console.error(`[webblox] ${err.message}`);
  process.exit(1);
});
