#!/usr/bin/env node
// Install Rustudio Web as a separately licensed local runtime.
import { createWriteStream, createReadStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { spawn } from "node:child_process";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEST = resolve(ROOT, "webblox", "rustudio-web");
const URL = "https://github.com/rustudio-org/rustudio/releases/download/v0.9.0/rustudio-web.tar.gz";
const SHA256 = "f218d520f730db0eee98132151bfcb68b54c2e43ba02d69ab59ccc1159165d74";

async function run(command, args) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolvePromise() : reject(new Error(stderr || `${command} exited ${code}`)));
  });
}

try {
  await stat(join(DEST, "dist", "index.html"));
  await stat(join(DEST, "scripts", "serve-web.mjs"));
  console.log("[webblox] Rustudio Web is already installed.");
  process.exit(0);
} catch {}

const tempRoot = await mkdtemp(join(tmpdir(), "webblox-rustudio-"));
const archive = join(tempRoot, "rustudio-web.tar.gz");
const extracted = join(tempRoot, "runtime");
try {
  console.log("[webblox] Downloading Rustudio Web v0.9.0 (about 51 MB)...");
  const response = await fetch(URL, { redirect: "follow" });
  if (!response.ok || !response.body) throw new Error(`Release download failed: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archive));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk);
  const actual = hash.digest("hex");
  if (actual !== SHA256) throw new Error(`Rustudio release checksum mismatch: ${actual}`);

  await mkdir(extracted, { recursive: true });
  await run("tar", ["--no-same-owner", "--strip-components=1", "-xzf", archive, "-C", extracted]);
  await stat(join(extracted, "dist", "index.html"));
  await stat(join(extracted, "scripts", "serve-web.mjs"));

  try { await stat(join(extracted, "start.sh")); }
  catch {
    await writeFile(join(extracted, "start.sh"),
      '#!/usr/bin/env bash\nset -euo pipefail\ncd "$(dirname "$0")"\n' +
      'if [ ! -f web/studio-boot.pack.gz ]; then python3 scripts/build-web-bundle.py --fetch; fi\n' +
      'exec node scripts/serve-web.mjs\n');
  }

  const backup = DEST + ".previous";
  await rm(backup, { recursive: true, force: true });
  await mkdir(resolve(DEST, ".."), { recursive: true });
  try { await rename(DEST, backup); } catch {}
  await rename(extracted, DEST);
  await rm(backup, { recursive: true, force: true });
  console.log("[webblox] Rustudio Web v0.9.0 installed and checksum-verified.");
  console.log("[webblox] First launch may download Studio content packs; keep internet available until that completes.");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
