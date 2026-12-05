#!/usr/bin/env node
// Install Rustudio Web as a separately licensed local runtime.
import { createWriteStream, createReadStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, writeFile, readFile } from "node:fs/promises";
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
async function applyBranding(root) {
  const indexPath = join(root, "dist", "index.html");
  let html = await readFile(indexPath, "utf8");
  html = html.replace(/<title>[^<]*<\\/title>/i, "<title>WEBBlox Studio (made with RUSTUDIO)</title>");
  const marker = "WEBBLOX_STUDIO_BRANDING";
  if (!html.includes(marker)) {
    const badge = `<!-- ${marker} -->
<style>
#webblox-studio-brand{position:fixed;z-index:2147483647;left:10px;top:10px;padding:7px 11px;border:1px solid #53657c;border-radius:9px;background:#111923ef;color:#f2f6ff;font:600 12px/1.2 system-ui,sans-serif;letter-spacing:.1px;pointer-events:none;box-shadow:0 2px 12px #0006}
#webblox-studio-brand small{font-weight:400;color:#b9c8da}
</style>
<div id="webblox-studio-brand">WEBBlox Studio <small>(made with RUSTUDIO)</small></div>`;
    if (/<\\/body>/i.test(html)) html = html.replace(/<\\/body>/i, badge + "\\n</body>");
    else html += "\\n" + badge;
  }
  await writeFile(indexPath, html);
}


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
  await applyBranding(DEST);
  console.log("[webblox] WEBBlox Studio (made with RUSTUDIO) is already installed.");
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

  // Patch Rustudio's ZIP extractor: Roblox Studio packages can contain
  // conflicting file/directory paths. Replace file ancestors with directories
  // and skip a file entry if earlier entries already created it as a directory.
  const extractorPath = join(extracted, "scripts", "build-web-bundle.py");
  let extractor = await readFile(extractorPath, "utf8");
  const oldExtract = `    dest = root.joinpath(*parts)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
`;
  const patchedExtract = `    dest = root.joinpath(*parts)
    # Some Roblox ZIPs contain a file and a directory with the same path.
    # Make the extraction root and every parent explicitly, replacing only
    # conflicting file ancestors; skip a file when its path is already a directory.
    root.mkdir(parents=True, exist_ok=True)
    parent = dest.parent
    chain = []
    while parent != root and root in parent.parents:
        chain.append(parent)
        parent = parent.parent
    for directory in reversed(chain):
        if directory.exists() and not directory.is_dir():
            directory.unlink()
        directory.mkdir(parents=True, exist_ok=True)
    if dest.exists() and dest.is_dir():
        print(f"  skipping file/directory collision: {rel_name}", flush=True)
        return
    dest.write_bytes(data)
`;
  if (extractor.includes(oldExtract)) {
    extractor = extractor.replace(oldExtract, patchedExtract);
    await writeFile(extractorPath, extractor);
    console.log("[webblox] patched Rustudio Studio-pack ZIP extraction conflicts.");
  } else if (!extractor.includes("root.mkdir(parents=True, exist_ok=True)") ||
             !extractor.includes("skipping file/directory collision:")) {
    throw new Error("Rustudio ZIP extractor layout changed; refusing to install without the collision fix.");
  }

  // The compiled Rustudio player already constructs its stock R6/R15 body
  // when no account avatar description or optional avatar asset packages exist.
  // Keep that fallback available even if content-avatar.zip omits rig assets.
  const avatarFallbackMarker = "# WEBBLOX_DEFAULT_R6_R15_FALLBACK";
  if (!extractor.includes(avatarFallbackMarker)) {
    const avatarFunction = "def bundle_avatar_assets() -> None:\n";
    if (!extractor.includes(avatarFunction)) {
      throw new Error("Rustudio avatar bundler layout changed; refusing to install without checking its fallback.");
    }
    extractor = extractor.replace(
      avatarFunction,
      avatarFunction + "    " + avatarFallbackMarker + "\n"
    );
    await writeFile(extractorPath, extractor);
  }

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
  await applyBranding(DEST);
  console.log("[webblox] WEBBlox Studio (made with RUSTUDIO) installed; Rustudio Web v0.9.0 checksum-verified.");
  console.log("[webblox] First launch may download Studio content packs; keep internet available until that completes.");
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
