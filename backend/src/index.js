// Emotes Downloader backend (Cloudflare Worker).
//
// Holds the public bot's token and the OAuth client secret, so they never ship inside the app.
// Rules this file must keep:
//   * The browser / desktop app never gets the bot's own server list. /api/guilds only returns the
//     logged-in user's servers, split into "ready" (bot in + user can add emojis) and "invite"
//     (bot not in + user can add bots).
//   * Every action on a server re-checks, live and with the bot, that this user is in that server and
//     has the permission. A guild_id from the client is never trusted on its own.
//   * Session tokens are only stored hashed; Discord tokens only encrypted.

import PAGE from "./web/index.html";
import CSS from "./web/style.css";
import CLIENT_JS from "./web/app.client.js";
import ICON from "./web/icon.png";
import JSZIP_JS from "./web/vendor/jszip.min.js";
import { Buffer } from "node:buffer";
import { pieceGrid, pieceNames, cutWithImages, shrinkWithImages, squareWithImages, cfFit, cleanFit, FIT_LABELS, STICKER_STEPS } from "./pieces.js";
import { botBio } from "./profile.js";
import { AuditQueue, pollAuditLogs } from "./audit.js";
import {
  getSettings, cleanSettings, saveSettings, commandBlock, channelPerms, signExport, exportQuery, verifyExport,
  exportFiles, proxyTarget, safeFileName, EXPORT_MINUTES, TEXT_CHANNEL_TYPES, COMMAND_CHANNEL_TYPES,
} from "./guildcfg.js";

const ADMIN = 1n << 3n;
const MANAGE_GUILD = 1n << 5n;
const VIEW_AUDIT_LOG = 1n << 7n;
const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const EMBED_LINKS = 1n << 14n;
const MANAGE_EXPR = 1n << 30n;
const CREATE_EXPR = 1n << 43n;
const CAN_UPLOAD = ADMIN | MANAGE_EXPR | CREATE_EXPR;
const CAN_MANAGE = ADMIN | MANAGE_EXPR;          // rename / delete, and /emote zip + /sticker zip
const CAN_INVITE = ADMIN | MANAGE_GUILD;
const CAN_SETTINGS = ADMIN | MANAGE_GUILD;       // the dashboard's Settings page
// What the bot asks for when invited: emojis & stickers, plus reading the audit log and posting the change log.
const BOT_PERMS = MANAGE_EXPR | CREATE_EXPR | VIEW_AUDIT_LOG | VIEW_CHANNEL | SEND_MESSAGES | EMBED_LINKS;
const NEED_TEXT = new Map([
  [CAN_MANAGE, "You need the “Manage Expressions” permission in this server."],
  [CAN_UPLOAD, "You need the “Manage Expressions” or “Create Expressions” permission in this server."],
  [CAN_SETTINGS, "You need the “Manage Server” permission in this server to change its settings."],
]);

const EMOJI_LIMITS = [50, 100, 150, 250];
const STICKER_LIMITS = [5, 15, 30, 60];
const MAX_EMOJI = 256 * 1024;
const MAX_STICKER = 512 * 1024;
const UPLOADS_PER_HOUR = 200;
const EXPORT_CACHE_SECONDS = 300;      // a server's emote / sticker list for ZIPs is reused for 5 minutes
const SESSION_DAYS = 30;
const APP_REDIRECT = "http://127.0.0.1:53682/callback";   // the desktop app's local login catcher (fixed)

// ---------------------------------------------------------------- small helpers

const enc = new TextEncoder();
const now = () => Date.now();

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const fail = (status, message, extra) => { throw new HttpError(status, message, extra); };

// ---------------------------------------------------------------- limits (Workers Free: 10 ms CPU, 128 MB memory)

// Largest bodies each route accepts. Read with a hard stop, so a 100 MB upload can't fill the Worker's memory
// (or burn its CPU in a regex) before any check runs.
const MAX_JSON = 32 * 1024;
const MAX_EMOJI_BODY = Math.ceil(MAX_EMOJI * 4 / 3) + 4096;    // base64 of 256 KB + the JSON around it
const MAX_STICKER_BODY = 512 * 1024 + 16 * 1024;                          // the file + form fields
const MAX_INTERACTION = 100 * 1024;
const MAX_7TV_FILE = 12 * 1024 * 1024;                                     // biggest 7TV file read into memory

// Reads a request body up to `max` bytes. Over that: 413, and the rest of the upload is never read.
async function readBody(req, max) {
  const declared = Number(req.headers.get("content-length"));
  if (declared > max) fail(413, "That request is too big.", { code: "too_big" });
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      fail(413, "That request is too big.", { code: "too_big" });
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

async function readJson(req, max = MAX_JSON) {
  const bytes = await readBody(req, max);
  let v;
  try { v = JSON.parse(new TextDecoder().decode(bytes)); } catch { fail(400, "Bad request."); }
  if (!v || typeof v !== "object" || Array.isArray(v)) fail(400, "Bad request.");
  return v;
}

async function readForm(req, max) {
  const bytes = await readBody(req, max);
  const again = new Request(req.url, { method: "POST", headers: { "content-type": req.headers.get("content-type") || "" }, body: bytes });
  return again.formData().catch(() => fail(400, "Bad request."));
}

// Workers Rate Limiting bindings (wrangler.toml [[ratelimits]], free on every plan, no KV or D1 writes).
// Anonymous routes are keyed by the connecting IP (set by Cloudflare's edge, which overwrites any value a
// client sends; X-Forwarded-For / True-Client-IP are never read). Signed-in routes are keyed by the user.
// A missing binding (local tests without one) lets the request through.
async function throttle(env, name, key) {
  const rl = env[name];
  if (!rl || typeof rl.limit !== "function") return;
  let ok = true;
  try { ok = (await rl.limit({ key: String(key).slice(0, 100) })).success; } catch { ok = true; }
  if (!ok) fail(429, "Too many requests. Please wait a minute and try again.", { code: "rate_limited", retry_after: 30 });
}
const clientIp = (req) => req.headers.get("cf-connecting-ip") || "unknown";

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");   // native, fast
}

function unb64(text) {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomToken(n = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(n)));
}

async function sha256hex(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256b64url(text) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text))));
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function noStore(res) {
  const out = new Response(null, res);       // Response.redirect() headers are immutable: copy it
  out.headers.set("cache-control", "no-store");
  return out;
}

function cookies(req) {
  const out = {};
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cleanEmojiName(name, fallback = "emote") {
  let n = String(name || "").replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!n) n = fallback;
  if (n.length < 2) n += "_";
  return n.slice(0, 32);
}

const EMOJI_NAME = /^[A-Za-z0-9_]{2,32}$/;
const SNOWFLAKE = /^\d{15,21}$/;

// ---------------------------------------------------------------- encryption of stored Discord tokens

let _aesKey = null;
async function aesKey(env) {
  if (_aesKey) return _aesKey;
  const base = await crypto.subtle.importKey("raw", enc.encode(env.DISCORD_CLIENT_SECRET), "HKDF", false, ["deriveKey"]);
  _aesKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("emotes-downloader"), info: enc.encode("token-encryption-v1") },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  return _aesKey;
}

async function seal(env, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(env), enc.encode(text)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

async function unseal(env, sealed) {
  const raw = unb64(sealed);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, await aesKey(env), raw.subarray(12));
  return new TextDecoder().decode(pt);
}

// ---------------------------------------------------------------- Discord API

async function discord(env, method, path, opts = {}) {
  const headers = { "User-Agent": "DiscordBot (https://github.com/ISdook/emotes-downloader, 2)" };
  if (opts.bot) headers.Authorization = `Bot ${env.DISCORD_BOT_TOKEN}`;
  else if (opts.bearer) headers.Authorization = `Bearer ${opts.bearer}`;
  if (opts.reason) headers["X-Audit-Log-Reason"] = encodeURIComponent(opts.reason).slice(0, 500);
  let body;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opts.form).toString();
  } else if (opts.formData) {
    body = opts.formData;
  }
  const url = path.startsWith("http") ? path : (env.DISCORD_API || "https://discord.com/api/v10") + path;
  for (let attempt = 0; ; attempt++) {
    // A dropped connection (fetch or reading the answer throws) used to become a 500 "something went wrong
    // on our side". It's Discord's side: say so. Not retried, because an upload may have worked anyway.
    let r, text;
    try {
      r = await fetch(url, { method, headers, body });
      text = await r.text();
    } catch {
      return { status: 502, data: { message: "Couldn't reach Discord (the connection dropped). Please try again in a moment."
        + (method === "POST" ? " If you were adding something, check the server first: it may have been added anyway." : ""), code: "network" } };
    }
    let data = null;
    // Not JSON (an HTML error page from a proxy): never show the page itself to people.
    try { data = text ? JSON.parse(text) : null; } catch { data = { message: `Discord answered ${r.status}. Please try again in a moment.` }; }
    if (r.status === 429) {
      const wait = Number((data && data.retry_after) || r.headers.get("retry-after") || 1);
      if (wait <= 2 && attempt < 2 && !opts.formData) {          // short waits: just wait here
        await new Promise((res) => setTimeout(res, wait * 1000 + 200));
        continue;
      }
      return { status: 429, data: { message: "Discord asked to slow down.", retry_after: wait, code: 0 } };
    }
    return { status: r.status, data };
  }
}

const DISCORD_ERRORS = {
  10004: "The bot isn't in this server anymore.",
  10014: "That emoji doesn't exist anymore.",
  30008: "No free emoji slots left in this server.",
  30039: "No free sticker slots left in this server.",
  50001: "The bot can't see this server. Invite it again.",
  50013: "The bot is missing the “Manage Expressions” permission in this server.",
  50035: "Discord didn't accept this. Check the name (2–32 letters, numbers or _) and the file.",
  50045: "The file is too big for Discord.",
  50138: "Discord couldn't resize this image. Make it smaller first.",
};

