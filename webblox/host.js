// Host page for Roblox's own browser client (binary type WebClientApp, pulled
// into vendor/webblox/engine by scripts/fetch-webblox.mjs).
//
// 1. Answers sw.js: every cross-origin request the engine makes arrives here
//    and goes out over Wisp through epoxy, which runs TLS in this page, so the
//    Wisp server never sees the session. Cookies live in a jar in localStorage.
// 2. Takes the Roblox session (.ROBLOSECURITY) from a Scramjet 2 browser on
//    this origin, if you signed in to roblox.com there, or asks for it.
// 3. Boots WasmPlayer.js the way Roblox's WasmLoader.js does, pointed at the
//    engine on this server.
//
// ?placeId=<id> joins that experience (&gameInstanceId=<job id> one server of
// it); without a place the page is a launcher. With a Scramjet 2 proxy,
// roblox.com's Play button opens this page (integrations/scramjet/plugin.ts).

const ROOT = new URL("./", import.meta.url);
const ENGINE_BASE = new URL("engine", ROOT).href;
const WISP_KEY = "blox.wisp";
const JAR_KEY = "blox.cookies";
const MANUAL_KEY = "blox.manual";
// ?placeId=…&gameInstanceId=…: join that server of the place (roblox.com's
// Join on a server or a friend). The id is a job id, a UUID in practice.
const JOIN_SERVER = (() => {
  const params = new URLSearchParams(location.search);
  const placeId = params.get("placeId");
  const serverId = params.get("gameInstanceId");
  return placeId && serverId && /^[A-Za-z0-9-]{1,64}$/.test(serverId) ? { placeId, serverId } : null;
})();
const SESSION = ".ROBLOSECURITY";
const SESSION_PREFIX = "_|WARNING:-DO-NOT-SHARE-THIS.";
const SESSION_CHECK = "https://users.roblox.com/v1/users/authenticated";
const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
// Dropped from what the engine sent: the browser's own values describe this
// page, not www.roblox.com, and epoxy sets length and host itself.
const DROP_REQUEST = new Set(["cookie", "content-length", "host", "origin", "referer", "connection"]);
// Dropped from what Roblox sent: epoxy already decoded the body, the cookies
// went into the jar, and the CORS and isolation headers are set by sw.js.
const DROP_RESPONSE = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "cross-origin-opener-policy",
  "cross-origin-embedder-policy", "cross-origin-resource-policy", "strict-transport-security",
]);

const status = document.getElementById("status");
const say = (text) => {
  status.textContent = text;
};

// ---- Wisp transport ---------------------------------------------------------

// Opened with ?wisp=<server> (the opener may be on another origin, so
// localStorage cannot carry it), the page remembers that server for the joins
// that follow. Otherwise it uses /wisp/ on this host, which server.ts serves.

