// Standalone WEBBlox: CDN importer + offline engine host.
import { createServer } from "node:http";
import { connect } from "node:net";
import { resolve, join } from "node:path";
import { Readable } from "node:stream";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rm, rename, stat, copyFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = import.meta.dir;
const engineDir = resolve(ROOT, "webblox", "engine");
const uploadDir = resolve(ROOT, "webblox", ".upload-staging");
const partNames = ["part-001.bin", "part-002.bin", "part-003.bin"];
const maxPartBytes = 95 * 1024 * 1024;

let importState = { running: false, exitCode: null as number | null, log: "" };
function log(message: string) {
  importState.log += message;
  if (importState.log.length > 60000) importState.log = importState.log.slice(-60000);
}
async function runStep(command: string, args: string[], label: string) {
  log(`\n[webblox] ${label}\n`);
  const child = Bun.spawn([command, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) log(new TextDecoder().decode(chunk));
  };
  await Promise.all([collect(child.stdout), collect(child.stderr)]);
  const code = await child.exited;
  if (code !== 0) throw new Error(`${label} failed (exit ${code})`);
}
async function startImport() {
  if (importState.running) return false;
  importState = { running: true, exitCode: null, log: "[webblox] Fetching the official WebClient from Roblox CDN.\n" };
  void (async () => {
    try {
      await runStep("node", [resolve(ROOT, "scripts", "fetch-webblox.mjs"), "--fresh"], "Fetch CDN client and split into three parts");
      await runStep("node", [resolve(ROOT, "scripts", "upload-webclient-local.mjs"), `http://127.0.0.1:${PORT}`], "Transfer three parts to the local WEBBlox server");
      importState.exitCode = 0;
      log("\n[webblox] COMPLETE: all three chunks uploaded to localhost, verified, and installed offline.\n");
    } catch (error) {
      importState.exitCode = 1;
      log(`\n[webblox] IMPORT FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally { importState.running = false; }
  })();
  return true;
}
async function receiveManifest(req: import("node:http").IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error("Manifest too large.");
    chunks.push(Buffer.from(chunk));
  }
  const m = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (m.format !== "webblox-webclient-tar-gzip-v1" ||
      JSON.stringify(m.parts) !== JSON.stringify(partNames) ||
      !Array.isArray(m.sizes) || m.sizes.length !== 3 ||
      m.sizes.some((n: number) => !Number.isSafeInteger(n) || n < 0 || n > maxPartBytes) ||
      !Number.isSafeInteger(m.archiveSize) || m.archiveSize !== m.sizes.reduce((a: number,b: number)=>a+b,0) ||
      !/^[a-f0-9]{64}$/.test(m.archiveSha256)) throw new Error("Invalid upload manifest.");
  await mkdir(uploadDir, { recursive: true });
  await Bun.write(join(uploadDir, "manifest.json"), JSON.stringify(m));
  return m;
}
async function completeUpload() {
  const m = JSON.parse(await readFile(join(uploadDir, "manifest.json"), "utf8"));
  const archive = resolve(uploadDir, "client.tar.gz");
  const out = createWriteStream(archive);
  const hash = createHash("sha256");
  let total = 0;
  try {
    for (let i = 0; i < 3; i++) {
      const path = join(uploadDir, partNames[i]);
      if ((await stat(path)).size !== m.sizes[i]) throw new Error(`Chunk ${i+1} size mismatch.`);
      for await (const chunk of Bun.file(path).stream()) {
        const b = Buffer.from(chunk); hash.update(b); total += b.length;
        if (!out.write(b)) await new Promise<void>(r => out.once("drain", r));
      }
    }
    await new Promise<void>((resolvePromise, reject) => out.end(err => err ? reject(err) : resolvePromise()));
    if (total !== m.archiveSize || hash.digest("hex") !== m.archiveSha256) throw new Error("Uploaded archive checksum mismatch.");
    const tempEngine = resolve(uploadDir, "engine");
    await rm(tempEngine, { recursive: true, force: true });
    await mkdir(tempEngine, { recursive: true });
    const child = Bun.spawn(["tar", "-xzf", archive, "-C", tempEngine], { cwd: ROOT, stdout: "ignore", stderr: "pipe" });
    const stderr = await new Response(child.stderr).text();
    if (await child.exited !== 0) throw new Error(`Could not extract client: ${stderr}`);
    for (const name of ["WebClient.js", "WebClient.wasm", "WasmPlayer.js", "version.json"]) {
      const info = await stat(join(tempEngine, name));
      if (!info.isFile() || info.size === 0) throw new Error(`Extracted client is missing ${name}`);
    }
    const version = JSON.parse(await readFile(join(tempEngine, "version.json"), "utf8"));
    if (!version.complete) throw new Error("Extracted WebClient is not marked complete.");
    const backup = resolve(uploadDir, "previous-engine");
    await rm(backup, { recursive: true, force: true });
    try { await rename(engineDir, backup); } catch {}
    await rename(tempEngine, engineDir);
    await rm(backup, { recursive: true, force: true });
    await rm(uploadDir, { recursive: true, force: true });
  } catch (error) {
    out.destroy();
    throw error;
  }
}
// Install the committed three-part client bundle on startup. This makes
// the repository self-contained: normal server startup does not contact the
// Roblox CDN or require a separate import/upload step.
async function installBundledEngine() {
  const bundleDir = resolve(ROOT, "webblox", "engine-parts");
  let manifest: any;
  try {
    manifest = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      console.log("[webblox] no committed engine-parts bundle; waiting for manual import.");
      return;
    }
    throw error;
  }
  if (manifest.format !== "webblox-webclient-tar-gzip-v1" ||
      JSON.stringify(manifest.parts) !== JSON.stringify(partNames) ||
      !Array.isArray(manifest.sizes) || manifest.sizes.length !== 3 ||
      manifest.sizes.some((n: number) => !Number.isSafeInteger(n) || n < 0 || n > maxPartBytes) ||
      !Number.isSafeInteger(manifest.archiveSize) ||
      manifest.archiveSize !== manifest.sizes.reduce((a: number, b: number) => a + b, 0) ||
      !/^[a-f0-9]{64}$/.test(manifest.archiveSha256)) {
    throw new Error("Committed engine-parts manifest is invalid.");
  }
  await mkdir(uploadDir, { recursive: true });
  await Bun.write(join(uploadDir, "manifest.json"), JSON.stringify(manifest));
  for (const name of partNames) {
    await copyFile(join(bundleDir, name), join(uploadDir, name));
  }
  await completeUpload();
  console.log("[webblox] installed and checksum-verified committed client bundle.");
}

await installBundledEngine();

// Reverse-proxy Rustudio under the WEBBlox origin. The runtime still listens
// on loopback:8088, while browsers use /studio/ on the main :8080 origin.
const STUDIO_ORIGIN = "http://127.0.0.1:8088";
async function proxyStudio(req: import("node:http").IncomingMessage, url: URL) {
  const path = url.pathname === "/studio" ? "/" :
    url.pathname.startsWith("/studio/") ? url.pathname.slice("/studio".length) : url.pathname;
  const target = new URL(path + url.search, STUDIO_ORIGIN);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" && !["host", "connection", "content-length", "accept-encoding"].includes(name.toLowerCase())) {
      headers.set(name, value);
    }
  }
  headers.set("accept-encoding", "identity");
  const method = (req.method || "GET").toUpperCase();
  const init: RequestInit & { duplex?: "half" } = { method, headers, redirect: "manual" };
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as ReadableStream;
    init.duplex = "half";
  }
  const upstream = await fetch(target, init);
  const outHeaders = new Headers(upstream.headers);
  outHeaders.delete("content-length");
  outHeaders.delete("content-encoding");
  outHeaders.set("cache-control", "no-store");
  const type = outHeaders.get("content-type") || "";
  let body: BodyInit | null = upstream.body;
  if (type.includes("text/html")) {
    let html = await upstream.text();
    if (!/<base\s/i.test(html)) {
      html = html.replace(/<head([^>]*)>/i, '<head$1><base href="/studio/">');
    }
    const embed = '<style>#webblox-play-toggle{position:fixed;z-index:2147483000;right:18px;top:14px;padding:10px 16px;border:1px solid #568bd0;border-radius:10px;background:#244d7c;color:#fff;font:600 13px system-ui;cursor:pointer}#webblox-play-panel{position:fixed;z-index:2147482999;inset:54px 12px 12px;background:#10131a;border:1px solid #53647a;border-radius:12px;overflow:hidden;display:none}#webblox-play-panel.open{display:block}#webblox-play-frame{width:100%;height:100%;border:0}</style><button id="webblox-play-toggle" type="button">▶ WEBBlox Play</button><section id="webblox-play-panel"><iframe id="webblox-play-frame" title="WEBBlox Play" allow="fullscreen; gamepad; autoplay" allowfullscreen></iframe></section><script>(()=>{const b=document.getElementById("webblox-play-toggle"),p=document.getElementById("webblox-play-panel"),f=document.getElementById("webblox-play-frame");let loaded=false;b.addEventListener("click",()=>{const open=!p.classList.contains("open");p.classList.toggle("open",open);b.textContent=open?"✕ Close WEBBlox":"▶ WEBBlox Play";if(open&&!loaded){f.src="/?placeId=94794449272305";loaded=true;}});})();</script>';
    if (html.includes("</body>")) html = html.replace("</body>", embed + "</body>");
    else html += embed;
    body = html;
    outHeaders.delete("content-length");
  }
  const location = outHeaders.get("location");
  if (location?.startsWith(STUDIO_ORIGIN + "/")) {
    outHeaders.set("location", location.slice(STUDIO_ORIGIN.length));
  }
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: outHeaders });
}

// Actual browser RBXL player: Rustudio Web runs its own WASM Luau, physics,
// client/server simulation and WebGPU/WebGL2 renderer on a separate localhost port.
const rustudioDir = resolve(ROOT, "webblox", "rustudio-web");
try {
  await stat(join(rustudioDir, "start.sh"));
  const runtime = Bun.spawn(["bash", "start.sh"], {
    cwd: rustudioDir,
    env: { ...process.env, PORT: "8088", HOSTS: "127.0.0.1" },
    stdin: "ignore", stdout: "inherit", stderr: "inherit"
  });
  console.log("[webblox] Rustudio Play runtime starting at http://127.0.0.1:8088/");
  runtime.exited.then(code => console.warn(`[webblox] Rustudio Play runtime exited (${code}).`));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  console.log("[webblox] Play runtime not installed. Run: bun run install:play-runtime");
}

wisp.options.hostname_whitelist = [/(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i];
wisp.options.port_whitelist = [443];
logging.set_level(logging.WARN);
const handleBlox = createBloxHandler({
  host: resolve(ROOT, "webblox"),
  engine: engineDir,
  epoxy: Bun.resolveSync("@mercuryworkshop/epoxy-transport", ROOT),
});
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  let response: Response;
  try {
    if (url.pathname === "/studio" || url.pathname.startsWith("/studio/") ||
        url.pathname.startsWith("/__rbx/") || url.pathname === "/__health" ||
        url.pathname === "/__rbx_health" || url.pathname.startsWith("/rbx-assets/") ||
        url.pathname.startsWith("/__diag") || url.pathname.startsWith("/__debug_log") ||
        url.pathname.startsWith("/__mcp") || url.pathname.startsWith("/.well-known/oauth-") ||
        url.pathname === "/.well-known/openid-configuration") {
      response = await proxyStudio(req, url);
    } else if (url.pathname === "/api/rbxl" && req.method === "GET") {
      const root = resolve(ROOT, "webblox", "place-parts");
      const places: any[] = [];
      try {
        for (const id of await readdir(root)) {
          if (!/^[a-f0-9]{32}$/.test(id)) continue;
          try {
            const meta = JSON.parse(await readFile(join(root, id, "manifest.json"), "utf8"));
            places.push({ id, name: meta.name, size: meta.size, parts: meta.parts, uploadedAt: meta.uploadedAt });
          } catch {}
        }
      } catch {}
      places.sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
      response = Response.json(places);
    } else if (/^\/api\/rbxl\/[a-f0-9]{32}\/download$/.test(url.pathname) && req.method === "GET") {
      const id = url.pathname.split("/")[3];
      const dir = resolve(ROOT, "webblox", "place-parts", id);
      const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            let total = 0;
            for (let i = 0; i < meta.parts; i++) {
              const path = join(dir, `part-${String(i + 1).padStart(5, "0")}.bin`);
              const info = await stat(path);
              const expected = Math.min(meta.partBytes, meta.size - i * meta.partBytes);
              if (info.size !== expected) throw new Error(`RBXL part ${i + 1} is incomplete.`);
              for await (const chunk of Bun.file(path).stream()) {
                total += chunk.byteLength;
                controller.enqueue(chunk);
              }
            }
            if (total !== meta.size) throw new Error("Reassembled RBXL size mismatch.");
            controller.close();
          } catch (error) { controller.error(error); }
        }
      });
      const filename = String(meta.name || "place.rbxl").replace(/[\r\n"]/g, "_");
      response = new Response(body, { headers: {
        "content-type": "application/octet-stream",
        "content-length": String(meta.size),
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store"
      } });
    } else if (url.pathname === "/api/rbxl" && req.method === "POST") {
      const bodyChunks: Buffer[] = [];
      for await (const chunk of req) bodyChunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(bodyChunks).toString("utf8")) as any;
      if (typeof body.name !== "string" || !body.name.toLowerCase().endsWith(".rbxl") ||
          !Number.isSafeInteger(body.size) || body.size < 1 || body.size > 512 * 1024 * 1024 ||
          !Number.isSafeInteger(body.parts) || body.parts < 1 || body.parts > 10000 ||
          !Number.isSafeInteger(body.partBytes) || body.partBytes < 1 || body.partBytes >= 95 * 1024 * 1024 ||
          body.parts !== Math.ceil(body.size / body.partBytes)) {
        throw new Error("Invalid RBXL upload manifest (maximum 512 MiB; part count/size must match).");
      }
      const id = crypto.randomUUID().replace(/-/g, "");
      const dir = resolve(ROOT, "webblox", "place-parts", id);
      await mkdir(dir, { recursive: true });
      await Bun.write(join(dir, "manifest.json"), JSON.stringify({
        id, name: body.name.slice(0, 180), size: body.size, parts: body.parts,
        partBytes: body.partBytes, uploadedAt: new Date().toISOString(), format: "webblox-rbxl-parts-v1"
      }, null, 2));
      response = Response.json({ ok: true, id });
    } else if (/^\/api\/rbxl\/[a-f0-9]{32}\/\d+$/.test(url.pathname) && req.method === "PUT") {
      const [, , , id, partText] = url.pathname.split("/");
      const part = Number(partText);
      const dir = resolve(ROOT, "webblox", "place-parts", id);
      const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      if (part < 0 || part >= meta.parts || !Number.isSafeInteger(part)) throw new Error("RBXL part index out of range.");
      const path = join(dir, `part-${String(part + 1).padStart(5, "0")}.bin`);
      await pipeline(req, createWriteStream(path));
      const actualSize = (await stat(path)).size;
      const expectedSize = Math.min(meta.partBytes, meta.size - part * meta.partBytes);
      if (!actualSize || actualSize >= 95 * 1024 * 1024 || actualSize !== expectedSize) {
        await rm(path, { force: true });
        throw new Error(`RBXL part ${part + 1} size mismatch: received ${actualSize}, expected ${expectedSize} bytes (limit is below 95 MiB).`);
      }
      response = Response.json({ ok: true, part, bytes: actualSize });
    } else if (/^\/api\/rbxl\/[a-f0-9]{32}\/\d+$/.test(url.pathname) && req.method === "GET") {
      const [, , , id, partText] = url.pathname.split("/");
      const part = Number(partText);
      const dir = resolve(ROOT, "webblox", "place-parts", id);
      const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      if (!Number.isSafeInteger(part) || part < 0 || part >= meta.parts) throw new Error("RBXL part index out of range.");
      const path = join(dir, `part-${String(part + 1).padStart(5, "0")}.bin`);
      const info = await stat(path);
      const expectedSize = Math.min(meta.partBytes, meta.size - part * meta.partBytes);
      if (info.size !== expectedSize) throw new Error(`RBXL part ${part + 1} is incomplete: ${info.size}/${expectedSize} bytes.`);
      response = new Response(Bun.file(path), { headers: { "content-type": "application/octet-stream", "content-length": String(info.size) } });
    } else if (/^\/api\/rbxl\/[a-f0-9]{32}\/scene$/.test(url.pathname) && req.method === "GET") {
      const id = url.pathname.split("/")[3];
      const dir = resolve(ROOT, "webblox", "place-parts", id);
      const meta = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      const scenePath = join(dir, "scene.json");
      try {
        const cached = await readFile(scenePath, "utf8");
        const cachedData = JSON.parse(cached);
        if (cachedData.format !== "webblox-rbxl-dom-v2") throw new Error("Stale scene cache");
        response = new Response(cached, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
      } catch {
        if (!Number.isSafeInteger(meta.parts) || meta.parts < 1 || meta.parts > 10000 ||
            !Number.isSafeInteger(meta.size) || meta.size < 1 || meta.size > 512 * 1024 * 1024 ||
            !Number.isSafeInteger(meta.partBytes) || meta.partBytes < 1 || meta.partBytes >= 95 * 1024 * 1024) {
          throw new Error("Invalid or oversized RBXL manifest.");
        }
        const sourcePath = join(dir, "source.rbxl");
        const output = createWriteStream(sourcePath);
        let total = 0;
        try {
          for (let i = 0; i < meta.parts; i++) {
            const partPath = join(dir, `part-${String(i + 1).padStart(5, "0")}.bin`);
            const info = await stat(partPath);
            const expected = Math.min(meta.partBytes, meta.size - i * meta.partBytes);
            if (info.size !== expected) throw new Error(`RBXL part ${i + 1} is incomplete.`);
            for await (const chunk of Bun.file(partPath).stream()) {
              const bytes = Buffer.from(chunk);
              total += bytes.length;
              if (!output.write(bytes)) await new Promise<void>(resolvePromise => output.once("drain", resolvePromise));
            }
          }
          await new Promise<void>((resolvePromise, reject) => output.end(error => error ? reject(error) : resolvePromise()));
        } catch (error) {
          output.destroy();
          throw error;
        }
        if (total !== meta.size) throw new Error("RBXL reassembly size mismatch.");
        const parser = Bun.spawn([
          "cargo", "run", "--quiet", "--release",
          "--manifest-path", resolve(ROOT, "tools", "rbxl-parser", "Cargo.toml"),
          "--", sourcePath
        ], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(parser.stdout).text(),
          new Response(parser.stderr).text(),
          parser.exited
        ]);
        if (exitCode !== 0) throw new Error(`rbx-dom parser failed (exit ${exitCode}): ${stderr.slice(-5000)}`);
        const parsed = JSON.parse(stdout);
        if (parsed.format !== "webblox-rbxl-dom-v2" || !Array.isArray(parsed.roots) || !Array.isArray(parsed.physics) || !Array.isArray(parsed.scripts) || !Array.isArray(parsed.meshes) || !Array.isArray(parsed.terrain)) {
          throw new Error("rbx-dom returned an invalid DataModel.");
        }
        const sceneJson = JSON.stringify(parsed);
        await Bun.write(scenePath, sceneJson);
        await rm(sourcePath, { force: true });
        response = new Response(sceneJson, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
      }
    } else if (url.pathname.startsWith("/runtime/luau/") && req.method === "GET") {
      const relative = decodeURIComponent(url.pathname.slice("/runtime/luau/".length));
      if (!relative || relative.split("/").some(part => !part || part === "." || part === "..") ||
          !/^[A-Za-z0-9_.-]+$/.test(relative.replace(/\\/g, "/"))) {
        response = new Response("Not found", { status: 404 });
      } else {
        const root = resolve(ROOT, "node_modules", "@luau-rs", "luau", "dist");
        const path = resolve(root, relative);
        if (!path.startsWith(root + "/")) response = new Response("Not found", { status: 404 });
        else {
          try {
            const info = await stat(path);
            if (!info.isFile()) throw new Error("not a file");
            const type = path.endsWith(".wasm") ? "application/wasm" :
              path.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream";
            response = new Response(Bun.file(path), { headers: { "content-type": type, "cache-control": "public, max-age=3600" } });
          } catch { response = new Response("Luau runtime file not found. Run bun install first.", { status: 404 }); }
        }
      }
    } else if (url.pathname === "/") {
      response = new Response(Bun.file(resolve(ROOT, "webblox", "import.html")), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
    } else if (url.pathname === "/api/offline-captures" && req.method === "GET") {
      const root = resolve(ROOT, "webblox", "offline-captures", "94794449272305");
      const captures: any[] = [];
      try {
        for (const captureId of await readdir(root)) {
          if (!/^[a-f0-9]{32}$/.test(captureId)) continue;
          const dir = join(root, captureId);
          let info: any = {};
          try { info = JSON.parse(await readFile(join(dir, "capture.json"), "utf8")); } catch {}
          const assetDir = join(dir, "assets");
          const assets: any[] = [];
          try {
            for (const filename of await readdir(assetDir)) {
              const match = /^([a-f0-9]{64})\.json$/.exec(filename);
              if (!match) continue;
              try {
                const meta = JSON.parse(await readFile(join(assetDir, filename), "utf8"));
                assets.push({
                  key: match[1], contentType: meta.contentType || "application/octet-stream",
                  bytes: meta.bytes || 0,
                  url: `/api/offline-captures/94794449272305/${captureId}/${match[1]}`
                });
              } catch {}
            }
          } catch {}
          captures.push({
            placeId: "94794449272305", captureId,
            startedAt: info.startedAt || (await stat(dir)).mtime.toISOString(),
            assetCount: assets.length, assets
          });
        }
      } catch {}
      captures.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      response = Response.json(captures);
    } else if (/^\/api\/offline-captures\/94794449272305\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(url.pathname) && req.method === "GET") {
      const [, , , placeId, captureId, key] = url.pathname.split("/");
      const path = resolve(ROOT, "webblox", "offline-captures", placeId, captureId, "assets", key + ".bin");
      try {
        const info = await stat(path);
        response = new Response(Bun.file(path), {
          headers: { "content-type": "application/octet-stream", "content-length": String(info.size), "content-disposition": `attachment; filename="${key}.bin"` }
        });
      } catch { response = new Response("Captured file not found", { status: 404 }); }
    } else if (/^\/api\/offline-captures\/94794449272305\/[a-f0-9]{32}$/.test(url.pathname) && req.method === "POST") {
      const [, , , placeId, captureId] = url.pathname.split("/");
      const dir = resolve(ROOT, "webblox", "offline-captures", placeId, captureId);
      await mkdir(join(dir, "assets"), { recursive: true });
      await Bun.write(join(dir, "README.txt"),
        "WEBBlox asset capture\nPlace ID: " + placeId + "\n" +
        "Observed asset responses only. This is NOT an .rbxl place file or playable offline map.\n");
      await Bun.write(join(dir, "capture.json"), JSON.stringify({
        placeId, captureId, startedAt: new Date().toISOString(),
        note: "Observed asset responses only; no place hierarchy or server runtime."
      }, null, 2));
      response = Response.json({ ok: true, placeId, captureId });
    } else if (/^\/api\/offline-captures\/94794449272305\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(url.pathname) && req.method === "PUT") {
      const [, , , placeId, captureId, key] = url.pathname.split("/");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) throw new Error("Offline asset exceeds 64 MiB.");
        chunks.push(Buffer.from(chunk));
      }
      if (!size) throw new Error("Empty offline asset.");
      const dir = resolve(ROOT, "webblox", "offline-captures", placeId, captureId, "assets");
      await mkdir(dir, { recursive: true });
      await Bun.write(join(dir, key + ".bin"), Buffer.concat(chunks));
      await Bun.write(join(dir, key + ".json"), JSON.stringify({
        url: String(req.headers["x-asset-url"] || "").slice(0, 4096),
        contentType: String(req.headers["content-type"] || "application/octet-stream").slice(0, 128),
        bytes: size, capturedAt: new Date().toISOString()
      }));
      response = Response.json({ ok: true, key, bytes: size });
    } else if (/^\/api\/offline-assets\/[a-f0-9]{64}$/.test(url.pathname) && req.method === "PUT") {
      const key = url.pathname.split("/").pop()!;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 15 * 1024 * 1024) throw new Error("Offline asset exceeds 15 MiB.");
        chunks.push(Buffer.from(chunk));
      }
      if (!size) throw new Error("Empty offline asset.");
      const dir = resolve(ROOT, "webblox", "offline-assets");
      await mkdir(dir, { recursive: true });
      await Bun.write(join(dir, key + ".bin"), Buffer.concat(chunks));
      await Bun.write(join(dir, key + ".json"), JSON.stringify({
        url: String(req.headers["x-asset-url"] || "").slice(0, 4096),
        contentType: String(req.headers["content-type"] || "application/octet-stream").slice(0, 128),
        bytes: size,
        cachedAt: new Date().toISOString()
      }));
      response = Response.json({ ok: true, key, bytes: size });
    } else if (url.pathname === "/api/import" && req.method === "POST") {
      const started = await startImport();
      response = Response.json({ started, ...importState }, { status: started ? 202 : 409 });
    } else if (url.pathname === "/api/import-status" && req.method === "GET") {
      response = Response.json(importState);
    } else if (url.pathname === "/api/import/upload/manifest" && req.method === "PUT") {
      await receiveManifest(req); response = Response.json({ ok: true });
    } else if (/^\/api\/import\/upload\/part-00[1-3]\.bin$/.test(url.pathname) && req.method === "PUT") {
      const name = url.pathname.split("/").pop()!;
      const length = Number(req.headers["content-length"] || 0);
      if (!length || length > maxPartBytes) throw new Error("Invalid chunk content length.");
      await mkdir(uploadDir, { recursive: true });
      await pipeline(req, createWriteStream(join(uploadDir, name)));
      if ((await stat(join(uploadDir, name))).size !== length) throw new Error("Chunk transfer was incomplete.");
      response = Response.json({ ok: true, bytes: length });
    } else if (url.pathname === "/api/import/upload/complete" && req.method === "POST") {
      await completeUpload(); response = Response.json({ ok: true, installed: true });
    } else if (url.pathname.startsWith(BLOX_PREFIX)) {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
      const abort = new AbortController(); res.on("close", () => abort.abort());
      response = await handleBlox(new Request(url, { method: req.method, headers, signal: abort.signal }), url.pathname);
    } else response = new Response("Not found", { status: 404 });
  } catch (error) {
    response = Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body as never).pipe(res); else res.end();
});
server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/wisp/")) {
    wisp.routeRequest(req, socket, head);
    return;
  }
  // Rustudio's WebSocket relays use root-relative paths such as /__rbx_ws.
  const upstream = connect(8088, "127.0.0.1");
  upstream.on("connect", () => {
    const requestLine = `${req.method || "GET"} ${req.url || "/"} HTTP/${req.httpVersion}`;
    const headers = Object.entries(req.headers)
      .filter(([name]) => name.toLowerCase() !== "host")
      .map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}`);
    upstream.write(requestLine + "\r\n" + headers.join("\r\n") + "\r\n\r\n");
    if (head.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  socket.on("error", () => upstream.destroy());
});
server.listen(PORT, HOST, () => console.log(`[webblox] http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}/`));
