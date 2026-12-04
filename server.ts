// Standalone WEBBlox: localhost importer + offline engine host.
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";
import { restoreParts } from "./scripts/webclient-bundle.mjs";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";
const engineDir = resolve(import.meta.dir, "webblox", "engine");
const assetDir = resolve(import.meta.dir, "webblox", "game-assets");
const assetIndex = resolve(assetDir, "index.jsonl");

// A GitHub checkout contains only the three safe-sized parts. Rebuild the
// original engine files before the local player server starts.
await restoreParts();

let importState = { running: false, exitCode: null as number | null, log: "" };

function appendLog(chunk: Uint8Array) {
  importState.log += new TextDecoder().decode(chunk);
  if (importState.log.length > 60000) importState.log = importState.log.slice(-60000);
}

async function startImport() {
  if (importState.running) return false;
  importState = { running: true, exitCode: null, log: "[webblox] Import started.\n" };
  const child = Bun.spawn(["node", resolve(import.meta.dir, "scripts", "fetch-webblox.mjs")], {
    cwd: import.meta.dir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) appendLog(chunk);
  };
  void (async () => {
    await Promise.all([collect(child.stdout), collect(child.stderr)]);
    importState.exitCode = await child.exited;
    importState.running = false;
    importState.log += importState.exitCode === 0
      ? "\n[webblox] Import complete. Engine is stored in webblox/engine/.\n"
      : `\n[webblox] Import failed with exit code ${importState.exitCode}.\n`;
  })();
  return true;
}

// Wisp is restricted to Roblox HTTPS hosts; it is not an open proxy.
wisp.options.hostname_whitelist = [/(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i];
wisp.options.port_whitelist = [443];
logging.set_level(logging.WARN);

const handleBlox = createBloxHandler({
  host: resolve(import.meta.dir, "webblox"),
  engine: engineDir,
  epoxy: Bun.resolveSync("@mercuryworkshop/epoxy-transport", import.meta.dir),
});

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  let response: Response;
  if (url.pathname === "/api/capture-asset" && req.method === "POST") {
    const source = req.headers["x-webblox-asset-url"];
    const contentType = req.headers["x-webblox-asset-type"] || "application/octet-stream";
    let assetUrl: URL;
    try { assetUrl = new URL(String(source || "")); } catch { assetUrl = new URL("https://invalid.invalid/"); }
    if (!/^https?:$/.test(assetUrl.protocol) || !/(^|\\.)rbxcdn\\.com$/i.test(assetUrl.hostname) || assetUrl.username || assetUrl.password) {
      response = Response.json({ error: "Unsupported asset source" }, { status: 400 });
    } else {
      const body = Buffer.from(await new Request("http://local", { method: "POST", body: Readable.toWeb(req) }).arrayBuffer());
      if (!body.length || body.length > 90 * 1024 * 1024) {
        response = Response.json({ error: "Asset is empty or exceeds 90 MiB" }, { status: 413 });
      } else {
        await mkdir(assetDir, { recursive: true });
        const digest = createHash("sha256").update(body).digest("hex");
        const file = `${digest}.bin`;
        try { await writeFile(resolve(assetDir, file), body, { flag: "wx" }); }
        catch (error: any) { if (error.code !== "EEXIST") throw error; }
        await appendFile(assetIndex, JSON.stringify({ url: `${assetUrl.origin}${assetUrl.pathname}`, file, size: body.length, contentType: String(contentType).slice(0, 160) }) + "\n");
        response = Response.json({ saved: true, file, size: body.length });
      }
    }
  } else if (url.pathname === "/") {
    response = new Response(Bun.file(resolve(import.meta.dir, "webblox", "import.html")), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  } else if (url.pathname === "/api/import" && req.method === "POST") {
    const started = await startImport();
    response = Response.json({ started, ...importState }, { status: started ? 202 : 409 });
  } else if (url.pathname === "/api/import-status" && req.method === "GET") {
    response = Response.json(importState);
  } else if (url.pathname.startsWith(BLOX_PREFIX)) {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    response = await handleBlox(new Request(url, { method: req.method, headers, signal: abort.signal }), url.pathname);
  } else {
    response = new Response("Not found", { status: 404 });
  }
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body as never).pipe(res);
  else res.end();
});

server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/wisp/")) wisp.routeRequest(req, socket, head);
  else socket.destroy();
});

server.listen(PORT, HOST, () => console.log(`[webblox] http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}/`));