function wispUrl() {
  const url = new URL(location.href);
  const given = url.searchParams.get("wisp");
  if (given !== null) {
    if (/^wss?:\/\//i.test(given)) localStorage.setItem(WISP_KEY, given);
    url.searchParams.delete("wisp");
    history.replaceState(history.state, "", url);
  }
  const stored = localStorage.getItem(WISP_KEY);
  if (stored && /^wss?:\/\//i.test(stored)) return stored;
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
}

const WISP = wispUrl();
// Epoxy waits forever on a Wisp server that never answers; give up instead.
const REQUEST_TIMEOUT_MS = 30_000;

const transport = (async () => {
  const { default: EpoxyTransport } = await import(new URL("epoxy.mjs", ROOT).href);
  const epoxy = new EpoxyTransport({ wisp: WISP });
  await epoxy.init();
  return epoxy;
})();

// ---- Cookie jar ---------------------------------------------------------------
// { name, value, domain, hostOnly, path, expires (ms, 0 = session) }

function readJar() {
  try {
    const jar = JSON.parse(localStorage.getItem(JAR_KEY) || "[]");
    return Array.isArray(jar) ? jar.filter((c) => !c.expires || c.expires > Date.now()) : [];
  } catch {
    return [];
  }
}

function writeJar(jar) {
  localStorage.setItem(JAR_KEY, JSON.stringify(jar));
}

function domainMatches(host, cookie) {
  return host === cookie.domain || (!cookie.hostOnly && host.endsWith(`.${cookie.domain}`));
}

function pathMatches(path, cookiePath) {
  return path === cookiePath || path.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
}

function cookieHeader(url) {
  return readJar()
    .filter((c) => domainMatches(url.hostname, c) && pathMatches(url.pathname, c.path))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function putCookie(jar, cookie) {
  const kept = jar.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
  if (!cookie.expires || cookie.expires > Date.now()) kept.push(cookie);
  return kept;
}

function parseSetCookie(url, line) {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: url.hostname,
    hostOnly: true,
    path: "/",
    expires: 0,
  };
  let maxAge = null;
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at < 0 ? "" : attribute.slice(at + 1).trim();
    if (key === "domain" && value) {
      const domain = value.replace(/^\./, "").toLowerCase();
      // A host may only set cookies for itself or a parent domain.
      if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return null;
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (key === "path" && value.startsWith("/")) {
      cookie.path = value;
    } else if (key === "expires") {
      const time = Date.parse(value);
      if (Number.isFinite(time)) cookie.expires = time;
    } else if (key === "max-age" && /^-?\d+$/.test(value)) {
      maxAge = Number(value);
    }
  }
  // Max-Age wins over Expires; zero or less deletes the cookie.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 1 : Date.now() + maxAge * 1000;
  return cookie;
}

// `manual`: pasted here rather than taken from the Scramjet browser.
function storeSession(value, manual) {
  let jar = readJar().filter((c) => c.name !== SESSION);
  jar = putCookie(jar, { name: SESSION, value, domain: "roblox.com", hostOnly: false, path: "/", expires: 0 });
  writeJar(jar);
  localStorage.setItem(MANUAL_KEY, manual ? "1" : "0");
}

function forgetSession() {
  writeJar(readJar().filter((c) => c.name !== SESSION));
}

const savedSession = () => readJar().find((c) => c.name === SESSION)?.value ?? null;

// ---- Requests -----------------------------------------------------------------

// Roblox's game servers are reached over WebTransport at *.qdmux.roblox.com.
// gamejoin only returns that name (gameFqdn) to the web client; with a native
// client's user agent it returns the UDMUX relay and a net stack token
// instead, from which the name is derived. Both rules are taken from a working
// deployment of this client, not from Roblox documentation.
function nativeUserAgent(value) {
  return value.replace(/Roblox\/Web\s+\w+\s+Desktop/, "Roblox/WinInet").replace(/\s*Browser\/\S+/, "");
}

function qdmuxFqdn(joinScript) {
  const udmux = joinScript.UdmuxEndpoints?.[0];
  const netStackToken = String(joinScript.NetStackTokenValue || "");
  if (!udmux || !netStackToken || !joinScript.MachineAddress || !joinScript.NetStackPort) return null;
  let token = netStackToken.toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(token)) {
    try {
      token = [...atob(netStackToken)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    } catch {
      return null;
    }
  }
  if (token.length !== 32) return null;
  const relay = String(udmux.Address).split(".").map(Number);
  const machine = String(joinScript.MachineAddress).split(".").map(Number);
  const octets = (list) => list.length === 4 && list.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  if (!octets(relay) || !octets(machine)) return null;
  relay[3] += 1;
  if (relay[3] > 255) return null;
  const hex = (list) => list.map((n) => n.toString(16).padStart(2, "0")).join("");
  return `${token}-${hex(machine)}-${Number(joinScript.NetStackPort).toString(16)}.${hex(relay)}.qdmux.roblox.com`;
}

function withGameFqdn(body) {
  try {
    const json = JSON.parse(new TextDecoder().decode(body));
    if (!json?.joinScript || json.joinScript.gameFqdn) return body;
    const fqdn = qdmuxFqdn(json.joinScript);
    if (!fqdn) return body;
    json.joinScript.gameFqdn = fqdn;
    return new TextEncoder().encode(JSON.stringify(json)).buffer;
  } catch {
    return body;
  }
}

// roblox.com's Join on a server or a friend names one server (game instance).
// The engine always asks gamejoin for any server of the place; for that
// place's first join (not a teleport), ask for the named one instead.
function joinNamedServer(target, body) {
  if (!JOIN_SERVER || target.pathname !== "/v1/join-game" || !body) return body;
  try {
    const request = JSON.parse(new TextDecoder().decode(body));
    if (String(request.placeId) !== JOIN_SERVER.placeId || request.isTeleport) return body;
    target.pathname = "/v1/join-game-instance";
    return new TextEncoder().encode(JSON.stringify({ ...request, gameId: JOIN_SERVER.serverId })).buffer;
  } catch {
    return body;
  }
}

async function upstream({ url, method, headers, body }) {
  const target = new URL(url);
  const out = new Map();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (!DROP_REQUEST.has(key) && !key.startsWith("sec-")) out.set(key, value);
  }
  const roblox = ROBLOX_HOST.test(target.hostname);
  const gameJoin = roblox && target.hostname === "gamejoin.roblox.com" && method === "POST";
  out.set("origin", roblox ? "https://www.roblox.com" : target.origin);
  out.set("referer", roblox ? "https://www.roblox.com/" : `${target.origin}/`);
  if (gameJoin) {
    out.set("rbx-user-agent", "Roblox/Darwin");
    body = joinNamedServer(target, body);
  } else if (roblox && out.has("rbx-user-agent")) {
    out.set("rbx-user-agent", nativeUserAgent(out.get("rbx-user-agent")));
  }
  const cookies = cookieHeader(target);
  if (cookies) out.set("cookie", cookies);

  const epoxy = await transport;
  let timer;
  const response = await Promise.race([
    epoxy.request(target, method, body && body.byteLength ? body : null, [...out], undefined),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer from ${target.hostname} through the Wisp server ${WISP} in ${REQUEST_TIMEOUT_MS / 1000}s`)),
        REQUEST_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  // Keep large CDN assets streaming across the page/service-worker bridge.
  // Only the small game-join JSON needs buffering because we rewrite gameFqdn.
  let data = response.body;
  if (gameJoin && response.status === 200) {
    data = withGameFqdn(await new Response(data).arrayBuffer());
  }

  let jar = null;
  const kept = [];
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    if (key === "set-cookie") {
      const cookie = parseSetCookie(target, value);
      if (cookie) jar = putCookie(jar ?? readJar(), cookie);
    } else if (key === "location") {
      kept.push([key, new URL(value, target).href]);
    } else if (!DROP_RESPONSE.has(key)) {
      kept.push([key, value]);
    }
  }
  if (jar) writeJar(jar);

  return { status: response.status, statusText: response.statusText, headers: kept, body: data };
}

navigator.serviceWorker.addEventListener("message", async (event) => {
  const message = event.data;
  if (message?.type !== "blox-fetch") return;
  const [port] = event.ports;
  try {
    const result = await upstream(message);
    if (result.body instanceof ReadableStream) {
      try {
        port.postMessage({ ok: true, ...result }, [result.body]);
      } catch (error) {
        // Older browsers may not support transferable streams. Fall back to
        // buffering only on those clients rather than breaking the request.
        const body = await new Response(result.body).arrayBuffer();
        port.postMessage({ ok: true, ...result, body }, [body]);
      }
    } else if (result.body) {
      port.postMessage({ ok: true, ...result }, [result.body]);
    } else {
      port.postMessage({ ok: true, ...result });
    }
  } catch (error) {
    console.error("[blox] relay failed:", message.method, message.url, error);
    port.postMessage({ ok: false, error: String(error?.message || error) });
  }
});
navigator.serviceWorker.startMessages();

// ---- Session ------------------------------------------------------------------

async function sessionAccepted() {
  const result = await upstream({ url: SESSION_CHECK, method: "GET", headers: [], body: null });
  return result.status === 200;
}

// A Scramjet 2 browser on this origin (its controller) keeps its cookie jar in
// IndexedDB, so signing in to roblox.com there leaves .ROBLOSECURITY where
// this page can read it. Never creates the database when it is missing.
function proxySession() {
  return new Promise((resolve) => {
    const open = indexedDB.open("__scramjet_controller");
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const finish = (value) => {
        db.close();
        resolve(value);
      };
      try {
        const get = db.transaction("state", "readonly").objectStore("state").get("cookies");
        get.onsuccess = () => finish(sessionFromDump(get.result?.cookies));
        get.onerror = () => finish(null);
      } catch {
        finish(null);
      }
    };
  });
}

// The controller stores CookieJar.dump(): JSON of { [key]: { name, value, domain, … } }.
function sessionFromDump(dump) {
  if (typeof dump !== "string") return null;
  let cookies;
  try {
    cookies = JSON.parse(dump);
  } catch {
    return null;
  }
  for (const cookie of Object.values(cookies ?? {})) {
    if (cookie?.name !== SESSION || typeof cookie.value !== "string" || !cookie.value) continue;
    if (/^\.?(?:[^.]+\.)*roblox\.com$/i.test(String(cookie.domain))) return cookie.value;
  }
  return null;
}

// Puts a candidate session in the jar and keeps it only if Roblox accepts it.
async function trySession(value, manual) {
  storeSession(value, manual);
  if (await sessionAccepted()) return true;
  forgetSession();
  return false;
}

// Joining needs a signed-in account (gamejoin answers 524 "Not authorized"
// otherwise), so this runs before the engine starts and only then.
function askForSession(expired) {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "session";
    shade.innerHTML = `
      <section aria-labelledby="session-title">
        <h1 id="session-title"></h1>
        <p>Sign in using Roblox's official website. WEBBlox never asks for your Roblox password or session cookie.</p>
        <p>Because this page runs on localhost, a sign-in in another tab cannot automatically be shared with it. A supported proxy-browser sign-in can be detected here.</p>
        <p class="error" role="status" aria-live="polite"></p>
        <div class="actions">
          <button type="button" class="secondary">Back</button>
          <button type="button" class="open-login">Open Roblox login</button>
          <button type="button" class="retry">Retry</button>
        </div>
      </section>`;
    const panel = shade.querySelector("section");
    const error = panel.querySelector(".error");
    const [back, open, retry] = panel.querySelectorAll("button");
    panel.querySelector("h1").textContent = expired ? "Your Roblox session expired" : "Sign in to Roblox";
    back.addEventListener("click", () => location.assign(ROOT.href));
    open.addEventListener("click", () => {
      window.open("https://www.roblox.com/login", "_blank", "noopener,noreferrer");
      error.textContent = "Roblox login opened in a new tab. Sign-in there does not automatically transfer to localhost.";
    });
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      error.textContent = "Checking for a supported proxy-browser session…";
      try {
        const value = await proxySession();
        if (value && await trySession(value, false)) {
          shade.remove();
          resolve();
          return;
        }
        error.textContent = "No shared Roblox session found. A same-origin proxy-browser login integration is required for game access.";
      } catch (err) {
        error.textContent = `Couldn't check the session: ${err.message || err}`;
      } finally {
        retry.disabled = false;
      }
    });
    document.body.append(shade);
  });
}

