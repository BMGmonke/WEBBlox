// Standalone WEBBlox: localhost importer + offline engine host.
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";
import { restoreParts } from "./scripts/webclient-bundle.mjs";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";
const engineDir = resolve(import.meta.dir, "webblox", "engine");

// A GitHub checkout contains only the three safe-sized parts. Rebuild the
// original engine files before the local player server starts.
await restoreParts();

// Older GitHub bundles predate the runtime report. Generate it from the
// restored official client once, so a normal server start does the inspection.
if (!(await Bun.file(resolve(engineDir, "runtime-capabilities.json")).exists())) {
  await import("./scripts/inspect-webclient.mjs");
}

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
  if (url.pathname === "/") {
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
