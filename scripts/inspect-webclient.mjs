// Inspect the downloaded official WebClient runtime for real WebAssembly
// pthread support. This is deliberately detection-only: browser JS cannot add
// pthread support to a WASM binary that was compiled without it.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = join(ROOT, "webblox", "engine");

const js = await readFile(join(ENGINE, "WebClient.js"), "utf8");
const wasm = await readFile(join(ENGINE, "WebClient.wasm"));
if (wasm.length < 8 || wasm.subarray(0, 4).toString("hex") !== "0061736d") {
  throw new Error("WebClient.wasm is missing or has an invalid WebAssembly header");
}

const markers = {
  pthreadRuntime: /\\bPThread\\b/.test(js),
  pthreadCreate: /pthread_create|_pthread_create|pthreadCreate/i.test(js),
  sharedArrayBuffer: /SharedArrayBuffer/.test(js),
  workerPool: /PTHREAD_POOL_SIZE|pthreadPool|allocateUnusedWorker|unusedWorkers/i.test(js),
  webgpuRuntime: /WebGPU|webgpu|navigator\\.gpu/i.test(js),
};

let imports = [];
let wasmCompiles = false;
let wasmError = null;
try {
  const module = await WebAssembly.compile(wasm);
  imports = WebAssembly.Module.imports(module).map(({ module, name, kind }) => ({ module, name, kind }));
  wasmCompiles = true;
} catch (error) {
  wasmError = String(error?.message || error);
}

const threadEvidence = markers.pthreadRuntime && markers.pthreadCreate && markers.sharedArrayBuffer;
const report = {
  inspectedAt: new Date().toISOString(),
  wasmBytes: wasm.length,
  wasmCompiles,
  wasmError,
  markers,
  imports,
  pthreadSupportDetected: Boolean(threadEvidence),
  webgpuRuntimeDetected: markers.webgpuRuntime,
  note: threadEvidence
    ? "Pthread runtime markers found. Browser isolation and SharedArrayBuffer are also required; actual worker startup must still be verified in-browser."
    : "No complete Emscripten pthread runtime signature was found. This client cannot be assumed to use multiple CPU cores. A JS patch cannot add missing WASM thread support.",
};
await writeFile(join(ENGINE, "runtime-capabilities.json"), JSON.stringify(report, null, 2) + "\\n");
console.log("[webblox] runtime inspection:");
console.log("  WASM compiles:", wasmCompiles);
console.log("  pthread support detected:", report.pthreadSupportDetected);
console.log("  WebGPU runtime detected:", report.webgpuRuntimeDetected);
console.log("  report:", join(ENGINE, "runtime-capabilities.json"));