// Signing in on roblox.com in the Scramjet browser is the usual way in, so that
// session wins (an account switched there follows here), unless one was
// pasted here on purpose. The other is the fallback.
async function ensureSession() {
  const saved = savedSession();
  const manual = localStorage.getItem(MANUAL_KEY) === "1";
  const proxied = await proxySession();
  const order = manual ? [saved, proxied] : [proxied, saved];
  for (const value of new Set(order.filter(Boolean))) {
    if (await trySession(value, value === saved && manual)) return;
  }
  return askForSession(saved !== null);
}

// ---- Launcher -----------------------------------------------------------------

const GAME_LINK = /roblox\.com\/(?:[a-z]{2}\/)?games\/([1-9]\d{0,18})/i;

function placeFromInput(text) {
  const value = text.trim();
  if (/^[1-9]\d{0,18}$/.test(value)) return value;
  return GAME_LINK.exec(value)?.[1] ?? null;
}

async function robloxJson(url) {
  const result = await upstream({ url, method: "GET", headers: [["accept", "application/json"]], body: null });
  // Roblox limits requests per IP, and the IP it sees is the Wisp server's.
  if (result.status === 429) throw new Error(`Roblox is rate-limiting the Wisp server (${WISP}). Try again in a minute, or open this page with ?wisp=<another server>.`);
  if (result.status !== 200) throw new Error(`Roblox answered HTTP ${result.status}`);
  // Upstream responses are streamed to avoid buffering large CDN assets.
  // Search/API JSON is small, so consume its stream before TextDecoder.
  const bytes = result.body instanceof ReadableStream
    ? await new Response(result.body).arrayBuffer()
    : result.body;
  if (!bytes) throw new Error("Roblox returned an empty response body");
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function searchGames(query) {
  const search = await robloxJson(
    `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(query)}&sessionId=${crypto.randomUUID()}&pageType=all`,
  );
  const games = (search.searchResults ?? [])
    .filter((group) => group.contentGroupType === "Game")
    .flatMap((group) => group.contents ?? [])
    .filter((game) => game.rootPlaceId && game.universeId)
    .slice(0, 30);
  if (!games.length) return [];
  const icons = await robloxJson(
    `https://thumbnails.roblox.com/v1/games/icons?universeIds=${games.map((game) => game.universeId).join(",")}&size=150x150&format=Webp&isCircular=false`,
  ).catch(() => ({ data: [] }));
  const iconOf = new Map((icons.data ?? []).map((icon) => [icon.targetId, icon.imageUrl]));
  return games.map((game) => ({
    placeId: String(game.rootPlaceId),
    name: game.name,
    creator: game.creatorName,
    players: game.playerCount,
    icon: iconOf.get(game.universeId),
  }));
}

function play(placeId) {
  const url = new URL("index.html", ROOT);
  url.searchParams.set("placeId", placeId);
  location.assign(url);
}

function gameItem(game) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  const icon = document.createElement("img");
  icon.alt = "";
  icon.loading = "lazy";
  if (game.icon) icon.src = game.icon;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = game.name;
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = [game.creator, Number.isFinite(game.players) ? `${game.players.toLocaleString()} playing` : ""].filter(Boolean).join(" · ");
  button.append(icon, name, meta);
  button.addEventListener("click", () => play(game.placeId));
  item.append(button);
  return item;
}