function discordError(r) {
  const code = (r.data && r.data.code) || 0;
  const msg = DISCORD_ERRORS[code] || (r.data && r.data.message) || `Discord answered ${r.status}.`;
  const status = r.status === 429 ? 429 : r.status >= 500 ? 502 : r.status === 401 ? 502 : r.status;
  return new HttpError(status, msg, { code, retry_after: r.data && r.data.retry_after });
}

// Small shared caches (per Worker instance, plus the edge cache for a few seconds).
// The edge cache (caches.default) does nothing on *.workers.dev ("no impact" says Cloudflare's docs), so a
// small in-memory layer sits in front of it: the Worker instance remembers answers for `ttl` seconds. That is
// what keeps /api/stats, the server lists and the 7TV search from calling Discord / 7TV on every request.
// Never used for anything that decides who may do what (permissions are always read live).
const MEM = new Map();
const MEM_MAX = 200;                       // entries
const MEM_MAX_BYTES = 8 * 1024 * 1024;     // all entries together (the Worker has 128 MB in total)
const MEM_MAX_ENTRY = 512 * 1024;          // one entry bigger than this is not kept at all
let memBytes = 0;

function memDrop(key) {
  const old = MEM.get(key);
  if (old) { memBytes -= old.size; MEM.delete(key); }
}

// Keys name what they hold (guild-<id>, user-guilds-<userId>, export-<type>-<guild>, 7tv-…), so one person's
// list is never served to another. Search words are part of the key, cut at 300 characters.
async function cached(key, ttl, fn) {
  const t = now();
  const m = MEM.get(key);
  if (m && m.exp > t) return m.value;
  const req = new Request(`https://cache.emotes-downloader.internal/${key}`);
  let value;
  try {
    const hit = await caches.default.match(req);
    if (hit) value = await hit.json();
  } catch { /* no edge cache here */ }
  if (value === undefined) {
    value = await fn();
    try {
      await caches.default.put(req, new Response(JSON.stringify(value), { headers: { "cache-control": `max-age=${ttl}` } }));
    } catch { /* no edge cache here */ }
  }
  memDrop(key);
  const size = JSON.stringify(value).length * 2;          // about 2 bytes per character in memory
  if (size <= MEM_MAX_ENTRY) {
    MEM.set(key, { exp: t + ttl * 1000, value, size });
    memBytes += size;
    while (MEM.size > MEM_MAX || memBytes > MEM_MAX_BYTES) memDrop(MEM.keys().next().value);   // oldest first
  }
  return value;
}

async function forgetCache(key) {
  memDrop(key);
  try { await caches.default.delete(new Request(`https://cache.emotes-downloader.internal/${key}`)); } catch { /* none */ }
}

// IDs of the servers the bot is in. Server-side only, never sent to anyone.
async function botGuildIds(env) {
  return cached("bot-guilds", 60, async () => {
    const ids = [];
    let after = "";
    for (let i = 0; i < 40; i++) {              // stays under the 50-subrequest limit
      const r = await discord(env, "GET", `/users/@me/guilds?limit=200${after ? `&after=${after}` : ""}`, { bot: true });
      if (r.status !== 200) throw discordError(r);
      ids.push(...r.data.map((g) => g.id));
      if (r.data.length < 200) break;
      after = r.data[r.data.length - 1].id;
    }
    return ids;
  });
}

// How many servers the bot is in (just the number; Discord keeps it up to date).
async function serverCount(env) {
  return cached("server-count", 60, async () => {
    const r = await discord(env, "GET", "/applications/@me", { bot: true });
    if (r.status !== 200) throw discordError(r);
    // approximate_guild_count can lag behind (it showed 0), so count the bot's servers ourselves.
    const ids = await botGuildIds(env).catch(() => null);
    const servers = ids ? ids.length : Number(r.data.approximate_guild_count || 0);
    return { servers, description: r.data.description || "" };
  });
}

// Keeps the bot's bio up to date with the server count (cron, every 30 minutes).
async function updateBio(env) {
  await forgetCache("server-count");
  await forgetCache("bot-guilds");
  const { servers, description } = await serverCount(env);
  const bio = botBio(env.PUBLIC_URL, servers);
  if (bio === description) return;
  const r = await discord(env, "PATCH", "/applications/@me", { bot: true, json: { description: bio } });
  if (r.status !== 200) console.log("bio not updated:", r.status, JSON.stringify(r.data).slice(0, 200));
  await forgetCache("server-count");
}

function computePerms(guild, member, userId) {
  if (guild.owner_id === userId) return { perms: (1n << 53n) - 1n, owner: true };
  const roles = new Map((guild.roles || []).map((r) => [r.id, BigInt(r.permissions || "0")]));
  let p = roles.get(guild.id) || 0n;                 // @everyone
  for (const rid of member.roles || []) p |= roles.get(rid) || 0n;
  return { perms: p, owner: false };
}

// Live check with the bot: is this user in this server right now, with this permission?
async function authorize(env, guildId, userId, need) {
  if (!SNOWFLAKE.test(guildId)) fail(400, "That isn't a server ID.");
  const guild = await cached(`guild-${guildId}`, 30, async () => {
    const r = await discord(env, "GET", `/guilds/${guildId}`, { bot: true });
    if (r.status === 403 || r.status === 404) return { missing: true };
    if (r.status !== 200) throw discordError(r);
    return { id: r.data.id, name: r.data.name, icon: r.data.icon, owner_id: r.data.owner_id, roles: r.data.roles };
  });
  if (guild.missing) {
    await forgetCache(`guild-${guildId}`);        // so it works right after the bot is invited
    fail(404, "The bot isn't in this server. Invite it first.", { code: "bot_not_in" });
  }
  const m = await discord(env, "GET", `/guilds/${guildId}/members/${userId}`, { bot: true });   // live, every time
  if (m.status === 404) fail(403, "You're not in this server.", { code: "not_member" });
  if (m.status !== 200) throw discordError(m);
  const { perms } = computePerms(guild, m.data, userId);
  if (!(perms & need)) fail(403, NEED_TEXT.get(need) || "You don't have permission for this.", { code: "no_permission" });
  return { guild, perms };
}

async function guildDetails(env, guildId) {
  const r = await discord(env, "GET", `/guilds/${guildId}`, { bot: true });
  if (r.status !== 200) throw discordError(r);
  const g = r.data;
  const tier = Math.max(0, Math.min(3, Number(g.premium_tier || 0)));
  let stickers = g.stickers;
  if (!stickers) {
    const s = await discord(env, "GET", `/guilds/${guildId}/stickers`, { bot: true });
    stickers = s.status === 200 ? s.data : [];
  }
  const emojis = (g.emojis || []).map((e) => ({ id: e.id, name: e.name, animated: !!e.animated }));
  return {
    id: g.id, name: g.name, icon: g.icon, tier,
    limit: EMOJI_LIMITS[tier], sticker_limit: STICKER_LIMITS[tier],
    static: emojis.filter((e) => !e.animated).length,
    animated: emojis.filter((e) => e.animated).length,
    stickers: stickers.map((s) => ({ id: s.id, name: s.name, format: s.format_type })),
    emojis,
  };
}

function inviteUrl(env, guildId) {
  const q = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID, scope: "bot applications.commands",
    permissions: BOT_PERMS.toString(), integration_type: "0",
  });
  if (guildId) {
    q.set("guild_id", guildId);
    q.set("disable_guild_select", "true");
  }
  return `https://discord.com/oauth2/authorize?${q}`;
}

// ---------------------------------------------------------------- sessions

