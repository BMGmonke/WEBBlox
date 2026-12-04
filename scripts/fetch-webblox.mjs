// Pull Roblox's official browser client (binary type "WebClientApp") from
// setup.rbxcdn.com into vendor/webblox/engine/, plus a pinned copy of its live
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
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "vendor", "webblox", "engine");
const VERSION_FILE = join(OUT, "version.json");

const BINARY_TYPE = "WebClientApp";
const CLIENT_VERSION_URL = `https://clientsettings.roblox.com/v2/client-version/${BINARY_TYPE}`;
const FLAGS_URL = `https://clientsettingscdn.roblox.com/v2/settings/application/${BINARY_TYPE}`;
const CDN = "https://setup.rbxcdn.com/webclient";
// Loaded by WasmPlayer.js by name; everything else comes from the metadata list.
const CORE = ["WasmPlayer.js", "WebClient.js", "WebClient.wasm", "WebClient.metadata.json", "audio-processor-fast.js"];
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
  let lastError;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      const declared = res.headers.get("content-encoding") ? NaN : Number(res.headers.get("content-length"));
      const want = expectedSize ?? (Number.isFinite(declared) ? declared : undefined);
      if (want !== undefined && body.length !== want) throw new Error(`size ${body.length}, expected ${want}`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(`${path}.part`, body);
      await rename(`${path}.part`, path);
      return true;
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`${url}: ${lastError.message}`);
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

function parseFsindex(data) {
  const header = "rbxfsindex 1\\n";
  if (!data.startsWith(header)) throw new Error("unsupported WebClient.fsindex.txt format");
  const entries = [];
  let previous = Buffer.alloc(0);
  let pos = Buffer.byteLength(header);
  const bytes = Buffer.from(data, "utf8");
  while (pos < bytes.length) {
    const t1 = bytes.indexOf(9, pos);
    const t2 = t1 >= 0 ? bytes.indexOf(9, t1 + 1) : -1;
    const nl = t2 >= 0 ? bytes.indexOf(10, t2 + 1) : -1;
    if (t1 < 0 || t2 < 0 || nl < 0) throw new Error("truncated WebClient.fsindex.txt");
    const prefixText = bytes.subarray(pos, t1).toString("ascii");
    const suffix = bytes.subarray(t1 + 1, t2);
    const sizeText = bytes.subarray(t2 + 1, nl).toString("ascii");
    if (!/^\\d+$/.test(prefixText) || !/^\\d+$/.test(sizeText)) throw new Error("malformed WebClient.fsindex.txt");
    const prefixLength = Number(prefixText);
    if (prefixLength > previous.length) throw new Error("invalid fsindex path prefix");
    const full = Buffer.concat([previous.subarray(0, prefixLength), suffix]);
    entries.push({ path: full.toString("utf8"), size: Number(sizeText) });
    previous = full;
    pos = nl + 1;
  }
  return entries;
}

async function findNamedFile(dir, name) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      const found = await findNamedFile(path, name);
      if (found) return found;
    }
  }
  return null;
}