function showLauncher() {
  document.getElementById("loading-overlay").hidden = true;
  const launcher = document.createElement("main");
  launcher.className = "launcher";
  const launcherStyle = document.createElement("style");
  launcherStyle.textContent = `
    .launcher-tabs{display:flex;gap:8px;margin:0 0 16px}
    .launcher-tabs .tab{border:1px solid #3b4658;border-radius:9px;padding:10px 15px;background:#202936;color:#dce6f5;font:600 14px system-ui}
    .launcher-tabs .tab.active{background:#315b91;border-color:#568bd0;color:white}
    .rustudio-launch{margin:0 0 16px;font:13px/1.5 system-ui;color:#aebbd0}
    .rustudio-launch a{display:inline-block;margin-right:8px;padding:9px 13px;border-radius:9px;background:#315b91;color:#fff;text-decoration:none;font-weight:650}
    .launcher-panel[hidden]{display:none}
    .offline-note{color:#aebbd0;font:13px/1.5 system-ui;max-width:720px}
    .offline-captures details{margin-top:10px}
    .offline-captures a{color:#9bc5ff;overflow-wrap:anywhere}
    .offline-captures .meta{display:block;color:#aebbd0;font-size:12px;margin-top:4px}
    .refresh-offline{margin-top:12px;padding:9px 13px}
    .rbxl-upload{display:grid;gap:9px;margin:14px 0;padding:14px;border:1px solid #3b4658;border-radius:12px}
    .rbxl-upload input{max-width:100%;color:#dce6f5}
    .rbxl-upload .rbxl-status{font-size:13px;color:#b7c6da;overflow-wrap:anywhere}
    .rbxl-place{padding:12px 0;border-bottom:1px solid #344052}
    .rbxl-place button{margin-top:8px}
  `;
  document.head.append(launcherStyle);
  launcher.innerHTML = `
    <nav class="launcher-tabs" aria-label="WEBBlox sections">
      <button type="button" class="tab active" data-tab="search" aria-selected="true">Search games</button>
      <button type="button" class="tab" data-tab="offline" aria-selected="false">Offline</button>
    </nav>
    <p class="rustudio-launch"><a href="http://127.0.0.1:8088/?max_tex=4096" target="_blank" rel="noopener noreferrer">Open WEBBlox Studio (made with RUSTUDIO)</a> <span>Opens the local playable runtime with the mobile texture-limit fix.</span></p>
    <section class="launcher-panel" data-panel="search">
      <form role="search">
        <input type="search" placeholder="Search games or paste a game link" aria-label="Search games or paste a game link" autocomplete="off" spellcheck="false">
        <button type="submit">Search</button>
      </form>
      <p class="launcher-status" role="status"></p>
      <ul class="launcher-games"></ul>
    </section>
    <section class="launcher-panel" data-panel="offline" hidden>
      <section class="rbxl-upload">
        <strong>Import an RBXL place file</strong>
        <input class="rbxl-file" type="file" accept=".rbxl,application/octet-stream">
        <button type="button" class="rbxl-upload-button">Split and save to this repo</button>
        <p class="rbxl-status" role="status">Files are split into chunks smaller than 95 MiB under webblox/place-parts/.</p>
      </section>
      <strong>Saved place files</strong>
      <ul class="launcher-games rbxl-places"></ul>
      <p class="offline-note">RBXL parts are stored in the local WEBBlox repository. The browser gameplay runtime is not integrated yet; saved places can be reassembled as original .rbxl files.</p>
      <hr>
      <p class="launcher-status offline-status" role="status">Reading local captures…</p>
      <ul class="launcher-games offline-captures"></ul>
      <p class="offline-note">Observed asset captures are separate from complete place files.</p>
      <button type="button" class="refresh-offline">Refresh</button>
    </section>`;
  const form = launcher.querySelector("form");
  const input = launcher.querySelector('input[type="search"]');
  const status = launcher.querySelector(".launcher-panel[data-panel='search'] .launcher-status");
  const list = launcher.querySelector(".launcher-panel[data-panel='search'] .launcher-games");
  const offlineStatus = launcher.querySelector(".offline-status");
  const offlineList = launcher.querySelector(".offline-captures");
  const rbxlFile = launcher.querySelector(".rbxl-file");
  const rbxlStatus = launcher.querySelector(".rbxl-status");
  const rbxlPlaces = launcher.querySelector(".rbxl-places");
  let search = 0;
  const RBXL_PART_BYTES = 90 * 1024 * 1024;
  async function loadSavedPlaces() {
    rbxlPlaces.replaceChildren();
    try {
      const response = await fetch("/api/rbxl", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const places = await response.json();
      for (const place of places) {
        const item = document.createElement("li");
        item.className = "rbxl-place";
        const title = document.createElement("strong");
        title.textContent = place.name;
        const meta = document.createElement("span");
        meta.className = "meta";
        meta.textContent = `${(place.size / 1048576).toFixed(1)} MiB · ${place.parts} part(s) · ${new Date(place.uploadedAt).toLocaleString()}`;
        const download = document.createElement("button");
        download.type = "button";
        download.textContent = "Reassemble RBXL";
        download.addEventListener("click", async () => {
          download.disabled = true;
          rbxlStatus.textContent = "Reassembling original place file…";
          try {
            const chunks = [];
            for (let i = 0; i < place.parts; i++) {
              const part = await fetch(`/api/rbxl/${place.id}/${i}`, { cache: "no-store" });
              if (!part.ok) {
                let reason = `HTTP ${part.status}`;
                try { reason = (await part.json()).error || reason; } catch {}
                throw new Error(`Part ${i + 1}/${place.parts}: ${reason}`);
              }
              const chunk = await part.blob();
              if (!chunk.size) throw new Error(`Part ${i + 1} is empty.`);
              chunks.push(chunk);
            }
            const blob = new Blob(chunks, { type: "application/octet-stream" });
            if (blob.size !== place.size) throw new Error(`Reassembled size mismatch: ${blob.size} of ${place.size} bytes.`);
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url; a.download = place.name; a.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
            rbxlStatus.textContent = "Original RBXL reassembled.";
          } catch (error) {
            rbxlStatus.textContent = `Reassembly failed: ${error.message || error}`;
          } finally { download.disabled = false; }
        });
        item.append(title, meta, download);
        rbxlPlaces.append(item);
      }
      if (!places.length) rbxlPlaces.textContent = "No RBXL files uploaded yet.";
    } catch (error) { rbxlStatus.textContent = `Could not list RBXL files: ${error.message || error}`; }
  }
  launcher.querySelector(".rbxl-upload-button").addEventListener("click", async () => {
    const file = rbxlFile.files?.[0];
    if (!file) { rbxlStatus.textContent = "Choose an .rbxl file first."; return; }
    if (!file.name.toLowerCase().endsWith(".rbxl")) { rbxlStatus.textContent = "Choose a .rbxl file."; return; }
    const parts = Math.ceil(file.size / RBXL_PART_BYTES);
    const button = launcher.querySelector(".rbxl-upload-button");
    button.disabled = true;
    let id = null;
    try {
      rbxlStatus.textContent = `Preparing ${parts} part(s)…`;
      const created = await fetch("/api/rbxl", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: file.name, size: file.size, parts, partBytes: RBXL_PART_BYTES })
      });
      if (!created.ok) throw new Error((await created.json()).error || `HTTP ${created.status}`);
      id = (await created.json()).id;
      for (let i = 0; i < parts; i++) {
        const chunk = file.slice(i * RBXL_PART_BYTES, Math.min(file.size, (i + 1) * RBXL_PART_BYTES));
        rbxlStatus.textContent = `Uploading part ${i + 1}/${parts} (${(chunk.size / 1048576).toFixed(1)} MiB)…`;
        const uploaded = await fetch(`/api/rbxl/${id}/${i}`, { method: "PUT", body: chunk });
        if (!uploaded.ok) throw new Error((await uploaded.json()).error || `Part ${i + 1} failed: HTTP ${uploaded.status}`);
      }
      rbxlStatus.textContent = `Saved ${file.name} as ${parts} repo part(s).`;
      await loadSavedPlaces();
    } catch (error) {
      rbxlStatus.textContent = `Upload failed${id ? ` (partial upload ${id})` : ""}: ${error.message || error}`;
    } finally { button.disabled = false; }
  });
  async function loadOfflineCaptures() {
    offlineStatus.textContent = "Reading local captures…";
    offlineList.replaceChildren();
    try {
      const response = await fetch("/api/offline-captures", { cache: "no-store" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const captures = await response.json();
      if (!captures.length) {
        offlineStatus.textContent = "No captured games yet. Join your target game and approve asset capture first.";
        return;
      }
      offlineStatus.textContent = `${captures.length} local capture session(s)`;
      for (const capture of captures) {
        const item = document.createElement("li");
        const heading = document.createElement("strong");
        heading.textContent = `Place ${capture.placeId}`;
        const detail = document.createElement("span");
        detail.className = "meta";
        detail.textContent = `${capture.assetCount} asset file(s) · ${new Date(capture.startedAt).toLocaleString()}`;
        const files = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = "Read captured files";
        const fileList = document.createElement("ul");
        for (const asset of capture.assets) {
          const row = document.createElement("li");
          const link = document.createElement("a");
          link.href = asset.url;
          link.textContent = `${asset.key.slice(0, 12)}… · ${asset.contentType} · ${asset.bytes.toLocaleString()} bytes`;
          link.download = "";
          row.append(link);
          fileList.append(row);
        }
        files.append(summary, fileList);
        item.append(heading, detail, files);
        offlineList.append(item);
      }
    } catch (error) {
      offlineStatus.textContent = `Couldn't read local captures: ${error.message || error}`;
    }
  }
  launcher.querySelectorAll(".launcher-tabs .tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      const selected = tab.dataset.tab;
      launcher.querySelectorAll(".launcher-tabs .tab").forEach((button) => {
        const active = button === tab;
        button.classList.toggle("active", active);
        button.setAttribute("aria-selected", String(active));
      });
      launcher.querySelectorAll(".launcher-panel").forEach((panel) => {
        panel.hidden = panel.dataset.panel !== selected;
      });
      if (selected === "offline") loadOfflineCaptures();
    });
  });
  launcher.querySelector(".refresh-offline").addEventListener("click", () => { loadOfflineCaptures(); loadSavedPlaces(); });
  loadSavedPlaces();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const place = placeFromInput(input.value);
    if (place) return play(place);
    const query = input.value.trim();
    if (!query) return;
    const current = ++search;
    status.textContent = "Searching…";
    list.replaceChildren();
    try {
      const games = await searchGames(query);
      if (current !== search) return;
      status.textContent = games.length ? "" : "No games found.";
      list.replaceChildren(...games.map(gameItem));
    } catch (error) {
      if (current === search) status.textContent = `Search failed: ${error.message || error}`;
    }
  });
  document.body.append(launcher);
  input.focus();
}