async function newSession(env, kind, tok, user) {
  const token = randomToken(32);
  const t = now();
  await env.DB.prepare(
    `INSERT INTO sessions (id, user_id, user_name, user_avatar, access_enc, refresh_enc, expires_at, kind, created_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(
    await sha256hex(token), user.id, user.global_name || user.username, user.avatar || null,
    await seal(env, tok.access_token), tok.refresh_token ? await seal(env, tok.refresh_token) : null,
    t + (Number(tok.expires_in || 604800) * 1000), kind, t, t).run();
  return token;
}

function sessionToken(req) {
  const auth = req.headers.get("authorization") || "";
  if (auth.startsWith("Bearer ")) return { token: auth.slice(7).trim(), cookie: false };
  const c = cookies(req).ed_session;
  return c ? { token: c, cookie: true } : null;
}

async function getSession(req, env) {
  const st = sessionToken(req);
  if (!st || st.token.length < 20 || st.token.length > 200) return null;
  const id = await sha256hex(st.token);
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE id = ?").bind(id).first();
  if (!row) return null;
  if (row.last_seen < now() - SESSION_DAYS * 864e5) {
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(id).run();
    return null;
  }
  if (row.last_seen < now() - 3600e3) {
    await env.DB.prepare("UPDATE sessions SET last_seen = ? WHERE id = ?").bind(now(), id).run();
  }
  row.viaCookie = st.cookie;
  return row;
}

async function requireSession(req, env) {
  const s = await getSession(req, env);
  if (!s) fail(401, "Please log in with Discord.", { code: "login" });
  // Browsers: state-changing requests must come from our own pages (no CSRF).
  if (s.viaCookie) {
    // A page on another site can make the browser send our cookie. Our own pages are same-origin; a browser
    // also says so itself with Sec-Fetch-Site, so a cross-site request is refused for every method.
    const site = req.headers.get("sec-fetch-site");
    if (site === "cross-site") fail(403, "Blocked: this request didn't come from the dashboard.");
    if (!["GET", "HEAD"].includes(req.method)) {
      const origin = req.headers.get("origin");
      if (origin !== publicOrigin(env, req)) fail(403, "Blocked: this request didn't come from the dashboard.");
    }
  }
  return s;
}

async function userAccessToken(env, s) {
  if (s.expires_at - now() > 60e3) return unseal(env, s.access_enc);
  if (!s.refresh_enc) return expired(env, s);
  const r = await discord(env, "POST", "/oauth2/token", {
    form: {
      client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "refresh_token", refresh_token: await unseal(env, s.refresh_enc),
    },
  });
  if (r.status !== 200) return expired(env, s);
  await env.DB.prepare("UPDATE sessions SET access_enc = ?, refresh_enc = ?, expires_at = ? WHERE id = ?").bind(
    await seal(env, r.data.access_token), r.data.refresh_token ? await seal(env, r.data.refresh_token) : s.refresh_enc,
    now() + Number(r.data.expires_in || 604800) * 1000, s.id).run();
  return r.data.access_token;
}

async function expired(env, s) {
  await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(s.id).run();
  fail(401, "Your Discord login expired. Please log in again.", { code: "login" });
}

// ---------------------------------------------------------------- login with Discord

// The address Discord sends people back to. From PUBLIC_URL, never from the request's Host, so a made-up Host
// header can't change where a login code is sent.
function publicOrigin(env, req) {
  try { return new URL(env.PUBLIC_URL).origin; } catch { return new URL(req.url).origin; }
}

function authorizeUrl(env, origin, state, switchAccount) {
  const q = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID, response_type: "code", scope: "identify guilds",
    redirect_uri: `${origin}/auth/callback`, state,
    prompt: switchAccount ? "consent" : "none",
  });
  return `https://discord.com/oauth2/authorize?${q}`;
}

async function loginWeb(req, env) {
  const url = new URL(req.url);
  const state = randomToken(24);
  await env.DB.prepare("INSERT INTO login_states (state, kind, switch, created_at) VALUES (?, 'web', ?, ?)")
    .bind(state, url.searchParams.has("switch") ? 1 : 0, now()).run();
  return new Response(null, {
    status: 302,
    headers: {
      location: authorizeUrl(env, publicOrigin(env, req), state, url.searchParams.has("switch")),
      // ties the login to this browser
      "set-cookie": `ed_state=${state}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
    },
  });
}

// Desktop app: /auth/app?state=<its state>&challenge=<base64url(sha256(verifier))>
async function loginApp(req, env) {
  const url = new URL(req.url);
  const appState = url.searchParams.get("state") || "";
  const challenge = url.searchParams.get("challenge") || "";
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(appState) || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return new Response("Bad login request. Please try again from the app.", { status: 400 });
  }
  const state = randomToken(24);
  await env.DB.prepare(
    "INSERT INTO login_states (state, kind, app_state, challenge, switch, created_at) VALUES (?, 'app', ?, ?, ?, ?)")
    .bind(state, appState, challenge, url.searchParams.has("switch") ? 1 : 0, now()).run();
  return noStore(Response.redirect(authorizeUrl(env, publicOrigin(env, req), state, url.searchParams.has("switch")), 302));
}

async function callback(req, env) {
  const url = new URL(req.url);
  const state = url.searchParams.get("state") || "";
  const row = state && await env.DB.prepare("SELECT * FROM login_states WHERE state = ?").bind(state).first();
  if (row) await env.DB.prepare("DELETE FROM login_states WHERE state = ?").bind(state).run();
  if (!row || row.created_at < now() - 600e3) {
    return page(env, req, 400, "This login link has expired. Please try again.");
  }
  if (row.kind === "web" && !timingSafeEqual(cookies(req).ed_state || "", state)) {
    return page(env, req, 400, "This login was started in another browser. Please try again.");
  }
  const back = (params) => {
    if (row.kind === "app") {
      return noStore(Response.redirect(`${APP_REDIRECT}?${new URLSearchParams({ ...params, state: row.app_state })}`, 302));
    }
    return null;
  };
  const code = url.searchParams.get("code");
  if (!code) {
    // "prompt=none" fails when Discord has to ask the user: retry once with the consent screen.
    if (url.searchParams.get("error") === "consent_required" || url.searchParams.get("error") === "interaction_required") {
      const st2 = randomToken(24);
      await env.DB.prepare(
        "INSERT INTO login_states (state, kind, app_state, challenge, switch, created_at) VALUES (?, ?, ?, ?, 1, ?)")
        .bind(st2, row.kind, row.app_state, row.challenge, now()).run();
      const headers = { location: authorizeUrl(env, publicOrigin(env, req), st2, true), "cache-control": "no-store" };
      if (row.kind === "web") headers["set-cookie"] = `ed_state=${st2}; Path=/auth; Max-Age=600; HttpOnly; Secure; SameSite=Lax`;
      return new Response(null, { status: 302, headers });
    }
    return back({ error: "cancelled" }) || noStore(Response.redirect(`${publicOrigin(env, req)}/`, 302));
  }
  const tok = await discord(env, "POST", "/oauth2/token", {
    form: {
      client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code", code, redirect_uri: `${publicOrigin(env, req)}/auth/callback`,
    },
  });
  if (tok.status !== 200) {
    return back({ error: "discord" }) || page(env, req, 502, "Discord didn't accept the login. Please try again.");
  }
  const me = await discord(env, "GET", "/users/@me", { bearer: tok.data.access_token });
  if (me.status !== 200) return back({ error: "discord" }) || page(env, req, 502, "Couldn't read your Discord account.");

  if (row.kind === "app") {
    const token = await newSession(env, "app", tok.data, me.data);
    const ticket = randomToken(24);
    await env.DB.prepare("INSERT INTO tickets (ticket, session_enc, challenge, created_at) VALUES (?, ?, ?, ?)")
      .bind(ticket, await seal(env, token), row.challenge, now()).run();
    return back({ code: ticket });
  }
  const token = await newSession(env, "web", tok.data, me.data);
  return new Response(null, {
    status: 302,
    headers: [
      ["location", `${publicOrigin(env, req)}/dashboard`],
      ["cache-control", "no-store"],
      ["set-cookie", `ed_session=${token}; Path=/; Max-Age=${SESSION_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`],
      ["set-cookie", "ed_state=; Path=/auth; Max-Age=0; HttpOnly; Secure; SameSite=Lax"],
    ],
  });
}

// Desktop app swaps the one-time ticket (+ its secret verifier) for its session token.
async function redeem(req, env) {
  const body = await readJson(req, 4096).catch(() => ({}));
  const ticket = String(body.ticket || "");
  const verifier = String(body.verifier || "");
  const row = ticket && await env.DB.prepare("SELECT * FROM tickets WHERE ticket = ?").bind(ticket).first();
  if (row) await env.DB.prepare("DELETE FROM tickets WHERE ticket = ?").bind(ticket).run();   // one use only
  if (!row || row.created_at < now() - 120e3) fail(400, "This login expired. Please log in again.");
  if (!timingSafeEqual(await sha256b64url(verifier), row.challenge)) fail(400, "This login doesn't belong to this app.");
  const token = await unseal(env, row.session_enc);
  const s = await env.DB.prepare("SELECT user_id, user_name, user_avatar FROM sessions WHERE id = ?")
    .bind(await sha256hex(token)).first();
  if (!s) fail(400, "This login expired. Please log in again.");
  return json({ session: token, user: { id: s.user_id, name: s.user_name, avatar: s.user_avatar } });
}

async function logout(req, env) {
  const s = await getSession(req, env);
  if (s && s.viaCookie && req.headers.get("origin") !== publicOrigin(env, req)) {
    fail(403, "Blocked: this request didn't come from the dashboard.");
  }
  if (s) {
    try {
      const access = await unseal(env, s.access_enc);
      await discord(env, "POST", "/oauth2/token/revoke", {
        form: { client_id: env.DISCORD_CLIENT_ID, client_secret: env.DISCORD_CLIENT_SECRET, token: access },
      });
    } catch { /* already invalid */ }
    await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(s.id).run();
    await forgetCache(`user-guilds-${s.user_id}`);
  }
  const clear = "ed_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";
  return json({ ok: true }, 200, { "set-cookie": clear });
}

// ---------------------------------------------------------------- API

async function apiGuilds(req, env, s) {
  const fresh = new URL(req.url).searchParams.has("fresh");
  if (fresh) await forgetCache(`user-guilds-${s.user_id}`);
  const mine = await cached(`user-guilds-${s.user_id}`, 20, async () => {
    const r = await discord(env, "GET", "/users/@me/guilds?limit=200", { bearer: await userAccessToken(env, s) });
    if (r.status === 401) await expired(env, s);
    if (r.status !== 200) throw discordError(r);
    return r.data.map((g) => ({ id: g.id, name: g.name, icon: g.icon, owner: !!g.owner, permissions: g.permissions }));
  });
  if (fresh) await forgetCache("bot-guilds");
  const botIn = new Set(await botGuildIds(env));
  const ready = [];
  const invite = [];
  for (const g of mine) {
    const p = g.owner ? CAN_UPLOAD | CAN_INVITE : BigInt(g.permissions || "0");
    const item = { id: g.id, name: g.name, icon: g.icon };
    if (botIn.has(g.id) && (p & CAN_UPLOAD)) ready.push(item);
    else if (!botIn.has(g.id) && (p & CAN_INVITE)) invite.push({ ...item, invite: inviteUrl(env, g.id) });
  }
  const byName = (a, b) => a.name.localeCompare(b.name);
  return json({ ready: ready.sort(byName), invite: invite.sort(byName) });
}

async function recentUploads(env, userId) {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM uploads WHERE user_id = ? AND created_at > ?")
    .bind(userId, now() - 3600e3).first();
  return r ? r.n : 0;
}

async function logUpload(env, row) {
  await env.DB.prepare(
    "INSERT INTO uploads (guild_id, user_id, user_name, kind, name, ok, error, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(row.guild_id, row.user_id, row.user_name || null, row.kind, row.name, row.ok ? 1 : 0, row.error || null,
      row.source, now()).run();
}

async function checkUploadLimit(env, userId) {
  const n = await recentUploads(env, userId);
  if (n < UPLOADS_PER_HOUR) return;
  // The limit is a rolling hour: uploads are allowed again once enough of the ones in the window are an
  // hour old to get back under the limit, i.e. when row number (n - limit) (oldest first) ages out.
  const row = await env.DB.prepare(
    "SELECT created_at FROM uploads WHERE user_id = ? AND created_at > ? ORDER BY created_at ASC LIMIT 1 OFFSET ?")
    .bind(userId, now() - 3600e3, n - UPLOADS_PER_HOUR).first();
  const wait = row ? Math.max(1, Math.ceil((row.created_at + 3600e3 - now()) / 1000)) : 60;
  const mins = Math.max(1, Math.ceil(wait / 60));
  fail(429, `You've added ${UPLOADS_PER_HOUR} emotes in the last hour. You can add more in about ${mins} minute${mins === 1 ? "" : "s"}.`,
    { retry_after: wait, code: "hourly_limit" });
}

function dataUri(bytes, mime) {
  return `data:${mime};base64,${b64(bytes)}`;
}

// The one place emojis are created (desktop app, dashboard, 7TV, /emote add all come here).
const VIA = { app: "Desktop app", web: "Dashboard", "7tv": "Dashboard (7TV)", command: "/emote add" };
// (stickers use the same sources: app, web = a file on the dashboard, 7tv = a 7TV emote made into a sticker)

async function createEmoji(env, { guildId, user, name, image, source, audit }) {
  if (!EMOJI_NAME.test(name)) fail(400, "Emoji names can only use letters, numbers and _, 2–32 characters.");
  if (typeof image !== "string" || image.length > MAX_EMOJI_BODY) fail(413, "Emojis must be 256 KB or smaller.");
  const m = /^data:image\/(png|gif|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(image || "");
  if (!m) fail(400, "The image must be a PNG, GIF, JPEG or WebP file.");
  if (Math.floor(m[2].length * 3 / 4) > MAX_EMOJI) fail(413, "Emojis must be 256 KB or smaller.");
  const r = await discord(env, "POST", `/guilds/${guildId}/emojis`, {
    bot: true, json: { name, image }, reason: `Added by ${user.name} (${user.id}) with Emotes Downloader`,
  });
  const ok = r.status === 200 || r.status === 201;
  const err = ok ? null : discordError(r);
  await logUpload(env, { guild_id: guildId, user_id: user.id, user_name: user.name, kind: "emoji", name, ok, error: err && err.message, source });
  if (!ok) throw err;
  if (audit) {
    audit.add(guildId, { action: "Added", type: "Emote", id: r.data.id, name: r.data.name, animated: !!r.data.animated,
      user, via: VIA[source] || source });
  }
  return { id: r.data.id, name: r.data.name, animated: !!r.data.animated };
}

async function apiAddEmoji(req, env, s, guildId, audit) {
  await authorize(env, guildId, s.user_id, CAN_UPLOAD);
  await checkUploadLimit(env, s.user_id);
  const body = await readJson(req, MAX_EMOJI_BODY);
  const emoji = await createEmoji(env, {
    guildId, user: { id: s.user_id, name: s.user_name }, name: String(body.name || ""), image: String(body.image || ""),
    source: s.kind === "app" ? "app" : "web", audit,
  });
  return json({ ok: true, emoji });
}

// The one place stickers are created (desktop app, dashboard uploads and 7TV all come here).
// file: a Blob / File (PNG, APNG or GIF, ≤ 512 KB).
async function createSticker(env, { guildId, user, name, file, fileName, tags, source, audit }) {
  name = String(name || "").trim();
  if (name.length < 2 || name.length > 30) fail(400, "Sticker names must be 2–30 characters.");
  if (!file || typeof file === "string") fail(400, "Choose a sticker file.");
  if (file.size > MAX_STICKER) fail(413, "Stickers must be 512 KB or smaller.");
  if (!/^image\/(png|gif|apng)$/.test(file.type || "")) fail(400, "Stickers must be PNG, APNG or GIF files.");
  const out = new FormData();
  out.append("name", name);
  out.append("description", "");
  out.append("tags", String(tags || "grinning").slice(0, 200));
  out.append("file", file, fileName || `${name}.${file.type.endsWith("gif") ? "gif" : "png"}`);
  const r = await discord(env, "POST", `/guilds/${guildId}/stickers`, {
    bot: true, formData: out, reason: `Added by ${user.name} (${user.id}) with Emotes Downloader`,
  });
  const ok = r.status === 200 || r.status === 201;
  const err = ok ? null : discordError(r);
  await logUpload(env, { guild_id: guildId, user_id: user.id, user_name: user.name, kind: "sticker", name, ok,
    error: err && err.message, source });
  if (!ok) throw err;
  if (audit) {
    audit.add(guildId, { action: "Added", type: "Sticker", id: r.data.id, name: r.data.name, format: r.data.format_type,
      user, via: VIA[source] || source });
  }
  return { id: r.data.id, name: r.data.name, format: r.data.format_type };
}

async function apiAddSticker(req, env, s, guildId, audit) {
  await authorize(env, guildId, s.user_id, CAN_UPLOAD);
  await checkUploadLimit(env, s.user_id);
  const form = await readForm(req, MAX_STICKER_BODY);
  const file = form.get("file");
  const sticker = await createSticker(env, {
    guildId, user: { id: s.user_id, name: s.user_name }, name: form.get("name"), file,
    fileName: file && typeof file !== "string" ? file.name : "", tags: form.get("tags"),
    source: s.kind === "app" ? "app" : "web", audit,
  });
  return json({ ok: true, sticker });
}

// ---------------------------------------------------------------- 7TV

function sevenTvId(link) {
  const t = String(link || "").trim();
  const m = /(?:7tv\.app\/emotes\/|cdn\.7tv\.app\/emote\/|7tv\.io\/v3\/emotes\/)([0-9A-Za-z]{24,26})/.exec(t);
  if (m) return m[1];
  if (/^[0-9A-Za-z]{24,26}$/.test(t)) return t;
  return null;
}

// Reads a 7TV emote: its name, whether it moves, and the files 7TV has for it.
// 7TV GET with retries: a rate limit (429) or a busy 7TV (5xx) or a dropped connection is tried again
// (2 more times, waiting Retry-After ≤ 2 s or 0.4 / 0.8 s). Few retries: every try is one of the Worker's
// 50 subrequests, and a cut emote needs most of them.
async function sevenTvGet(url, tries = 3) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((res) => setTimeout(res, last && last.wait ? last.wait : 400 * i));
    let r;
    try {
      r = await fetch(url, { headers: { "User-Agent": "EmotesDownloader" }, redirect: "manual" });
    } catch {
      last = { status: 0 };
      continue;
    }
    if (r.status >= 300 && r.status < 400) return { ok: false, status: 502, headers: new Headers() };   // a redirect is never followed
    if (r.status === 429 || r.status >= 500) {
      const ra = Number(r.headers.get("retry-after"));
      last = { status: r.status, wait: ra > 0 ? Math.min(2, ra) * 1000 + 100 : 0 };
      continue;
    }
    return r;
  }
  return { ok: false, status: last ? last.status || 502 : 502, headers: new Headers() };
}

// Where 7TV says an emote's files are. 7TV's answer is data from outside, so it is never followed blindly:
// only 7TV's own CDN (https://cdn.7tv.app/<folder>/<id>) is fetched, never another host, an IP address, a port,
// a login in the URL or a redirect to somewhere else. SEVENTV_CDN overrides the allowed address (tests only).
function cdnOrigins(env) {
  const list = ["https://cdn.7tv.app"];
  try { if (env.SEVENTV_CDN) list.push(new URL(env.SEVENTV_CDN).origin); } catch { /* ignore a bad value */ }
  return list;
}

function cdnBase(env, raw, id) {
  let u = String(raw || "").trim() || `//cdn.7tv.app/emote/${id}`;
  if (u.startsWith("//")) u = `https:${u}`;
  let url;
  try { url = new URL(u); } catch { return null; }
  if (!cdnOrigins(env).includes(url.origin) || url.username || url.password || url.search || url.hash) return null;
  if (!/^\/[A-Za-z0-9_-]{1,16}\/[A-Za-z0-9_-]{1,40}$/.test(url.pathname)) return null;
  return `${url.origin}${url.pathname}`;
}

const FILE_NAME = /^[0-9A-Za-z_]{1,16}\.(png|gif|webp|avif)$/i;

async function sevenTvLookup(env, link) {
  const id = sevenTvId(link);
  if (!id) fail(400, "Paste a 7TV emote link, like https://7tv.app/emotes/01FD667N200009ZAD9VPCVD4JX");
  const r = await sevenTvGet(`${env.SEVENTV_API || "https://7tv.io/v3"}/emotes/${id}`);
  if (r.status === 404) fail(404, "7TV doesn't have this emote.");
  if (r.status === 429) fail(502, "7TV says there are too many requests right now. Try again in a minute.");
  if (!r.ok) fail(502, "Couldn't reach 7TV. Try again in a moment.");
  let e;
  try {
    e = await r.json();
  } catch {
    fail(502, "7TV sent a broken answer. Try again in a moment.");
  }
  const host = e.host || {};
  const fmt = e.animated ? "GIF" : "PNG";
  const files = (Array.isArray(host.files) ? host.files : []).filter((f) => f && FILE_NAME.test(String(f.name || ""))
    && (String(f.format || "").toUpperCase() === fmt || String(f.name || "").toLowerCase().endsWith(`.${fmt.toLowerCase()}`)));
  files.sort((a, b) => (b.width * b.height) - (a.width * a.height));
  if (!files.length) fail(415, "7TV has no GIF or PNG file for this emote.");
  const base = cdnBase(env, host.url, id);
  if (!base) fail(502, "7TV sent an emote address we don't trust, so it wasn't downloaded.");
  return { id, name: cleanEmojiName(e.name, "emote"), animated: !!e.animated, files, base };
}

// Reads a response body, stopping (and refusing) once it is over `max` bytes.
async function readCapped(res, max) {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      fail(413, "This emote's file is too big to process here. Use the Emotes Downloader app.");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

async function sevenTvFile(info, file) {
  const url = `${info.base}/${file.name}`;
  for (let i = 0; i < 2; i++) {             // a file cut off in the middle is downloaded once more
    const f = await sevenTvGet(url);
    if (!f.ok) fail(502, "Couldn't download the emote from 7TV.");
    const want = Number(f.headers.get("content-length"));
    if (want > MAX_7TV_FILE) { await f.body?.cancel().catch(() => {}); fail(413, "This emote's file is too big to process here. Use the Emotes Downloader app."); }
    try {
      const buf = await readCapped(f, MAX_7TV_FILE);
      if (!(want > 0 && buf.length < want)) return buf;
    } catch (e) {
      if (e instanceof HttpError) throw e;
      // the connection dropped while reading: try again
    }
  }
  fail(502, "The download from 7TV was cut off. Try again in a moment.");
}

// Turns a 7TV emote into what gets uploaded: one emoji, or several pieces for a wide emote.
//   cut = false  -> never cut
// Returns { items: [{ name, image }], pieces, note }
//   strict = true -> when a cut was asked for and fails, nothing is added (the reason is shown instead of
//                    quietly adding one wide emote at the wrong size)
//   fit = fill / stretch / bars / crop (see pieces.js). Fill keeps 7TV's own file for a single emoji.
async function sevenTvEmoji(env, link, { name, cut = true, strict = false, fit = "fill" } = {}) {
  fit = cleanFit(fit);
  const info = await sevenTvLookup(env, link);
  // No name (or only spaces/symbols) → the emote's name on 7TV. Pieces get 1, 2, 3… added to it.
  const typed = cleanEmojiName(String(name || "").trim(), "");
  const baseName = typed.replace(/_/g, "").length ? typed : info.name;
  let mime = info.animated ? "image/gif" : "image/png";     // 7TV's own file (one piece, not shrunk)
  const biggest = info.files[0];
  const grid = pieceGrid(biggest.width, biggest.height);
  let note = "";
  let cutError = null;

  if (cut && grid.count > 1) {
    if (env.IMAGES) {
      try {
        const src = await sevenTvFile(info, biggest);
        const pieces = await cutWithImages(env.IMAGES, src, { ...grid, animated: info.animated, limit: MAX_EMOJI,
          fit: cfFit(fit, biggest.width, biggest.height, grid.cols, grid.rows) });
        const names = pieceNames(baseName, pieces.length);
        return { items: pieces.map((p, i) => ({ name: names[i], image: dataUri(p.bytes, p.mime) })), pieces: pieces.length, animated: info.animated, note };
      } catch (e) {
        console.log("cut failed:", e && e.message);
        cutError = String((e && e.message) || e).slice(0, 200);
      }
    } else {
      cutError = "Cutting isn't available on this server";
    }
    if (strict) {
      fail(502, `Couldn't cut this emote into ${grid.count} pieces right now, so nothing was added (${cutError}). `
        + "Try again in a moment, or turn off Cut to add it in one piece.", { code: "cut_failed" });
    }
    note = "It's a wide emote, but it couldn't be cut into pieces right now, so it was added in one piece.";
  } else if (grid.count > 1) {
    note = "It's a wide emote, so Discord shows it small.";
  }

  // One piece with Stretch / Bars / Crop: a square made with Images (128 px, smaller until it fits 256 KB).
  if (fit !== "fill") {
    if (!env.IMAGES) fail(503, `${FIT_LABELS[fit]} isn't available right now. Pick Fill, or try again later.`);
    try {
      const sq = await squareWithImages(env.IMAGES, await sevenTvFile(info, biggest), {
        fit: cfFit(fit, biggest.width, biggest.height), animated: info.animated, limit: MAX_EMOJI });
      return { items: [{ name: baseName, image: dataUri(sq.bytes, sq.mime) }], pieces: 1, animated: info.animated, note, cutError };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      fail(502, `Couldn't make this emote square with ${FIT_LABELS[fit]} right now (${String((e && e.message) || e).slice(0, 120)}). `
        + "Try again, or pick Fill.");
    }
  }

  // One piece: the biggest 7TV file that fits in 256 KB, or a smaller copy made with Images.
  const fits = info.files.find((f) => f.size && f.size <= MAX_EMOJI) || info.files.find((f) => !f.size);
  let bytes = fits ? await sevenTvFile(info, fits) : null;
  if ((!bytes || bytes.length > MAX_EMOJI) && env.IMAGES) {
    try {
      const small = await shrinkWithImages(env.IMAGES, bytes || await sevenTvFile(info, biggest), { animated: info.animated, limit: MAX_EMOJI });
      bytes = small.bytes;
      mime = small.mime;
    } catch {
      bytes = null;
    }
  }
  if (!bytes || bytes.length > MAX_EMOJI) fail(413, "This emote is too big for Discord. Use the Emotes Downloader app to shrink it.");
  return { items: [{ name: baseName, image: dataUri(bytes, mime) }], pieces: 1, animated: info.animated, note, cutError };
}

// Free emoji slots of one kind (animated or not) in a server, read live with the bot.
async function freeSlots(env, guildId, animated) {
  const r = await discord(env, "GET", `/guilds/${guildId}`, { bot: true });
  if (r.status !== 200) throw discordError(r);
  const tier = Math.max(0, Math.min(3, Number(r.data.premium_tier || 0)));
  const used = (r.data.emojis || []).filter((e) => !!e.animated === animated).length;
  return Math.max(0, EMOJI_LIMITS[tier] - used);
}

// Adds every item (one emoji or all pieces). One failed piece stops the rest so a half emote isn't left
// with gaps; what was added is still returned.
async function addSevenTv(env, { guildId, user, link, name, cut, fit, source, audit }) {
  await checkUploadLimit(env, user.id);
  const em = await sevenTvEmoji(env, link, { name, cut, fit, strict: !!cut });
  const free = await freeSlots(env, guildId, em.animated);
  const kind = em.animated ? "animated" : "static";
  if (free < em.items.length) {
    fail(409, em.items.length > 1
      ? `This emote is cut into ${em.items.length} pieces, but the server only has ${free} free ${kind} emoji slot${free === 1 ? "" : "s"}. `
        + "Free some slots, or add it without cutting."
      : `No free ${kind} emoji slots left in this server.`, { code: "no_slots" });
  }
  const added = [];
  let error = null;
  for (const it of em.items) {
    try {
      added.push(await createEmoji(env, { guildId, user, name: it.name, image: it.image, source, audit }));
    } catch (e) {
      error = e;
      break;
    }
  }
  if (!added.length && error) throw error;
  return { added, pieces: em.pieces, note: em.note, error: error ? (error instanceof HttpError ? error.message : "Something went wrong.") : null };
}

// A 7TV emote as a sticker: one 320x320 picture (240 or 160 if 320 is over 512 KB), PNG or GIF.
function stickerName(name) {
  let n = String(name || "").replace(/\s+/g, " ").trim().slice(0, 30);
  if (n.length < 2) n = (n + "_sticker").slice(0, 30);
  return n;
}

async function sevenTvSticker(env, link, { name, fit = "fill" } = {}) {
  const info = await sevenTvLookup(env, link);
  const biggest = info.files[0];
  if (!env.IMAGES) fail(503, "Making stickers isn't available right now. Try again later, or use the desktop app.");
  let sq;
  try {
    sq = await squareWithImages(env.IMAGES, await sevenTvFile(info, biggest), {
      fit: cfFit(fit, biggest.width, biggest.height), animated: info.animated, limit: MAX_STICKER,
      steps: STICKER_STEPS, format: info.animated ? "image/gif" : "image/png" });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    fail(413, `This emote is too big for a Discord sticker (${String((e && e.message) || e).slice(0, 80)}; the limit is 512 KB). `
      + "The desktop app can make it fit: it lowers the colors and frames.", { code: "too_big" });
  }
  const typed = String(name || "").trim();
  return { name: stickerName(typed.length >= 2 ? typed : info.name), bytes: sq.bytes, mime: sq.mime, size: sq.size, animated: info.animated };
}

async function freeStickerSlots(env, guildId) {
  const d = await guildDetails(env, guildId);
  return Math.max(0, d.sticker_limit - d.stickers.length);
}

async function addSevenTvSticker(req, env, s, guildId, body, audit) {
  await checkUploadLimit(env, s.user_id);
  const st = await sevenTvSticker(env, body.link, { name: body.name, fit: body.fit });
  if (body.dry === true) {
    // Uses Cloudflare Images like an upload, so it counts toward the hourly limit (left out of the history).
    await logUpload(env, { guild_id: guildId, user_id: s.user_id, user_name: s.user_name, kind: "preview",
      name: st.name, ok: true, source: "preview" });
    return json({ ok: true, dry: true, sticker: { name: st.name, size: st.size, kb: Math.round(st.bytes.length / 1024),
      image: dataUri(st.bytes, st.mime) } });
  }
  if ((await freeStickerSlots(env, guildId)) < 1) fail(409, "No free sticker slots left in this server.", { code: "no_slots" });
  const ext = st.mime === "image/gif" ? "gif" : "png";
  const sticker = await createSticker(env, {
    guildId, user: { id: s.user_id, name: s.user_name }, name: st.name, file: new Blob([st.bytes], { type: st.mime }),
    fileName: `sticker.${ext}`, tags: body.tags, source: "7tv", audit,
  });
  return json({ ok: true, sticker, size: st.size });
}

async function apiAdd7tv(req, env, s, guildId, audit) {
  await authorize(env, guildId, s.user_id, CAN_UPLOAD);
  const body = await readJson(req);
  if (body.as === "sticker") return addSevenTvSticker(req, env, s, guildId, body, audit);
  if (body.dry === true) {                 // preview: how it would be cut, nothing is added
    await checkUploadLimit(env, s.user_id);
    let em;
    try {
      em = await sevenTvEmoji(env, body.link, { name: body.name, cut: body.cut !== false, fit: body.fit });
    } finally {
      // A preview cuts with Cloudflare Images (5,000 cuts a month on the free plan), so it counts toward the
      // hourly limit like an upload. kind 'preview' rows are left out of the server's history.
      await logUpload(env, { guild_id: guildId, user_id: s.user_id, user_name: s.user_name, kind: "preview",
        name: cleanEmojiName(body.name || "preview"), ok: !!em, source: "preview" });
    }
    return json({ ok: true, dry: true, pieces: em.pieces, note: em.note, cut_error: em.cutError || null,
      items: em.items.map((it) => ({ name: it.name, kb: Math.round(it.image.length * 3 / 4 / 1024), image: it.image })) });
  }
  const res = await addSevenTv(env, {
    guildId, user: { id: s.user_id, name: s.user_name }, link: body.link, name: body.name,
    cut: body.cut !== false, fit: body.fit, source: "7tv", audit,
  });
  return json({ ok: true, emoji: res.added[0], emojis: res.added, pieces: res.pieces, note: res.note, error: res.error });
}

// ---------------------------------------------------------------- /emote command (Discord interactions)

async function verifyInteraction(req, env, body) {
  const sig = req.headers.get("x-signature-ed25519");
  const ts = req.headers.get("x-signature-timestamp");
  if (!sig || !ts || !/^[0-9a-f]{128}$/i.test(sig)) return false;
  let key;
  try {
    key = await crypto.subtle.importKey("raw", hexToBytes(env.DISCORD_PUBLIC_KEY), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hexToBytes(sig), enc.encode(ts + body));
  } catch {
    key = await crypto.subtle.importKey("raw", hexToBytes(env.DISCORD_PUBLIC_KEY),
      { name: "NODE-ED25519", namedCurve: "NODE-ED25519" }, false, ["verify"]);
    return crypto.subtle.verify("NODE-ED25519", key, hexToBytes(sig), enc.encode(ts + body));
  }
}

async function interactions(req, env, ctx) {
  const body = new TextDecoder().decode(await readBody(req, MAX_INTERACTION));
  // Discord signs the time it sent the request: an old copy of a real request (a replay) is refused.
  const sent = Number(req.headers.get("x-signature-timestamp"));
  if (!Number.isFinite(sent) || Math.abs(Date.now() / 1000 - sent) > 300) return new Response("Bad signature", { status: 401 });
  if (!(await verifyInteraction(req, env, body))) return new Response("Bad signature", { status: 401 });
  let it;
  try { it = JSON.parse(body); } catch { return new Response("Bad request", { status: 400 }); }
  if (!it || typeof it !== "object") return new Response("Bad request", { status: 400 });
  if (it.type === 1) return json({ type: 1 });                       // PING
  // Every answer is ephemeral: only the person who used the command sees it.
  const reply = (content, extra = {}) => json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] }, ...extra } });
  const cmd = it.data && it.data.name;
  if (it.type !== 2 || (cmd !== "emote" && cmd !== "sticker")) return reply("Unknown command.");
  const sub = (it.data.options || [])[0] || {};
  const origin = new URL(req.url).origin;
  if (!it.guild_id || !it.member || !SNOWFLAKE.test(String(it.guild_id)) || !it.member.user) return reply("Use this command in a server.");
  try {
    await throttle(env, "RL_WRITE", `i:${it.member.user.id}`);
  } catch {
    return reply("You're using the bot too fast. Please wait a minute and try again.");
  }
  const perms = BigInt(it.member.permissions || "0");     // signed by Discord: the member's permissions in this channel
  const isAdmin = !!(perms & ADMIN);

  // The server's own rules from the dashboard: Allowed Channels / Allowed Roles.
  let settings;
  try {
    settings = await getSettings(env, it.guild_id);
  } catch (e) {
    console.log("settings read failed:", e && e.message);
    return reply("Couldn't read this server's bot settings. Please try again in a moment.");
  }
  const blocked = commandBlock(settings, it, isAdmin);
  if (blocked) return reply(`⛔ ${blocked}`);

  if (sub.name === "zip") {
    // Strict, on top of Allowed Roles: only Administrator or Manage Expressions, checked here every time.
    if (!(perms & CAN_MANAGE)) {
      return reply("⛔ Only members with **Administrator** or **Manage Expressions** can download all of this server's "
        + (cmd === "emote" ? "emotes." : "stickers."));
    }
    const type = cmd === "emote" ? "emotes" : "stickers";
    const link = await signExport(env, { type, guild: it.guild_id, uid: it.member.user.id });
    const url = `${origin}/export?${exportQuery(link)}`;
    return reply(
      `Your download link for every ${type === "emotes" ? "emote (animated and still)" : "sticker"} in this server is ready.\n`
      + `It works for ${EXPORT_MINUTES} minutes and only for you, so don't share it. The ZIP is made in your browser.`,
      { components: [{ type: 1, components: [{ type: 2, style: 5, label: `Download ${type} (.zip)`, url }] }] });
  }
  if (cmd !== "emote") return reply("Unknown command.");
  if (sub.name === "dashboard") return reply(`Manage this server's emotes here: ${origin}/dashboard/${it.guild_id}`);
  if (sub.name !== "add") return reply("Unknown command.");
  if (!(perms & CAN_UPLOAD)) return reply("You need the “Manage Expressions” or “Create Expressions” permission to add emotes.");
  const opts = Object.fromEntries((sub.options || []).map((o) => [o.name, o.value]));
  const user = { id: it.member.user.id, name: it.member.user.global_name || it.member.user.username };

  const followUp = async (content) => {
    await fetch(`${env.DISCORD_API || "https://discord.com/api/v10"}/webhooks/${env.DISCORD_CLIENT_ID}/${it.token}/messages/@original`, {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    });
  };
  ctx.waitUntil((async () => {
    const audit = new AuditQueue(env, discord);
    try {
      // The name is always the emote's 7TV name. cut: optional, off unless you pick True. fit: Fill by default.
      const res = await addSevenTv(env, {
        guildId: it.guild_id, user, link: opts.link, cut: opts.cut === true, fit: opts.fit, source: "command", audit,
      });
      const tags = res.added.map((e) => `<${e.animated ? "a" : ""}:${e.name}:${e.id}>`).join("");
      let msg;
      if (res.pieces > 1) {
        msg = `${tags}\nAdded in ${res.pieces} pieces: ` + res.added.map((e) => `\`:${e.name}:\``).join(" ")
          + "\nType them together, with no spaces, to show the whole emote.";
      } else {
        msg = `${tags} Added **:${res.added[0].name}:**`;
      }
      if (res.note) msg += `\n${res.note}${res.pieces === 1 && !opts.cut && res.note.includes("wide") ? " Use `cut:True` to cut it into pieces." : ""}`;
      if (res.error) msg += `\n❌ Only ${res.added.length} of ${res.pieces} pieces were added: ${res.error}`;
      await followUp(msg.slice(0, 1990));
    } catch (err) {
      await followUp(`❌ ${err instanceof HttpError ? err.message : "Something went wrong. Please try again."}`);
    }
    await audit.flush();
  })());
  return json({ type: 5 });                                         // "thinking…", answered by followUp
}

