// Standalone WEBBlox: CDN importer + offline engine host.
import { createServer } from "node:http";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { logging, server as wisp } from "@mercuryworkshop/wisp-js/server";
import { BLOX_PREFIX, createBloxHandler } from "./server/blox";
import { restoreParts } from "./scripts/webclient-bundle.mjs";

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = import.meta.dir;
const engineDir = resolve(ROOT, "webblox", "engine");

await restoreParts();
if (!(await Bun.file(resolve(engineDir, "runtime-capabilities.json")).exists())) {
  await import("./scripts/inspect-webclient.mjs");
}

let importState = { running: false, exitCode: null as number | null, log: "" };

function appendLog(chunk: Uint8Array) {
  importState.log += new TextDecoder().decode(chunk);
  if (importState.log.length > 60000) importState.log = importState.log.slice(-60000);
}

async function runStep(command: string, args: string[], label: string) {
  appendLog(new TextEncoder().encode(`\n[webblox] ${label}\n`));
  const child = Bun.spawn([command, ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) appendLog(chunk);
  };
  await Promise.all([collect(child.stdout), collect(child.stderr)]);
  const code = await child.exited;
  if (code !== 0) throw new Error(`${label} failed (exit ${code})`);
}

async function startImport() {
  if (importState.running) return false;
  importState = { running: true, exitCode: null, log: "[webblox] Fetching the official WebClient directly from Roblox CDN.\n" };
  void (async () => {
    try {
      await runStep("node", [resolve(ROOT, "scripts", "fetch-webblox.mjs")], "Fetch CDN files and split bundle");
      await runStep("git", ["add", "-f", "webblox/engine-parts"], "Stage captured client bundle");
      const check = Bun.spawnSync(["git", "diff", "--cached", "--quiet"], { cwd: ROOT });
      if (check.exitCode === 1) {
        await runStep("git", ["commit", "-m", "Import latest Roblox WebClient from CDN"], "Commit WebClient bundle");
      } else if (check.exitCode !== 0) {
        throw new Error("Could not inspect staged Git changes.");
      } else {
        appendLog(new TextEncoder().encode("\n[webblox] Bundle unchanged; no new commit needed.\n"));
      }
      await runStep("git", ["fetch", "origin", "main"], "Fetch latest GitHub history (local engine files are untouched)");
      await runStep("git", ["rebase", "origin/main"], "Rebase local bundle commit onto GitHub");
      await runStep("git", ["push", "origin", "HEAD:main"], "Upload bundle to GitHub");
      importState.exitCode = 0;
      importState.log += "\n[webblox] COMPLETE: CDN client fetched, split, committed, and pushed to GitHub.\n";
    } catch (error) {
      importState.exitCode = 1;
      importState.log += `\n[webblox] IMPORT FAILED: ${error instanceof Error ? error.message : String(error)}\n`;
    } finally {
      importState.running = false;
    }
  })();
  return true;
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
  if (url.pathname === "/") {
    response = new Response(Bun.file(resolve(ROOT, "webblox", "import.html")), {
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