// ---- Boot ---------------------------------------------------------------------

async function controlled() {
  if (!("serviceWorker" in navigator)) throw new Error("This browser has no service worker support.");
  await navigator.serviceWorker.register(new URL("sw.js", ROOT), { scope: ROOT.pathname });
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  // First visit: the worker claims this page once it activates.
  await new Promise((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
    setTimeout(resolve, 3000);
  });
  if (!navigator.serviceWorker.controller) throw new Error("The service worker did not take control of this page. Reload to try again.");
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.body.append(script);
  });
}

// Browser-side enhancements applied before the official WebClient starts.
function installRuntimeEnhancements() {
  const style = document.createElement("style");
  style.textContent = [
    "html, body { width:100%; height:100%; margin:0; overflow:hidden; }",
    "canvas { max-width:100vw; max-height:100vh; }",
    "#webblox-fullscreen { position:fixed; z-index:2147483647; right:12px; top:12px; padding:9px 13px; border:1px solid #777; border-radius:8px; color:white; background:#20242b; font:14px system-ui; opacity:.82; }"
  ].join("\n");
  document.head.append(style);
  const button = document.createElement("button");
  button.id = "webblox-fullscreen";
  button.type = "button";
  button.textContent = "Fullscreen";
  button.addEventListener("click", async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else await document.exitFullscreen();
    } catch (error) { console.warn("[blox] fullscreen unavailable:", error); }
  });
  document.body.append(button);
  document.addEventListener("fullscreenchange", () => {
    button.textContent = document.fullscreenElement ? "Exit fullscreen" : "Fullscreen";
  });
  const canvas = document.getElementById("canvas");
  // Preserve the display's full native pixel density. Performance work must
  // happen in scheduling, caching and runtime behavior, never by shrinking
  // the drawing buffer or silently reducing the user's resolution.
  const renderDpr = Math.max(1, window.devicePixelRatio || 1);
  let lastWidth = 0;
  let lastHeight = 0;
  const resizeCanvas = () => {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width * renderDpr));
    const height = Math.max(1, Math.round(rect.height * renderDpr));
    if (width === lastWidth && height === lastHeight) return;
    lastWidth = width;
    lastHeight = height;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
  };
  const canvasObserver = new ResizeObserver(resizeCanvas);
  canvasObserver.observe(canvas);
  window.addEventListener("resize", resizeCanvas, { passive: true });
  window.visualViewport?.addEventListener("resize", resizeCanvas, { passive: true });
  resizeCanvas();

  window.__WEBBLOX_CAPABILITIES__ = {
    webgpuAvailable: !!navigator.gpu,
    webgpuAdapter: false,
    sharedMemoryAvailable: window.crossOriginIsolated && typeof SharedArrayBuffer !== "undefined",
    hardwareConcurrency: navigator.hardwareConcurrency || 1,
    devicePixelRatio: renderDpr,
    screenWidth: window.screen?.width || window.innerWidth,
    screenHeight: window.screen?.height || window.innerHeight,
    canvasWidth: canvas.width,
    canvasHeight: canvas.height
  };
  // Probe a real adapter before the official runtime boots. The engine can
  // select its WebGPU path when its own runtime supports it.
  if (navigator.gpu) {
    navigator.gpu.requestAdapter().then(adapter => {
      window.__WEBBLOX_GPU_ADAPTER__ = adapter;
      window.__WEBBLOX_CAPABILITIES__.webgpuAdapter = !!adapter;
      if (adapter) console.info("[blox] WebGPU adapter ready:", adapter.info || adapter.limits);
      else console.warn("[blox] WebGPU is exposed but no adapter was granted.");
    }).catch(error => console.warn("[blox] WebGPU adapter unavailable:", error));
  }
  console.info("[blox] runtime capabilities:", window.__WEBBLOX_CAPABILITIES__);
}