// ---------------------------------------------------------------- 7TV browser (dashboard)

const SEVENTV_GQL = "https://7tv.io/v3/gql";
const SEARCH_QUERY = `query SearchEmotes($query: String!, $page: Int, $limit: Int, $filter: EmoteSearchFilter, $sort: Sort) {
  emotes(query: $query, page: $page, limit: $limit, filter: $filter, sort: $sort) {
    count
    items { id name animated host { url files { name width height format } } owner { display_name } }
  }
}`;
const SEVENTV_SORTS = { trending: "TRENDING_DAY", top: "TOP", new: "NEW" };

async function apiSevenTvSearch(req, env) {
  const u = new URL(req.url);
  const q = (u.searchParams.get("q") || "").trim().slice(0, 100);
  let category = SEVENTV_SORTS[u.searchParams.get("sort")] || "TRENDING_DAY";
  if (q && category === "TRENDING_DAY") category = "TOP";        // 7TV ranks search results by popularity
  const anim = ["animated", "static"].includes(u.searchParams.get("anim")) ? u.searchParams.get("anim") : "all";
  const page = Math.max(1, Math.min(100, Number(u.searchParams.get("page")) || 1));
  const limit = 36;
  const key = `7tv-${category}-${anim}-${page}-${encodeURIComponent(q.toLowerCase())}`.slice(0, 300);
  const data = await cached(key, 120, async () => {
    const r = await fetch(env.SEVENTV_GQL || SEVENTV_GQL, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "EmotesDownloader" },
      body: JSON.stringify({ operationName: "SearchEmotes", query: SEARCH_QUERY, variables: {
        query: q, page, limit,
        filter: { category, exact_match: false, case_sensitive: false, ignore_tags: false, zero_width: false,
          animated: anim === "animated", aspect_ratio: "" },
        sort: { value: "popularity", order: "DESCENDING" } } }),
    }).catch(() => fail(502, "Couldn't reach 7TV. Try again in a moment."));
    if (!r.ok) fail(502, "Couldn't reach 7TV. Try again in a moment.");
    const j = await r.json().catch(() => ({}));
    if (j.errors && j.errors.length && !(j.data && j.data.emotes)) fail(502, "7TV couldn't search right now. Try again in a moment.");
    const em = (j.data && j.data.emotes) || {};
    const items = (Array.isArray(em.items) ? em.items : []).map((e) => {
      const files = (Array.isArray(e.host && e.host.files) ? e.host.files : []).filter((f) => f && f.width);
      const big = files.reduce((m, f) => (!m || f.width * f.height > m.width * m.height ? f : m), null) || { width: 1, height: 1 };
      const base = cdnBase(env, e.host && e.host.url, e.id);
      if (!base || !/^[0-9A-Za-z]{24,26}$/.test(String(e.id))) return null;       // not 7TV's own CDN: left out
      return { id: String(e.id), name: String(e.name || "").slice(0, 100), animated: !!e.animated,
        owner: String((e.owner && e.owner.display_name) || "").slice(0, 100),
        width: Number(big.width) || 1, height: Number(big.height) || 1, pieces: pieceGrid(big.width, big.height).count, preview: `${base}/2x.webp` };
    }).filter(Boolean);
    return { total: Number(em.count) || items.length, items };
  });
  // 7TV can only filter for animated emotes; "still only" is filtered here.
  const items = anim === "static" ? data.items.filter((e) => !e.animated) : data.items;
  return json({ total: data.total, page, per_page: limit, items }, 200, { "cache-control": "private, max-age=60" });
}

