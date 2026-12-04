// Standalone WEBBlox: the server downloads/caches the Roblox WebClient from
// Roblox's CDN before listening. Browsers receive engine files from localhost.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";
const engineDir = resolve(import.meta.dir, "vendor", "webblox", "engine");

// Fetch the engine on the server only when it is absent or incomplete.
// The fetcher resumes valid files, then the browser is served the local cache.
let engineReady = false;
try {
  engineReady = JSON.parse(await readFile(resolve(engineDir, "version.json"), "utf8")).complete === true;
} catch {}
if (!engineReady) {
  console.log("[webblox] engine cache missing/incomplete; fetching from Roblox CDN on the server...");
  const fetcher = Bun.spawn(["node", resolve(import.meta.dir, "scripts", "fetch-webblox.mjs")], {
    cwd: import.meta.dir,
    stdout: "inherit",
    stderr: "inherit",
  });
  const status = await fetcher.exited;
  if (status !== 0) {
    console.error(`[webblox] engine fetch failed (exit ${status}); server not started`);
    process.exit(status || 1);
  }
}

// Wisp is only allowed to reach Roblox hosts on HTTPS; it is not an open proxy.
wisp.options.hostname_whitelist = [/(^|\\.)(roblox\\.com|rbxcdn\\.com|robloxlabs\\.com)$/i];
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
  if (url.pathname === "/" || url.pathname === BLOX_PREFIX.slice(0, -1)) {
    response = new Response(null, { status: 308, headers: { location: `${BLOX_PREFIX}${url.search}` } });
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

server.listen(PORT, HOST, () => console.log(`[webblox] http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}/blox/`));