async function loadRuntimeReport() {
  try {
    const response = await fetch(`${ENGINE_BASE}/runtime-capabilities.json`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const report = await response.json();
    window.__WEBBLOX_RUNTIME_REPORT__ = report;
    console.info("[blox] downloaded-client runtime report:", report);
    if (!report.pthreadSupportDetected) {
      console.warn("[blox] this Roblox WebClient build has no detected pthread runtime; multiple CPU cores cannot be enabled by a host-page setting.");
    }
    if (!report.webgpuRuntimeDetected) {
      console.warn("[blox] no WebGPU runtime marker found in this WebClient build; navigator.gpu alone does not switch the renderer.");
    }
    return report;
  } catch (error) {
    console.warn("[blox] runtime report unavailable; run the WebClient fetch script again:", error);
    return null;
  }
}

// Roblox does not send the original .rbxl file when a browser client joins.
// This opt-in capture saves asset responses observed during the online session.
function askForAssetCapture(placeId) {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "session";
    shade.innerHTML = `
      <section aria-labelledby="capture-title">
        <h1 id="capture-title">Capture your game's assets?</h1>
        <p>WEBBlox will save avatar data and asset files Roblox sends while this game loads.</p>
        <p><strong>This does not download the .rbxl map or make the experience playable offline.</strong></p>
        <p class="error" role="status" aria-live="polite"></p>
        <div class="actions">
          <button type="button" class="secondary">Cancel</button>
          <button type="button" class="capture-start">Tap to capture and join</button>
        </div>
      </section>`;
    const panel = shade.querySelector("section");
    const error = panel.querySelector(".error");
    const [cancel, start] = panel.querySelectorAll("button");
    cancel.addEventListener("click", () => { shade.remove(); location.assign(ROOT.href); });
    start.addEventListener("click", async () => {
      start.disabled = true;
      error.textContent = "Preparing local capture folder…";
      const captureId = crypto.randomUUID().replace(/-/g, "");
      try {
        const response = await fetch(`/api/offline-captures/${placeId}/${captureId}`, { method: "POST" });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || `HTTP ${response.status}`);
        const worker = navigator.serviceWorker.controller;
        if (!worker) throw new Error("Capture worker is not ready; reload and try again.");
        worker.postMessage({ type: "blox-capture-start", placeId, captureId });
        window.addEventListener("pagehide", () => {
          worker.postMessage({ type: "blox-capture-stop", captureId });
        }, { once: true });
        shade.remove();
        resolve();
      } catch (err) {
        error.textContent = `Capture could not start: ${err.message || err}`;
        start.disabled = false;
      }
    });
    document.body.append(shade);
  });
}

async function boot() {
  if (!window.crossOriginIsolated) {
    throw new Error("This page is not cross-origin isolated, so the engine cannot use shared memory.");
  }
  say("Connecting…");
  await controlled();
  const placeId = new URLSearchParams(location.search).get("placeId");
  // The launcher is local UI; don't make it wait for a remote Wisp socket.
  // Search opens the transport on demand, while game joins connect below.
  if (!placeId || !/^[1-9]\d{0,18}$/.test(placeId)) return showLauncher();
  await transport;
  if (placeId === "94794449272305") await askForAssetCapture(placeId);
  say("Checking your Roblox session…");
  await ensureSession();
  say("Starting…");
  installRuntimeEnhancements();
  await loadRuntimeReport();
  // What Roblox's WasmLoader.js leaves behind for WasmPlayer.js. channel null
  // keeps the engine on the production flags and channel.
  window.__wasmLoaderContext = { engineBase: ENGINE_BASE, channel: null, server: "prod" };
  await loadScript(`${ENGINE_BASE}/WasmPlayer.js`);
}

boot().catch((error) => {
  console.error("[blox]", error);
  say(error.message || String(error));
});