// ---------------------------------------------------------------- server settings (dashboard)

async function guildChannels(env, gid) {
  const r = await discord(env, "GET", `/guilds/${gid}/channels`, { bot: true });
  if (r.status !== 200) throw discordError(r);
  return r.data;
}

async function apiGetSettings(env, s, gid) {
  const { guild } = await authorize(env, gid, s.user_id, CAN_SETTINGS);
  const botId = env.DISCORD_CLIENT_ID;
  const [settings, chans, botm] = await Promise.all([
    getSettings(env, gid), guildChannels(env, gid), discord(env, "GET", `/guilds/${gid}/members/${botId}`, { bot: true }),
  ]);
  const byPos = (a, b) => (a.position ?? 0) - (b.position ?? 0);
  const cats = new Map(chans.filter((c) => c.type === 4).map((c) => [c.id, c.name]));
  const channels = chans.filter((c) => COMMAND_CHANNEL_TYPES.has(c.type)).sort(byPos).map((c) => ({
    id: c.id, name: c.name, type: c.type, category: cats.get(c.parent_id) || "", can_log: TEXT_CHANNEL_TYPES.has(c.type),
  }));
  const roles = (guild.roles || []).filter((r) => r.id !== gid && !r.managed).sort((a, b) => (b.position ?? 0) - (a.position ?? 0))
    .map((r) => ({ id: r.id, name: r.name, color: r.color || 0 }));
  const bot = { in_server: botm.status === 200, view_audit_log: false, log_channel_ok: null };
  if (botm.status === 200) {
    const base = computePerms(guild, botm.data, botId).perms;
    bot.view_audit_log = !!(base & (ADMIN | VIEW_AUDIT_LOG));
    const lc = settings.log_channel && chans.find((c) => c.id === settings.log_channel);
    if (lc) {
      const p = channelPerms(base, lc, gid, botm.data.roles || [], botId);
      const need = VIEW_CHANNEL | SEND_MESSAGES | EMBED_LINKS;
      bot.log_channel_ok = (p & ADMIN) === ADMIN || (p & need) === need;
    }
  }
  return json({ settings, channels, roles, bot, invite: inviteUrl(env, gid) });
}