// Older WebClient builds disappear from setup.rbxcdn.com. The community
// archive stores exact builds as GitHub release ZIP assets.
async function fetchArchivedBuild(upload) {
  const tag = `webclient-${upload}`;
  const api = `https://api.github.com/repos/setup-rbxcdn/webclient-archive/releases/tags/${tag}`;
  console.log(`[webblox] CDN unavailable; checking archived release ${tag}`);
  const response = await fetch(api, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "WEBBlox-engine-fetcher"
    }
  });
  if (!response.ok) throw new Error(`archive release ${tag}: GitHub API HTTP ${response.status}`);
  const release = await response.json();
  const asset = (release.assets ?? []).find(item =>
    item.name?.endsWith(".zip") && item.name.includes(upload)
  );
  if (!asset) throw new Error(`archive release ${tag} has no matching engine ZIP`);

  const archivePath = join(OUT, ".webclient-archive.zip");
  const tempDir = join(OUT, ".webclient-archive-extract");
  await download(asset.browser_download_url, archivePath, asset.size);
  await rm(tempDir, { recursive: true, force: true });
  await mkdir(tempDir, { recursive: true });

  let unzip;
  try {
    unzip = Bun.spawn(["unzip", "-oq", archivePath, "-d", tempDir], {
      stdout: "ignore",
      stderr: "pipe"
    });
  } catch {
    throw new Error("archive fallback needs unzip; install it with: apt install unzip");
  }
  const unzipCode = await unzip.exited;
  if (unzipCode !== 0) {
    const error = await new Response(unzip.stderr).text();
    throw new Error(`could not extract archive (unzip exit ${unzipCode}): ${error.trim()}`);
  }

  let metadataPath = await findNamedFile(tempDir, "WebClient.metadata.json");
  let fsindexPath = null;
  if (!metadataPath) fsindexPath = await findNamedFile(tempDir, "WebClient.fsindex.txt");
  if (!metadataPath && !fsindexPath) {
    throw new Error("archived ZIP contains neither WebClient.metadata.json nor WebClient.fsindex.txt");
  }
  const engineDir = dirname(metadataPath ?? fsindexPath);
  for (const entry of await readdir(engineDir, { withFileTypes: true })) {
    await cp(join(engineDir, entry.name), join(OUT, entry.name), { recursive: true, force: true });
  }
  if (fsindexPath) {
    const copiedFsindex = join(OUT, "WebClient.fsindex.txt");
    const entries = parseFsindex(await readFile(copiedFsindex, "utf8"));
    await writeFile(join(OUT, "WebClient.metadata.json"), JSON.stringify(entries));
    console.log(`[webblox] converted fsindex to metadata (${entries.length} files)`);
  }
  await rm(tempDir, { recursive: true, force: true });
  await rm(archivePath, { force: true });
  console.log(`[webblox] restored engine ${upload} from GitHub archive`);
}

async function main() {
  const pinned = process.argv[2];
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
  if (previous !== upload) {
    if (previous) console.log(`[webblox] replacing ${previous}`);
    await rm(OUT, { recursive: true, force: true });
  }
  await mkdir(OUT, { recursive: true });
  const record = { clientVersionUpload: upload, version: live?.version ?? null, source: base, complete: false };
  await writeFile(VERSION_FILE, `${JSON.stringify(record, null, 2)}\n`);

  try {
    for (const name of CORE) {
      const fetched = await download(`${base}/${name}`, join(OUT, name));
      console.log(`[webblox] ${fetched ? "fetched" : "kept"} ${name}`);
    }
  } catch (cdnError) {
    console.warn(`[webblox] official CDN failed: ${cdnError.message}`);
    await fetchArchivedBuild(upload);
  }
  for (const name of GZIP) {
    const path = join(OUT, name);
    if ((await sizeOnDisk(`${path}.gz`)) >= 0) continue;
    await pipeline(createReadStream(path), createGzip({ level: 9 }), createWriteStream(`${path}.gz.part`));
    await rename(`${path}.gz.part`, `${path}.gz`);
    console.log(`[webblox] gzipped ${name} (${((await sizeOnDisk(`${path}.gz`)) / 1e6).toFixed(1)} MB)`);
  }

  const metadata = JSON.parse(await readFile(join(OUT, "WebClient.metadata.json"), "utf8"));
  if (!Array.isArray(metadata)) throw new Error("WebClient.metadata.json is not a file list");
  const files = metadata.filter(entry => {
    // Paths are rooted at the engine base; refuse anything that would escape OUT.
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

  // Same shape the player page reads: flags pinned to the engine they came from,
  // so a later Roblox flag push cannot break this build.
  const flags = await getJson(FLAGS_URL);
  const pinnedAt = new Date().toISOString();
  await writeFile(join(OUT, "PinnedFlags.json"),
    JSON.stringify({ engine: upload, pinnedAt, applicationSettings: flags.applicationSettings }));
  console.log(`[webblox] pinned ${Object.keys(flags.applicationSettings).length} flags`);

  await writeFile(VERSION_FILE, `${JSON.stringify({ ...record, complete: true, fetchedAt: pinnedAt }, null, 2)}\n`);
  console.log(`[webblox] done: ${OUT}`);
}

main().catch(err => {
  console.error(`[webblox] ${err.message}`);
  process.exit(1);
});