async function apiPutSettings(req, env, s, gid) {
  const { guild } = await authorize(env, gid, s.user_id, CAN_SETTINGS);
  const body = await readJson(req);
  const clean = cleanSettings(body || {}, await guildChannels(env, gid), guild.roles || [], gid);
  if (clean.error) fail(400, clean.error);
  const before = await getSettings(env, gid);
  await saveSettings(env, gid, clean, s.user_id, before);
  return json({ ok: true, settings: await getSettings(env, gid) });
}

// ---------------------------------------------------------------- /emote zip, /sticker zip downloads

// Metadata for the export page (one Discord call). The signed link is checked, and so is the person's
// permission, live: losing "Manage Expressions" also stops a link that hasn't expired yet.
async function apiExport(req, env) {
  const v = await verifyExport(env, new URL(req.url).searchParams);
  if (v.error) fail(403, v.error, { code: "bad_link" });
  const { type, guild: gid, uid } = v.link;
  await authorize(env, gid, uid, CAN_MANAGE);                    // live, for every person, every time
  // The server's list is shared for EXPORT_CACHE_SECONDS: when many people download at once, Discord is
  // asked once, not once per person. So an emote added in the last few minutes may not be in the ZIP yet.
  const out = await cached(`export-${type}-${gid}`, EXPORT_CACHE_SECONDS, async () => {
    const d = await guildDetails(env, gid);
    const list = type === "emotes" ? d.emojis : d.stickers.map((x) => ({ id: x.id, name: x.name, format_type: x.format }));
    return { guild: { id: d.id, name: d.name, file: safeFileName(d.name, "server") }, items: exportFiles(type, list), at: now() };
  });
  return json({ ...out, type, expires: Number(v.link.exp) * 1000, list_age_seconds: Math.max(0, Math.round((now() - out.at) / 1000)) });
}

// The dashboard's "Download all (.zip)": the same signed link as /emote zip and /sticker zip.
async function apiExportLink(req, env, s, gid) {
  await authorize(env, gid, s.user_id, CAN_MANAGE);
  const body = await readJson(req, 1024).catch(() => ({}));
  const type = body.type === "stickers" ? "stickers" : "emotes";
  const link = await signExport(env, { type, guild: gid, uid: s.user_id });
  return json({ url: `/export?${exportQuery(link)}`, minutes: EXPORT_MINUTES });
}

// Fallback for browsers that can't read Discord's CDN directly (CORS): streams one emote / sticker file.
// Only Discord CDN emoji / sticker files, and only with a valid, unexpired link.
// Files may still be fetched for EXPORT_FILE_GRACE after the link's end: the list (the part that needs the
// person's permission) was loaded while it was valid, and these are Discord's own public emoji files.
const EXPORT_FILE_GRACE = 30 * 60;

async function apiExportFile(req, env) {
  const url = new URL(req.url);
  const v = await verifyExport(env, url.searchParams, EXPORT_FILE_GRACE);
  if (v.error) fail(403, v.error, { code: "bad_link" });
  const target = proxyTarget(v.link.type, url.searchParams.get("f"));
  if (!target) fail(400, "Bad file.");
  const r = await fetch(target, { cf: { cacheTtl: 3600 }, redirect: "manual" }).catch(() => null);
  if (!r || !r.ok) fail(r && r.status === 404 ? 404 : 502, "Discord didn't send this file.");
  // The type comes from the file's own extension, never from the other server, and the answer is sandboxed:
  // whatever the CDN sends can't run as a page on our address.
  const ext = (/\.(png|gif|json)$/.exec(target) || [])[1];
  const type = { png: "image/png", gif: "image/gif", json: "application/json" }[ext] || "application/octet-stream";
  const got = (r.headers.get("content-type") || "").toLowerCase();
  if (ext !== "json" && !got.startsWith("image/")) fail(502, "Discord didn't send a picture for this file.");
  return new Response(r.body, {
    headers: { "content-type": type, "cache-control": "private, max-age=300", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox", "content-disposition": "attachment" },
  });
}

// ---------------------------------------------------------------- pages

const SECURITY = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
};

// Added to every answer (pages, scripts, JSON, errors, redirects), whatever route made it.
const EVERYWHERE = {
  "strict-transport-security": "max-age=31536000",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  "cross-origin-opener-policy": "same-origin",
};

function secure(res) {
  const out = new Response(res.body, res);                 // a copy whose headers can be changed (redirects can't)
  for (const [k, v] of Object.entries(EVERYWHERE)) if (!out.headers.has(k)) out.headers.set(k, v);
  if (!out.headers.has("content-security-policy") && out.headers.get("content-type") !== "text/html; charset=utf-8") {
    out.headers.set("content-security-policy", "default-src 'none'; frame-ancestors 'none'");   // data answers never run anything
  }
  return out;
}

// The page links its script and styles with a short fingerprint of their content (/app.js?v=…). After a
// deploy the URL changes, so browsers load the new files at once instead of a cached old copy for 5 minutes.
function fingerprint(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
}
const PAGE_V = PAGE
  .replace('href="/app.css"', `href="/app.css?v=${fingerprint(CSS)}"`)
  .replace('src="/app.js"', `src="/app.js?v=${fingerprint(CLIENT_JS)}"`);

function page(env, req, status = 200, error = "") {
  const cfg = JSON.stringify({ client_id: env.DISCORD_CLIENT_ID, error }).replace(/</g, "\\u003c");
  return new Response(PAGE_V.replace("__CONFIG__", cfg), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...SECURITY,
      "content-security-policy": "default-src 'self'; img-src 'self' https://cdn.discordapp.com https://media.discordapp.net "
        + "https://avatars.githubusercontent.com https://cdn.7tv.app data: blob:; "
        + "style-src 'self'; script-src 'self'; connect-src 'self' https://cdn.discordapp.com https://media.discordapp.net; "
        + "frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
    },
  });
}

// ---------------------------------------------------------------- router

async function route(req, env, ctx, audit) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, "") || "/";
  const M = req.method;

  if (M === "GET" && p === "/app.css") return new Response(CSS, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "max-age=300", ...SECURITY } });
  if (M === "GET" && (p === "/icon.png" || p === "/favicon.ico")) {
    return new Response(ICON, { headers: { "content-type": "image/png", "cache-control": "max-age=86400", ...SECURITY } });
  }
  if (M === "GET" && p === "/api/stats") {
    await throttle(env, "RL_ANON", `s:${clientIp(req)}`);
    const { servers } = await serverCount(env);
    return json({ servers }, 200, { "cache-control": "max-age=30" });
  }
  if (M === "GET" && p === "/app.js") return new Response(CLIENT_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=300", ...SECURITY } });
  if (M === "GET" && p === "/jszip.js") return new Response(JSZIP_JS, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400", ...SECURITY } });
  if (M === "GET" && (p === "/" || p === "/dashboard" || p.startsWith("/dashboard/") || p === "/privacy" || p === "/terms" || p === "/export" || p === "/changelog")) {
    return page(env, req);
  }
  if (M === "POST" && p === "/interactions") return interactions(req, env, ctx);
  if (p === "/login" || p === "/auth/app" || p === "/auth/callback" || p === "/auth/redeem" || p === "/logout") {
    // Starting a login writes a row to D1 (free plan: 100,000 row writes a day), so these are the tightest limits.
    await throttle(env, "RL_AUTH", `a:${clientIp(req)}`);
    if (p === "/login" || p === "/auth/app") await throttle(env, "RL_GLOBAL", "login-start");
  }
  if (M === "GET" && p === "/login") return loginWeb(req, env);
  if (M === "GET" && p === "/auth/app") return loginApp(req, env);
  if (M === "GET" && p === "/auth/callback") return callback(req, env);
  if (M === "POST" && p === "/auth/redeem") return redeem(req, env);
  if (M === "POST" && p === "/logout") return logout(req, env);

  if (p === "/api/invite" && M === "GET") { await throttle(env, "RL_ANON", `i:${clientIp(req)}`); return Response.redirect(inviteUrl(env), 302); }
  if (p === "/api/config" && M === "GET") {
    await throttle(env, "RL_ANON", `c:${clientIp(req)}`);
    return json({ client_id: env.DISCORD_CLIENT_ID, invite: inviteUrl(env), upload_limit_per_hour: UPLOADS_PER_HOUR });
  }
  if (!p.startsWith("/api/")) return page(env, req, 404, "This page doesn't exist.");
  // Signed /emote zip and /sticker zip links work without logging in to the dashboard.
  if (M === "GET" && p === "/api/export") { await throttle(env, "RL_ANON", `e:${clientIp(req)}`); return apiExport(req, env); }
  if (M === "GET" && p === "/api/export/file") {
    await throttle(env, "RL_FILE", `f:${new URL(req.url).searchParams.get("uid") || clientIp(req)}`);   // the link is signed, so uid is genuine
    return apiExportFile(req, env);
  }

  // Before the login is looked up (a D1 read): a flood of made-up tokens is stopped here, per IP.
  await throttle(env, "RL_ANON", `x:${clientIp(req)}`);
  const s = await requireSession(req, env);
  await throttle(env, "RL_API", s.user_id);
  if (M !== "GET" || p === "/api/7tv/search") await throttle(env, "RL_WRITE", s.user_id);
  if (p === "/api/7tv/search" && M === "GET") return apiSevenTvSearch(req, env);
  if (p === "/api/me" && M === "GET") {
    return json({ id: s.user_id, name: s.user_name, avatar: s.user_avatar, uploads_last_hour: await recentUploads(env, s.user_id) });
  }
  if (p === "/api/guilds" && M === "GET") return apiGuilds(req, env, s);

  let m = /^\/api\/guilds\/(\d{15,21})(\/.*)?$/.exec(p);
  if (!m) fail(404, "Not found.");
  const gid = m[1];
  const rest = m[2] || "";
  if (rest === "" && M === "GET") {
    const { perms } = await authorize(env, gid, s.user_id, CAN_UPLOAD);   // checked first, once
    const d = await guildDetails(env, gid);
    return json({ ...d, can_manage: !!(perms & CAN_MANAGE), can_settings: !!(perms & CAN_SETTINGS) });
  }
  if (rest === "/emojis" && M === "POST") return apiAddEmoji(req, env, s, gid, audit);
  if (rest === "/stickers" && M === "POST") return apiAddSticker(req, env, s, gid, audit);
  if (rest === "/7tv" && M === "POST") return apiAdd7tv(req, env, s, gid, audit);
  if (rest === "/export-link" && M === "POST") return apiExportLink(req, env, s, gid);
  if (rest === "/settings" && M === "GET") return apiGetSettings(env, s, gid);
  if (rest === "/settings" && M === "PUT") return apiPutSettings(req, env, s, gid);
  if (rest === "/history" && M === "GET") {
    await authorize(env, gid, s.user_id, CAN_UPLOAD);
    const rows = await env.DB.prepare(
      "SELECT user_name, kind, name, ok, error, source, created_at FROM uploads WHERE guild_id = ? AND kind != 'preview' "
      + "ORDER BY created_at DESC LIMIT 50")
      .bind(gid).all();
    return json({ items: rows.results || [] });
  }
  m = /^\/(emojis|stickers)\/(\d{15,21})$/.exec(rest);
  if (m && (M === "PATCH" || M === "DELETE")) {
    await authorize(env, gid, s.user_id, CAN_MANAGE);
    const what = m[1];
    const reason = `${M === "DELETE" ? "Deleted" : "Renamed"} by ${s.user_name} (${s.user_id}) with Emotes Downloader`;
    // For the change log: the name (and picture type) before the change. Only looked up when logging is on.
    let before = null;
    if (await audit.enabled(gid)) {
      const b = await discord(env, "GET", `/guilds/${gid}/${what}/${m[2]}`, { bot: true });
      if (b.status === 200) before = b.data;
    }
    let r;
    if (M === "PATCH") {
      const body = await readJson(req, 1024);
      const name = String(body.name || "");
      if (what === "emojis" && !EMOJI_NAME.test(name)) fail(400, "Emoji names can only use letters, numbers and _, 2–32 characters.");
      if (what === "stickers" && (name.length < 2 || name.length > 30)) fail(400, "Sticker names must be 2–30 characters.");
      r = await discord(env, "PATCH", `/guilds/${gid}/${what}/${m[2]}`, { bot: true, json: { name }, reason });
    } else {
      r = await discord(env, "DELETE", `/guilds/${gid}/${what}/${m[2]}`, { bot: true, reason });
    }
    if (r.status !== 200 && r.status !== 204) throw discordError(r);
    const after = (M === "PATCH" && r.data) || {};
    audit.add(gid, {
      action: M === "DELETE" ? "Deleted" : "Edited / Renamed", type: what === "emojis" ? "Emote" : "Sticker", id: m[2],
      name: M === "DELETE" ? ((before && before.name) || "unknown") : (after.name || (before && before.name)),
      old_name: M === "PATCH" && before ? before.name : null,
      animated: !!((before && before.animated) || after.animated), format: (before || after).format_type,
      user: { id: s.user_id, name: s.user_name }, via: "Dashboard",
    });
    return json({ ok: true });
  }
  fail(404, "Not found.");
}

async function cleanup(env) {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM login_states WHERE created_at < ?").bind(t - 3600e3),
    env.DB.prepare("DELETE FROM tickets WHERE created_at < ?").bind(t - 3600e3),
    env.DB.prepare("DELETE FROM sessions WHERE last_seen < ?").bind(t - SESSION_DAYS * 864e5),
    env.DB.prepare("DELETE FROM uploads WHERE created_at < ?").bind(t - 90 * 864e5),
  ]);
}

export default {
  async fetch(req, env, ctx) {
    const audit = new AuditQueue(env, discord);       // the bot's own emote/sticker changes, posted after the answer
    try {
      return secure(await route(req, env, ctx, audit));
    } catch (e) {
      if (e instanceof HttpError) {
        return secure(json({ error: e.message, ...e.extra }, e.status,
          e.extra && e.extra.retry_after && e.status === 429 ? { "retry-after": String(Math.ceil(e.extra.retry_after)) } : {}));
      }
      console.error(e && e.stack || e);
      return secure(json({ error: "Something went wrong on our side. Please try again." }, 500));
    } finally {
      ctx.waitUntil(audit.flush());
    }
  },

  // One cron, every minute ("* * * * *"), so the account uses a single Cron Trigger:
  //   every minute   read the audit log of servers with a log channel (changes made by hand in Discord)
  //   :00 and :30    the bot's bio with the server count (instead of the audit log, to stay under 50 subrequests)
  //   03:17 UTC      clean up old logins, tickets and history
  async scheduled(event, env) {
    const d = new Date(event.scheduledTime || Date.now());
    const m = d.getUTCMinutes();
    if (event.cron === "17 3 * * *" || (d.getUTCHours() === 3 && m === 17)) await cleanup(env);
    if (event.cron === "*/30 * * * *" || (event.cron === "* * * * *" && m % 30 === 0)) {
      await updateBio(env);
      return;
    }
    if (event.cron === "* * * * *") {
      const r = await pollAuditLogs(env, discord, env.DISCORD_CLIENT_ID);
      if (r.polled) console.log(`audit logs: ${r.polled} servers, ${r.subrequests} requests`);
    }
  },
};

export { cleanEmojiName, sevenTvId, computePerms };

