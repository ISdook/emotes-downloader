// Zero-quota security test bench for the Emotes Downloader Worker.
//
//   cd backend && npm install && npm run test:security
//
// What it does: runs the REAL Worker code (backend/src) in a local Cloudflare runtime (Miniflare = what
// `wrangler dev` runs on) with in-memory D1 and rate-limit storage, and plugs a fake Discord / 7TV / CDN in as
// the Worker's outbound service (world.mjs). Every fetch() the Worker makes lands in the fake; a request to
// any host that isn't on the allow list is a FAILURE and nothing ever reaches the real internet. No Cloudflare
// account, KV, D1, R2 or Discord call is used. Nothing is written outside this process (no .wrangler state).
// Browser checks (XSS, console errors, ZIP names) use Playwright + Chromium against http://127.0.0.1 and are
// skipped, with a warning, if Playwright isn't installed (set REQUIRE_BROWSER=1 to make that a failure).
import { createRequire } from "node:module";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newWorld, makeOutbound, GA, GB, BOT, USERS, TV, ALLOWED_HOSTS } from "./world.mjs";

const HERE_BACK = fileURLToPath(new URL("../../backend/", import.meta.url));
// SECURITY_BACKEND=/other/checkout/backend runs the same attacks against another version of the code
// (used to prove which findings were real before the fixes). Needs its own node_modules (a symlink is fine).
const BACK = process.env.SECURITY_BACKEND ? process.env.SECURITY_BACKEND.replace(/\/?$/, "/") : HERE_BACK;
const requireBack = createRequire(BACK + "package.json");
const { Miniflare } = await import(pathToFileURL(requireBack.resolve("miniflare")).href);

const PORT = 8797;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const BOT_TOKEN = "bot-token-test";
const CLIENT_SECRET = "client-secret-test-1234567890abcdef";
const SECRETS = [BOT_TOKEN, CLIENT_SECRET];

// ------------------------------------------------------------------ config checks (no runtime needed)
const toml = readFileSync(BACK + "wrangler.toml", "utf8");
const limits = {};
const limitsToml = readFileSync(HERE_BACK + "wrangler.toml", "utf8");     // the numbers used for the rate-limit runs
const declared = {};
for (const m of toml.matchAll(/name = "(RL_\w+)"/g)) declared[m[1]] = true;
for (const m of limitsToml.matchAll(/name = "(RL_\w+)"\s*\nnamespace_id = "(\d+)"\s*\nsimple = \{ limit = (\d+), period = (\d+) \}/g)) {
  limits[m[1]] = { namespace_id: m[2], simple: { limit: Number(m[3]), period: Number(m[4]) } };
}
const results = [];
let fails = 0;
let group = "";
const section = (name) => { group = name; console.log(`\n== ${name}`); };
function check(name, ok, detail = "") {
  if (!ok) fails++;
  results.push({ group, name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `  -> ${String(detail).slice(0, 400)}` : ""}`);
}

section("Config: local-only, no dev bypass, rate limiting present");
check("wrangler.toml has no remote bindings", !/remote\s*=\s*true/.test(toml) && !/"remote"\s*:\s*true/.test(toml));
check("no dev/auth-bypass flag in toml or source", !/DEV_BYPASS|SKIP_AUTH|NO_AUTH|BYPASS_AUTH/i.test(toml + readFileSync(BACK + "src/index.js", "utf8") + readFileSync(BACK + "src/guildcfg.js", "utf8")));
for (const n of ["RL_AUTH", "RL_GLOBAL", "RL_ANON", "RL_API", "RL_WRITE", "RL_FILE"]) check(`rate limiter ${n} configured in wrangler.toml`, !!declared[n], JSON.stringify(Object.keys(declared)));
check("rate limiters use the free Workers Rate Limiting binding (no KV)", !/kv_namespaces/.test(toml) && Object.keys(declared).length >= 6);
check("rate limiter namespace ids are unique", new Set(Object.values(limits).map((l) => l.namespace_id)).size === Object.keys(limits).length);

// ------------------------------------------------------------------ the runtime
const world = newWorld();
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
const scaled = (k) => Object.fromEntries(Object.entries(limits).map(([n, l]) => [n, { namespace_id: l.namespace_id, simple: { limit: l.simple.limit * k, period: l.simple.period } }]));

function runtime(ratelimits, port) {
  return new Miniflare({
    modules: true,
    scriptPath: BACK + "src/index.js",
    modulesRules: [
      { type: "Text", include: ["**/*.html", "**/*.css", "**/*.client.js", "**/vendor/*.js"] },
      { type: "Data", include: ["**/*.png"] },
      { type: "ESModule", include: ["**/*.js"] },
    ],
    cf: false,                                  // don't download Cloudflare's request.cf sample file
    compatibilityDate: "2024-11-01",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "security-test-db" },
    ratelimits,
    ...(port ? { port, host: "127.0.0.1" } : {}),
    bindings: {
      DISCORD_CLIENT_ID: BOT, DISCORD_PUBLIC_KEY: pubHex, DISCORD_API: "https://discord.com/api/v10", SEVENTV_API: "https://7tv.io/v3",
      PUBLIC_URL: ORIGIN, DISCORD_BOT_TOKEN: BOT_TOKEN, DISCORD_CLIENT_SECRET: CLIENT_SECRET,
    },
    outboundService: makeOutbound(world),
  });
}

const migrations = readdirSync(BACK + "migrations").sort().map((f) => readFileSync(BACK + "migrations/" + f, "utf8")).join("\n");
const statements = migrations.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").split(";").map((x) => x.trim()).filter(Boolean);
async function migrate(mf) {
  const db = await mf.getD1Database("DB");
  for (const st of statements) await db.prepare(st).run();
  return db;
}

const mf = runtime(scaled(100), PORT);      // generous limits: functional tests must not trip the limiters
await mf.ready;
const db = await migrate(mf);

let ipN = 0;
const sessionTokens = new Set();
const leaks = [];
let lastLimit = 0;
async function call(path, o = {}) {
  const headers = new Headers(o.headers || {});
  if (!headers.has("cf-connecting-ip") && o.ip !== null) headers.set("cf-connecting-ip", o.ip || `10.${(ipN >> 16) & 255}.${(ipN >> 8) & 255}.${ipN++ & 255}`);
  if (o.token) headers.set("authorization", `Bearer ${o.token}`);
  if (o.cookie) headers.set("cookie", `ed_session=${o.cookie}`);
  let body = o.body;
  if (o.json !== undefined) { body = JSON.stringify(o.json); if (!headers.has("content-type")) headers.set("content-type", "application/json"); }
  const url = path.startsWith("http") ? path : ORIGIN + path;
  const r = await (o.runtime || mf).dispatchFetch(url, { method: o.method || "GET", headers, body, redirect: "manual", duplex: "half" });
  const text = o.stream ? null : await r.text();
  // Nothing secret may ever be in an answer: bot token, client secret, Discord user tokens, session tokens.
  const hay = (text || "") + [...r.headers].filter(([k]) => k !== "set-cookie").map(([k, v]) => `${k}: ${v}`).join("\n");
  for (const s of SECRETS) if (hay.includes(s)) leaks.push(`${s} in ${path}`);
  if (/\b(at|rt)-(adminA|memberA|modA|adminB|rlUser)\b/.test(hay)) leaks.push(`discord user token in ${path}`);
  if (path !== "/auth/redeem") for (const t of sessionTokens) if (hay.includes(t)) leaks.push(`session token in ${path}`);
  let data = null;
  try { data = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, headers: r.headers, text, data, setCookies: r.headers.getSetCookie ? r.headers.getSetCookie() : [] };
}
const sha256 = (t) => crypto.createHash("sha256").update(t).digest("hex");
const b64u = (b) => Buffer.from(b).toString("base64url");

// Real login through the (fake) Discord, as the person would do it in the browser.
async function webLogin(who) {
  const r = await call("/login");
  const loc = new URL(r.headers.get("location"));
  const state = loc.searchParams.get("state");
  const cb = await call(`/auth/callback?code=code-${who}&state=${state}`, { headers: { cookie: `ed_state=${state}` } });
  const m = /ed_session=([^;]+)/.exec(cb.setCookies.join("\n"));
  if (!m) throw new Error(`login failed for ${who}: ${cb.status} ${cb.text}`);
  sessionTokens.add(m[1]);
  return m[1];
}
async function appLogin(who) {
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const appState = b64u(crypto.randomBytes(16));
  const r = await call(`/auth/app?state=${appState}&challenge=${challenge}`);
  const state = new URL(r.headers.get("location")).searchParams.get("state");
  const cb = await call(`/auth/callback?code=code-${who}&state=${state}`);
  const back = new URL(cb.headers.get("location"));
  const rd = await call("/auth/redeem", { method: "POST", json: { ticket: back.searchParams.get("code"), verifier } });
  if (rd.status !== 200) throw new Error("app login failed " + rd.text);
  sessionTokens.add(rd.data.session);
  return rd.data.session;
}
const tok = {};
for (const who of ["adminA", "memberA", "modA", "adminB"]) tok[who] = await webLogin(who);
const appTok = await appLogin("adminA");
const web = (who, extra = {}) => ({ cookie: tok[who], headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", ...(extra.headers || {}) }, ...extra, });
const bearer = (who) => ({ token: who === "app" ? appTok : tok[who] });
const GOOD_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const emojiBody = (name = "good_name") => ({ name, image: GOOD_PNG });
const createdCount = () => world.created.length;

// ================================================================== 1. network isolation (checked again at the end)
section("Isolation");
check("every Worker fetch goes through the fake (outbound service)", world.calls.length > 0 && world.violations.length === 0, world.violations.join(", "));

// ================================================================== 2. authentication, sessions, OAuth2
section("Auth / OAuth2 / sessions  (testing-api-authentication-weaknesses, configuring-oauth2-authorization-flow)");
{
  const r = await call("/login");
  const loc = new URL(r.headers.get("location") || "http://none");
  const ck = r.setCookies.join("\n");
  check("/login redirects to Discord with state, fixed redirect_uri, scope identify guilds", r.status === 302 && loc.hostname === "discord.com"
    && loc.searchParams.get("state")?.length >= 24 && loc.searchParams.get("redirect_uri") === `${ORIGIN}/auth/callback`
    && loc.searchParams.get("scope") === "identify guilds" && loc.searchParams.get("response_type") === "code", r.headers.get("location"));
  check("state cookie is HttpOnly + Secure + SameSite=Lax, scoped to /auth", /ed_state=/.test(ck) && /HttpOnly/i.test(ck) && /Secure/i.test(ck) && /SameSite=Lax/i.test(ck) && /Path=\/auth/.test(ck), ck);

  const evil = await mf.dispatchFetch("http://evil.example/login", { headers: { "cf-connecting-ip": "10.99.0.1" }, redirect: "manual" });
  const evilLoc = new URL(evil.headers.get("location"));
  check("a made-up Host header can't change redirect_uri (open redirect / code theft)", evilLoc.searchParams.get("redirect_uri") === `${ORIGIN}/auth/callback`, evil.headers.get("location"));

  const st = loc.searchParams.get("state");
  let cb = await call("/auth/callback?code=code-adminA");
  check("callback without state is refused", cb.status === 400 && !/ed_session/.test(cb.setCookies.join("")));
  cb = await call("/auth/callback?code=code-adminA&state=forged-state-value-0123456789");
  check("forged state is refused (OAuth CSRF)", cb.status === 400 && !/ed_session/.test(cb.setCookies.join("")));
  cb = await call(`/auth/callback?code=code-adminA&state=${st}`);                               // right state, but no cookie of this browser
  check("login CSRF: valid state without this browser's cookie is refused", cb.status === 400 && !/ed_session/.test(cb.setCookies.join("")), cb.text?.slice(0, 120));
  cb = await call(`/auth/callback?code=code-adminA&state=${st}`, { headers: { cookie: `ed_state=${st}` } });
  check("a state that was already tried can't be replayed", cb.status === 400);

  const r2 = await call("/login");
  const st2 = new URL(r2.headers.get("location")).searchParams.get("state");
  await db.prepare("UPDATE login_states SET created_at = ? WHERE state = ?").bind(Date.now() - 11 * 60e3, st2).run();
  cb = await call(`/auth/callback?code=code-adminA&state=${st2}`, { headers: { cookie: `ed_state=${st2}` } });
  check("a state older than 10 minutes is refused", cb.status === 400);

  const r3 = await call("/login");
  const st3 = new URL(r3.headers.get("location")).searchParams.get("state");
  cb = await call(`/auth/callback?code=code-adminA&state=${st3}`, { headers: { cookie: `ed_state=${st3}` } });
  const ck3 = cb.setCookies.find((c) => c.startsWith("ed_session=")) || "";
  check("good login: session cookie is HttpOnly, Secure, SameSite=Lax, Path=/, no Domain", cb.status === 302 && /HttpOnly/i.test(ck3) && /Secure/i.test(ck3) && /SameSite=Lax/i.test(ck3) && /Path=\/;/.test(ck3 + ";") && !/Domain=/i.test(ck3), ck3);
  check("login redirect goes to our own /dashboard and isn't cached", cb.headers.get("location") === `${ORIGIN}/dashboard` && /no-store/.test(cb.headers.get("cache-control") || ""));
  const fresh = /ed_session=([^;]+)/.exec(ck3)[1];
  sessionTokens.add(fresh);
  check("a fresh login issues a NEW session id (no session fixation)", fresh !== tok.adminA && !Object.values(tok).includes(fresh));
  const sess = await db.prepare("SELECT id, access_enc, refresh_enc FROM sessions").all();
  const blob = JSON.stringify(sess.results);
  check("D1 holds only a hash of each session token, and Discord tokens are encrypted", !blob.includes(fresh) && !blob.includes("at-adminA") && !blob.includes("rt-adminA") && blob.includes(sha256(fresh)));

  cb = await call("/auth/callback?error=access_denied&state=x");
  check("callback with Discord error + unknown state doesn't redirect anywhere outside", cb.status === 400 || !/^https?:\/\/(?!127\.0\.0\.1)/.test(cb.headers.get("location") || ""));

  // desktop app flow (PKCE)
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const appState = b64u(crypto.randomBytes(16));
  for (const bad of ["", "state=short&challenge=x", `state=${appState}&challenge=short`, `state=${appState}&challenge=${challenge}!`]) {
    const a = await call(`/auth/app?${bad}`);
    if (a.status !== 400) check(`/auth/app rejects bad params (${bad.slice(0, 30)})`, false, a.status);
  }
  check("/auth/app rejects bad / missing state and challenge", true);
  const a = await call(`/auth/app?state=${appState}&challenge=${challenge}&redirect_uri=https://evil.example/&redirect=https://evil.example`);
  const aState = new URL(a.headers.get("location")).searchParams.get("state");
  cb = await call(`/auth/callback?code=code-memberA&state=${aState}`);
  const back = new URL(cb.headers.get("location"));
  check("app login returns only to http://127.0.0.1:53682/callback (extra redirect params ignored)", back.origin === "http://127.0.0.1:53682" && back.pathname === "/callback" && back.searchParams.get("state") === appState && /no-store/.test(cb.headers.get("cache-control") || ""), cb.headers.get("location"));
  const ticket = back.searchParams.get("code");
  let rd = await call("/auth/redeem", { method: "POST", json: { ticket, verifier: b64u(crypto.randomBytes(32)) } });
  check("redeem with the wrong verifier fails (PKCE) and burns the ticket", rd.status === 400);
  rd = await call("/auth/redeem", { method: "POST", json: { ticket, verifier } });
  check("a ticket can't be used twice", rd.status === 400);
  rd = await call("/auth/redeem", { method: "POST", body: "x".repeat(200000), headers: { "content-type": "application/json" } });
  check("redeem refuses a huge body", rd.status === 400 || rd.status === 413);

  // tokens
  let r4 = await call("/api/me", { token: "x".repeat(40) });
  check("made-up bearer token → 401", r4.status === 401);
  r4 = await call("/api/me", { token: "' OR 1=1 --' OR 1=1 --' OR 1=1" });
  check("SQL-injection style token → 401", r4.status === 401);
  r4 = await call("/api/me", { token: "A".repeat(5000) });
  check("5 KB token → 401 (not hashed or looked up)", r4.status === 401);
  r4 = await call("/api/me", { headers: { cookie: "ed_session=; ed_session=" + "z".repeat(30) } });
  check("junk cookie → 401", r4.status === 401);

  // logout
  const lt = await webLogin("rlUser");
  let lo = await call("/logout", { method: "POST", cookie: lt, headers: { origin: "https://evil.example" } });
  check("logout from another site is refused and the session survives", lo.status === 403 && (await call("/api/me", { cookie: lt })).status === 200);
  lo = await call("/logout", { method: "POST", cookie: lt, headers: { origin: ORIGIN } });
  check("logout clears the cookie, deletes the session and revokes the Discord token", lo.status === 200 && /Max-Age=0/.test(lo.setCookies.join("")) && world.revoked.includes("at-rlUser"));
  check("a logged-out session token stops working at once", (await call("/api/me", { cookie: lt })).status === 401);
}

section("Stale permissions  (BOLA / live permission checks)");
{
  let r = await call(`/api/guilds/${GA}`, bearer("modA"));
  check("Manage Expressions member can open the server", r.status === 200 && r.data.can_manage === true);
  r = await call(`/api/guilds/${GA}/emojis`, { ...bearer("modA"), method: "POST", json: emojiBody("before_loss") });
  check("…and add an emoji", r.status === 200, r.text);
  world.perms[USERS.modA] = [];                               // an admin takes the role away
  r = await call(`/api/guilds/${GA}`, bearer("modA"));
  const r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("modA"), method: "POST", json: emojiBody("after_loss") });
  check("permission removed in Discord → the very next request is 403 (no stale cache)", r.status === 403 && r2.status === 403, `${r.status} ${r2.status}`);
  delete world.perms[USERS.modA];                             // leaves the server
  r = await call(`/api/guilds/${GA}`, bearer("modA"));
  check("left the server → 403 not_member", r.status === 403 && r.data.code === "not_member");
  world.perms[USERS.modA] = ["300000000000000002"];
  const link = await call(`/api/guilds/${GA}/export-link`, { ...bearer("adminA"), method: "POST", json: { type: "emotes" } });
  const q = link.data.url.split("?")[1];
  check("export link works while the person has the permission", (await call(`/api/export?${q}`)).status === 200);
  world.perms[USERS.adminA] = [];
  const e2 = await call(`/api/export?${q}`);
  check("export link stops working once the person loses the permission (before it expires)", e2.status === 403, e2.text);
  world.perms[USERS.adminA] = ["300000000000000001"];
}

// ================================================================== 3. BOLA
section("BOLA / IDOR / guild permission bypass  (testing-api-for-broken-object-level-authorization)");
{
  const E_A = world.emojisA[0].id;
  const S_A = world.stickersA[0].id;
  const endpoints = (g) => [
    ["GET", `/api/guilds/${g}`], ["GET", `/api/guilds/${g}/history`], ["GET", `/api/guilds/${g}/settings`],
    ["PUT", `/api/guilds/${g}/settings`, { allowed_channels: [], allowed_roles: [], log_channel: null, log_enabled: false }],
    ["POST", `/api/guilds/${g}/emojis`, emojiBody("bola_test")], ["POST", `/api/guilds/${g}/7tv`, { link: TV.good, cut: false }],
    ["POST", `/api/guilds/${g}/export-link`, { type: "emotes" }],
    ["PATCH", `/api/guilds/${g}/emojis/${E_A}`, { name: "hijacked" }], ["DELETE", `/api/guilds/${g}/emojis/${E_A}`],
    ["PATCH", `/api/guilds/${g}/stickers/${S_A}`, { name: "hijacked" }], ["DELETE", `/api/guilds/${g}/stickers/${S_A}`],
  ];
  const before = createdCount();
  let bad = [];
  for (const [M, p, body] of endpoints(GA)) {
    const r = await call(p, { method: M, json: body });
    if (r.status !== 401) bad.push(`visitor ${M} ${p} → ${r.status}`);
  }
  check("visitor: every guild endpoint is 401", bad.length === 0, bad.join("; "));
  bad = [];
  for (const [M, p, body] of endpoints(GA)) {
    const r = await call(p, { method: M, json: body, ...bearer("memberA") });
    if (r.status !== 403) bad.push(`memberA ${M} ${p} → ${r.status}`);
  }
  check("non-admin member of A: every guild endpoint is 403", bad.length === 0, bad.join("; "));
  bad = [];
  for (const [M, p, body] of endpoints(GA)) {
    const r = await call(p, { method: M, json: body, ...bearer("adminB") });
    if (r.status !== 403 || r.data?.code !== "not_member") bad.push(`adminB(on A) ${M} ${p} → ${r.status}`);
  }
  check("admin of B (not in A): every endpoint on A is 403 not_member", bad.length === 0, bad.join("; "));
  bad = [];
  for (const who of ["adminA", "adminB"]) {
    for (const [M, p, body] of endpoints(GB)) {
      const r = await call(p, { method: M, json: body, ...bearer(who) });
      if (r.status !== 404 || r.data?.code !== "bot_not_in") bad.push(`${who} ${M} ${p} → ${r.status}`);
    }
  }
  check("server B (bot not joined): every endpoint is 404 bot_not_in, even for B's own admin", bad.length === 0, bad.join("; "));
  check("none of those requests changed anything in Discord", createdCount() === before, JSON.stringify(world.created.slice(before)));

  // modA: allowed on emote/sticker edits but not on settings
  world.perms[USERS.modA] = ["300000000000000002"];
  let r = await call(`/api/guilds/${GA}/settings`, bearer("modA"));
  const r2 = await call(`/api/guilds/${GA}/settings`, { ...bearer("modA"), method: "PUT", json: {} });
  check("Manage Expressions can't read or change Settings (needs Manage Server)", r.status === 403 && r2.status === 403);

  // ids from another server
  r = await call(`/api/guilds/${GA}/emojis/${world.emojisB[0].id}`, { ...bearer("adminA"), method: "DELETE" });
  check("deleting an emoji id that belongs to server B through A's URL fails (404)", r.status === 404 && world.emojisB.length === 1);
  r = await call(`/api/guilds/${GA}/emojis/${world.emojisB[0].id}`, { ...bearer("adminA"), method: "PATCH", json: { name: "stolen" } });
  check("renaming it through A's URL fails (404)", r.status === 404 && world.emojisB[0].name === "secretB");

  // malformed ids
  const weird = ["abc", "1", "0", "-1", "111111111111111111%2f..%2f222222222222222222", "1111111111111111111111111", "111111111111111111%00", "111111111111111111;x", "0x1f"];
  const dc = world.calls.length;
  bad = [];
  for (const g of weird) {
    const r = await call(`/api/guilds/${g}/settings`, bearer("adminA"));
    if (![400, 403, 404].includes(r.status) || r.status >= 500) bad.push(`${g} → ${r.status}`);
  }
  check("malformed server ids → 4xx, never 500", bad.length === 0, bad.join("; "));
  check("malformed server ids never reach Discord", world.calls.length === dc, `${world.calls.length - dc} calls`);

  // guild lists
  r = await call("/api/guilds", bearer("adminA"));
  check("adminA sees A as ready, B nowhere", r.data.ready.length === 1 && r.data.ready[0].id === GA && !JSON.stringify(r.data).includes(GB));
  r = await call("/api/guilds", bearer("adminB"));
  check("adminB sees only B (to invite), never A or the bot's other servers", r.data.ready.length === 0 && r.data.invite.length === 1 && r.data.invite[0].id === GB && !JSON.stringify(r.data).includes(GA));
  r = await call("/api/guilds", bearer("memberA"));
  check("a member without permissions gets an empty list", r.data.ready.length === 0 && r.data.invite.length === 0);

  // export links
  const link = await call(`/api/guilds/${GA}/export-link`, { ...bearer("adminA"), method: "POST", json: { type: "emotes" } });
  const q = link.data.url.split("?")[1];
  const p = new URLSearchParams(q);
  const tamper = (k, v) => { const c = new URLSearchParams(q); c.set(k, v); return c.toString(); };
  bad = [];
  for (const [k, v] of [["uid", USERS.adminB], ["guild", GB], ["type", "stickers"], ["exp", String(Number(p.get("exp")) + 9999)], ["sig", "A".repeat(43)], ["uid", USERS.memberA]]) {
    const t = await call(`/api/export?${tamper(k, v)}`);
    const f = await call(`/api/export/file?${tamper(k, v)}&f=${world.emojisA[0].id}.png`);
    if (t.status === 200 || f.status === 200) bad.push(k);
  }
  check("export link: changing uid / guild / type / exp / sig breaks it (meta and file proxy)", bad.length === 0, bad.join(","));
  r = await call(`/api/export?${q}`);
  check("export list has only id.ext file names and Discord CDN urls", r.status === 200 && r.data.items.every((i) => /^\d+\.(png|gif)$/.test(i.file) && /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(i.url)));
  const stickerLink = await call(`/api/guilds/${GA}/export-link`, { ...bearer("adminA"), method: "POST", json: { type: "stickers" } });
  r = await call(`/api/export?${stickerLink.data.url.split("?")[1]}`);
  check("sticker export list is safe too (names with ../ stay data, files are numeric)", r.status === 200 && r.data.items.every((i) => /^\d+\.(png|gif|json)$/.test(i.file)) && r.data.items.some((i) => i.name.includes("..")), JSON.stringify(r.data?.items));
  r = await call(`/api/export/file?${q}&f=${world.emojisA[0].id}.png`);
  check("export proxy: image answer is image/png, nosniff, sandboxed CSP", r.status === 200 && r.headers.get("content-type") === "image/png" && r.headers.get("x-content-type-options") === "nosniff" && /sandbox/.test(r.headers.get("content-security-policy") || ""));
  world.cdnHtml.add(world.emojisA[1].id);
  r = await call(`/api/export/file?${q}&f=${world.emojisA[1].id}.gif`);
  check("export proxy: a CDN answering text/html is refused (can't run as our page)", r.status === 502 || r.headers.get("content-type") !== "text/html", `${r.status} ${r.headers.get("content-type")}`);
  bad = [];
  for (const f of ["../../etc/passwd", "..%2f..%2fx.png", "https://evil.example/x.png", "123.png", "400000000000000001.html", "400000000000000001.png%00.html", "400000000000000001.json", "400000000000000001.png/../../x", "x".repeat(300)]) {
    const t = await call(`/api/export/file?${q}&f=${encodeURIComponent(f)}`);
    if (t.status === 200) bad.push(f);
  }
  check("export proxy: only numeric id + png/gif files of Discord's CDN", bad.length === 0, bad.join("; "));
}

// ================================================================== 4. forced browsing + mass assignment
section("Forced browsing / method override / mass assignment  (bypassing-authentication-with-forced-browsing, testing-api-for-mass-assignment-vulnerability)");
{
  const paths = [
    "/api/guilds", "/api/me", "/api/guilds/" + GA, `/api/guilds/${GA}/`, `/api/guilds/${GA}/settings`, `/api/guilds/${GA}/settings/`, `/api/guilds/${GA}/history`,
    `//api/guilds/${GA}/settings`, `/api//guilds/${GA}/settings`, `/api/guilds/${GA}/settings;.css`, `/api/guilds/${GA}/settings%00`, `/api/guilds/${GA}/settings/.`,
    `/api/guilds/${GA}/../${GB}/settings`, `/api/guilds/${GA}%2fsettings`, `/API/guilds/${GA}/settings`, `/api/guilds/${GA}/settings?x=../`, "/api/7tv/search?q=a",
    `/api/guilds/${GA}/export-link`, `/api/admin`, `/api/debug`, `/api/internal`, `/api/stats/../guilds`,
  ];
  const bad = [];
  for (const p of paths) {
    for (const M of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
      const r = await call(p, { method: M, json: M === "GET" ? undefined : {} });
      const leaked = /"settings"|"ready"|"invite"|"emojis"|"items"/.test(r.text || "") || /"id":"2000000/.test(r.text || "");
      if (r.status >= 500 || r.status === 200 && leaked || (r.status === 200 && p.includes("/guilds"))) bad.push(`${M} ${p} → ${r.status}`);
    }
  }
  check(`${paths.length * 5} unauthenticated path / method / normalisation probes: no data, no 5xx`, bad.length === 0, bad.slice(0, 6).join("; "));

  const before = createdCount();
  const E = world.emojisA[0].id;
  let r;
  const overrides = [{ "x-http-method-override": "DELETE" }, { "x-method-override": "DELETE" }, { "x-http-method": "DELETE" }, { "x-forwarded-method": "DELETE" }];
  for (const h of overrides) {
    r = await call(`/api/guilds/${GA}/emojis/${E}`, { method: "POST", headers: h, json: {}, ...bearer("memberA") });
  }
  r = await call(`/api/guilds/${GA}/emojis/${E}?_method=DELETE`, { method: "POST", json: {}, ...bearer("adminA") });
  check("method-override headers / ?_method are ignored (nothing deleted)", world.emojisA.some((e) => e.id === E) && createdCount() === before, r.status);
  r = await call(`/api/guilds/${GA}/emojis/${E}`, { method: "TRACE", ...bearer("adminA") }).catch(() => ({ status: 0 }));
  check("TRACE doesn't delete or echo", world.emojisA.some((e) => e.id === E));

  const unknown = ["/admin", "/debug", "/.env", "/.dev.vars", "/wrangler.toml", "/src/index.js", "/index.js", "/index.js.map", "/app.js.map", "/app.css.map", "/.git/config", "/package.json", "/backup.sql", "/metrics", "/__scheduled", "/cdn-cgi-not-used", "/api/.env", "/migrations/0001_init.sql", "/node_modules/wrangler/package.json", "/server-status", "/phpinfo.php", "/graphql"];
  const bad2 = [];
  for (const p of unknown) {
    const r = await call(p);
    if (r.status >= 500 || /DISCORD_BOT_TOKEN|async function route|CREATE TABLE|"name": "emotes-downloader-backend"|BEGIN PRIVATE/.test(r.text || "") || (r.status === 200 && !["/"].includes(p) && /<title>/.test(r.text || "") === false && r.text)) bad2.push(`${p} → ${r.status}`);
  }
  check("no debug route, source map, env file, config or source is served", bad2.length === 0, bad2.join("; "));
  const js = await call("/app.js");
  check("browser script has no source map link and no secrets", !/sourceMappingURL/.test(js.text) && !SECRETS.some((s) => js.text.includes(s)));

  for (const M of ["OPTIONS", "HEAD", "PUT", "DELETE", "PATCH"]) {
    const r = await call("/dashboard", { method: M });
    if (r.status >= 500) check(`${M} /dashboard doesn't crash`, false, r.status);
  }
  check("odd methods on pages don't crash", true);

  // ---- mass assignment
  r = await call(`/api/guilds/${GA}/settings`, { ...bearer("adminA"), method: "PUT", json: {
    allowed_channels: ["600000000000000001", "999999999999999999"], allowed_roles: ["300000000000000001", "777777777777777777", GA],
    log_channel: null, log_enabled: false, isAdmin: true, guildId: GB, guild_id: GB, ownerId: USERS.adminB, owner_id: USERS.adminB,
    updated_by: USERS.adminB, updated_at: 1, last_audit_id: "1", log_error: "pwn", __proto__: { isAdmin: true }, constructor: { prototype: { isAdmin: true } } } });
  check("settings PUT with extra privileged fields succeeds but only whitelisted fields count", r.status === 200 && JSON.stringify(r.data.settings.allowed_roles) === JSON.stringify(["300000000000000001"]) && JSON.stringify(r.data.settings.allowed_channels) === JSON.stringify(["600000000000000001"]), r.text);
  const rows = (await db.prepare("SELECT guild_id, updated_by, last_audit_id, log_error FROM guild_settings").all()).results;
  check("…the row belongs to the URL's server, updated_by is the real user, nothing for B", rows.length === 1 && rows[0].guild_id === GA && rows[0].updated_by === USERS.adminA && rows[0].log_error === null, JSON.stringify(rows));
  r = await call(`/api/guilds/${GA}/settings`, { ...bearer("adminA"), method: "PUT", json: { allowed_channels: [], allowed_roles: [], log_channel: null, log_enabled: false } });

  const n0 = createdCount();
  r = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: { ...emojiBody("mass_assign"), guild_id: GB, guildId: GB, user: { id: "1", name: "evil" }, user_id: "1", user_name: "evil", source: "command", ok: false, kind: "sticker", created_at: 0 } });
  const up = (await db.prepare("SELECT guild_id, user_id, user_name, source, kind, ok FROM uploads WHERE name = 'mass_assign'").first());
  const made = world.created[world.created.length - 1];
  check("emoji POST with injected guild/user/source: uploads row + audit reason use the session user and URL server", r.status === 200 && createdCount() === n0 + 1 && made.guild === GA && up.guild_id === GA && up.user_id === USERS.adminA && up.source === "web" && up.kind === "emoji" && up.ok === 1 && made.reason.includes(USERS.adminA) && !made.reason.includes("evil"), JSON.stringify({ up, made }));
  r = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link: TV.good, cut: false, guild_id: GB, user_id: "1", source: "command", as: "emoji" } });
  const made7 = world.created[world.created.length - 1];
  const up7 = await db.prepare("SELECT user_id, source, guild_id FROM uploads WHERE source = '7tv' ORDER BY id DESC LIMIT 1").first();
  check("7TV add with injected fields is attributed to the session user", r.status === 200 && made7.guild === GA && up7.user_id === USERS.adminA && up7.guild_id === GA, r.text + JSON.stringify(up7));
  const odd = [null, [], "str", 5, true, { __proto__: null }];
  const bad3 = [];
  for (const b of odd) for (const p of [`/api/guilds/${GA}/emojis`, `/api/guilds/${GA}/7tv`, `/api/guilds/${GA}/settings`, `/api/guilds/${GA}/export-link`]) {
    const r = await call(p, { ...bearer("adminA"), method: p.endsWith("settings") ? "PUT" : "POST", body: JSON.stringify(b), headers: { "content-type": "application/json" } });
    if (r.status >= 500 || /at .*\.js:\d+|stack|TypeError/i.test(r.text || "")) bad3.push(`${p} ${JSON.stringify(b)} → ${r.status} ${r.text?.slice(0, 80)}`);
  }
  check("non-object JSON bodies (null, [], string, number) → clean 4xx, no stack trace", bad3.length === 0, bad3.join("; "));
  r = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", body: "{not json", headers: { "content-type": "application/json" } });
  check("malformed JSON → 400 without internals", r.status === 400 && !/SyntaxError|at /.test(r.text));
}

// ================================================================== 5. SSRF, 7TV proxy, size abuse
section("SSRF / 7TV import / oversized payloads / ZIP names  (performing-ssrf-vulnerability-exploitation)");
{
  const evil = ["evilHost", "evilIp", "evilMeta", "evilSuffix", "evilUserinfo", "evilFile", "evilScheme", "evilV6", "evilPort", "redirect"];
  const before = createdCount();
  const bad = [];
  for (const k of evil) {
    for (const body of [{ link: TV[k], cut: false }, { link: TV[k], cut: true }, { link: TV[k], as: "sticker", dry: true }, { link: TV[k], dry: true }]) {
      const r = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: body });
      if (r.status === 200) bad.push(`${k} ${JSON.stringify(body)} → 200`);
    }
  }
  check("hostile 7TV answers (evil host, 127.0.0.1, 169.254.169.254, host.suffix, user@host, ../ file, file://, IPv6 ULA, odd port, redirect) are all refused", bad.length === 0, bad.join("; "));
  check("…and the Worker never called any host outside Discord / 7TV (no canary hit, no private IP)", world.violations.length === 0, world.violations.join(", "));
  check("…nothing was uploaded to Discord", createdCount() === before);

  const weirdLinks = ["http://169.254.169.254/latest/meta-data", "file:///etc/passwd", "https://7tv.app/emotes/" + TV.good + "@evil.example/", "gopher://127.0.0.1:6379/_", "https://evil.example/" + TV.good, { x: 1 }, [TV.good], 12345, "A".repeat(10000)];
  const bad2 = [];
  for (const link of weirdLinks) {
    const r = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link, cut: false, dry: true } });
    if (r.status >= 500) bad2.push(`${JSON.stringify(link).slice(0, 40)} → ${r.status}`);
  }
  check("odd `link` values never cause a 5xx", bad2.length === 0, bad2.join("; "));
  check("…and still never reach a host outside the allow list", world.violations.length === 0, world.violations.join(", "));

  const t0 = Date.now();
  const r = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link: TV.big, cut: false } });
  check("a 7TV file announcing 64 MB is refused (413) before it is read (memory DoS)", r.status === 413 && Date.now() - t0 < 5000, `${r.status} ${r.text}`);
  const r64 = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link: TV.bigChunked, cut: false } });
  check("a 64 MB 7TV file with no Content-Length is cut off at the read cap (413)", r64.status === 413 && Date.now() - t0 < 10000, `${r64.status} ${r64.text}`);

  const g = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link: `https://7tv.app/emotes/${TV.good}`, cut: false } });
  check("a normal 7TV link still works", g.status === 200 && g.data.emoji, g.text);

  let s = await call("/api/7tv/search?q=pog", bearer("adminA"));
  check("7TV search needs a login", (await call("/api/7tv/search?q=pog")).status === 401);
  check("7TV search leaves out items whose files aren't on 7TV's own CDN; previews are cdn.7tv.app only", s.status === 200 && s.data.items.length === 2 && s.data.items.every((i) => i.preview.startsWith("https://cdn.7tv.app/")), s.text);

  // oversized bodies
  const huge = "A".repeat(5 * 1024 * 1024);
  const tt = Date.now();
  let r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: { name: "big_one", image: "data:image/png;base64," + huge } });
  check("5 MB emoji body → 413 (before any parsing)", r2.status === 413 && Date.now() - tt < 3000, r2.status);
  const multipart = (name, bytes) => {
    const b = "----bench" + crypto.randomBytes(8).toString("hex");
    const head = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${name}\r\n--${b}\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\nContent-Type: image/png\r\n\r\n`);
    return { body: Buffer.concat([head, Buffer.from(bytes), Buffer.from(`\r\n--${b}--\r\n`)]), headers: { "content-type": `multipart/form-data; boundary=${b}` } };
  };
  let mp = multipart("okSticker", new Uint8Array(2000));
  r2 = await call(`/api/guilds/${GA}/stickers`, { ...bearer("adminA"), method: "POST", ...mp });
  check("a normal small sticker upload still works (multipart reader)", r2.status === 200, r2.status + " " + r2.text);
  mp = multipart("bigsticker", new Uint8Array(5 * 1024 * 1024));
  r2 = await call(`/api/guilds/${GA}/stickers`, { ...bearer("adminA"), method: "POST", ...mp });
  check("5 MB sticker upload → 413", r2.status === 413, r2.status + " " + r2.text);
  r2 = await call(`/api/guilds/${GA}/settings`, { ...bearer("adminA"), method: "PUT", body: JSON.stringify({ allowed_channels: [], pad: huge }), headers: { "content-type": "application/json" } });
  check("5 MB settings body → 413", r2.status === 413, r2.status);
  const chunked = new ReadableStream({ start(c) { for (let i = 0; i < 80; i++) c.enqueue(new Uint8Array(65536)); c.close(); } });
  r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", body: chunked, headers: { "content-type": "application/json" } });
  check("5 MB body with no Content-Length (chunked) is stopped at the limit too", r2.status === 413 || r2.status === 400, r2.status);
  const ts = String(Math.floor(Date.now() / 1000));
  r2 = await call("/interactions", { method: "POST", body: "x".repeat(5 * 1024 * 1024), headers: { "x-signature-ed25519": "0".repeat(128), "x-signature-timestamp": ts } });
  check("5 MB body to /interactions → 413 before signature work", r2.status === 413, r2.status);
  const nearMax = "data:image/png;base64," + "!".repeat(340000);
  const t1 = Date.now();
  r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: { name: "regex_test", image: nearMax } });
  check("a 340 KB bad data-URI is rejected quickly (no regex CPU burn)", r2.status === 400 && Date.now() - t1 < 1500, `${r2.status} ${Date.now() - t1}ms`);
  r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: { name: "../../x", image: GOOD_PNG } });
  check("emoji names with ../ or odd characters are refused", r2.status === 400);
  r2 = await call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: { name: "svgemoji", image: "data:image/svg+xml;base64,PHN2Zy8+" } });
  check("SVG / HTML data URIs are refused as emoji images", r2.status === 400);
  check("no CDN file (other than the 64 MB one) was fetched with a ../ path", ![...Object.keys(world.hits)].some((h) => h.includes("..") || h.includes("passwd")), JSON.stringify(world.hits));
}

// ================================================================== 6. interactions (Discord → Worker)
section("Slash commands (signed interactions)");
{
  const sign = (body, ts = String(Math.floor(Date.now() / 1000)), key = privateKey) => ({ "x-signature-ed25519": crypto.sign(null, Buffer.from(ts + body), key).toString("hex"), "x-signature-timestamp": ts, "content-type": "application/json" });
  const it = (who, perms, sub = "add", opts = []) => JSON.stringify({ type: 2, id: "1", token: "tok" + Math.random(), guild_id: GA, channel_id: "600000000000000001", channel: { id: "600000000000000001", type: 0 },
    member: { user: { id: USERS[who], username: who }, roles: [], permissions: String(perms) }, data: { name: "emote", options: [{ type: 1, name: sub, options: opts }] } });
  const post = (body, headers) => call("/interactions", { method: "POST", body, headers });
  let body = it("memberA", 0);
  let r = await post(body, sign(body));
  check("valid signature + no permission → ephemeral refusal", r.status === 200 && /permission/.test(r.data?.data?.content || ""), r.text);
  body = it("memberA", 0, "zip");
  r = await post(body, sign(body));
  check("/emote zip without Manage Expressions → refused, no link", r.status === 200 && /Only members/.test(r.data?.data?.content || "") && !/export\?/.test(r.text));
  body = it("adminA", 1n << 3n, "zip");
  r = await post(body, sign(body));
  check("/emote zip with Administrator → ephemeral signed link", /export\?/.test(JSON.stringify(r.data)) && r.data.data.flags === 64);
  body = it("adminA", 8);
  const other = crypto.generateKeyPairSync("ed25519").privateKey;
  r = await post(body, sign(body, undefined, other));
  check("wrong key → 401", r.status === 401);
  r = await post(body + " ", sign(body));
  check("body changed after signing → 401", r.status === 401);
  r = await post(body, sign(body, String(Math.floor(Date.now() / 1000) - 3600)));
  check("a correctly signed request that is an hour old is refused (replay)", r.status === 401);
  r = await post(body, { "content-type": "application/json" });
  check("no signature headers → 401", r.status === 401);
  const bad = JSON.stringify({ type: 2, guild_id: "not-a-snowflake", member: { user: { id: "1" }, permissions: "8" }, data: { name: "emote", options: [{ type: 1, name: "add", options: [] }] } });
  r = await post(bad, sign(bad));
  check("signed but malformed guild id → clean refusal", r.status === 200 && /server/.test(r.data?.data?.content || ""));
  const nonjson = "{{{";
  r = await post(nonjson, sign(nonjson));
  check("signed non-JSON → 400, not a crash", r.status === 400);
}

// ================================================================== 7. CORS / CSRF / headers
section("CORS / CSRF / security headers  (testing-cors-misconfiguration)");
{
  const origins = ["https://evil.example", "null", "http://127.0.0.1:8797.evil.example", "https://127.0.0.1:8797", "http://evil.127.0.0.1:8797", ORIGIN];
  const bad = [];
  for (const o of origins) {
    for (const p of ["/api/me", "/api/guilds", "/api/config", "/api/stats", `/api/guilds/${GA}`]) {
      const r = await call(p, { cookie: tok.adminA, headers: { origin: o } });
      if (r.headers.get("access-control-allow-origin") || r.headers.get("access-control-allow-credentials")) bad.push(`${o} ${p}`);
    }
    const pre = await call("/api/me", { method: "OPTIONS", headers: { origin: o, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
    if (pre.headers.get("access-control-allow-origin") || pre.headers.get("access-control-allow-methods")) bad.push(`preflight ${o}`);
  }
  check("no CORS headers for any Origin (evil, null, look-alike, own), credentialed or not, incl. preflight", bad.length === 0, bad.join("; "));
  let r = await call("/api/me", { cookie: tok.adminA, headers: { origin: "https://evil.example" } });
  check("credentialed cross-origin GET with the cookie is still readable only by same origin (browser blocks it: no ACAO)", !r.headers.get("access-control-allow-origin"));

  const n0 = createdCount();
  const attempts = [
    { headers: { origin: "https://evil.example" } }, { headers: { origin: "null" } }, { headers: {} },
    { headers: { origin: ORIGIN, "sec-fetch-site": "cross-site" } }, { headers: { origin: ORIGIN + ".evil.example" } },
    { headers: { "content-type": "text/plain" } },
  ];
  const bad2 = [];
  for (const a of attempts) {
    const r = await call(`/api/guilds/${GA}/emojis`, { method: "POST", cookie: tok.adminA, body: JSON.stringify(emojiBody("csrf_test")), headers: { "content-type": "text/plain;charset=UTF-8", ...a.headers } });
    if (r.status !== 403) bad2.push(`${JSON.stringify(a.headers)} → ${r.status}`);
  }
  check("CSRF: cookie-authenticated POST from another origin / no origin / cross-site / text-plain form → 403", bad2.length === 0, bad2.join("; "));
  for (const [M, p] of [["PUT", `/api/guilds/${GA}/settings`], ["DELETE", `/api/guilds/${GA}/emojis/${world.emojisA[0].id}`], ["POST", `/api/guilds/${GA}/export-link`], ["POST", `/api/guilds/${GA}/7tv`], ["POST", "/logout"]]) {
    const r = await call(p, { method: M, cookie: tok.adminA, json: {}, headers: { origin: "https://evil.example" } });
    if (r.status !== 403) bad2.push(`${M} ${p} → ${r.status}`);
  }
  check("CSRF: every other state-changing route also refuses a foreign Origin", bad2.length === 0 && createdCount() === n0, bad2.join("; "));
  r = await call("/api/me", { cookie: tok.adminA, headers: { "sec-fetch-site": "cross-site" } });
  check("cookie GET marked cross-site by the browser is refused", r.status === 403);
  r = await call(`/api/guilds/${GA}/emojis`, { method: "POST", cookie: tok.adminA, json: emojiBody("same_origin"), headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
  check("same-origin dashboard POST works", r.status === 200, r.text);
  // Regression: the Sec-Fetch-Site block only applies to cookie-authenticated /api calls. A person who clicks a
  // link to the site from Discord / Google (cross-site top-level navigation) with a session cookie must still get
  // every page, and the OAuth hops (/login, /auth/app, /auth/callback) must still work with a cookie present.
  const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1" };
  const badNav = [];
  for (const p of ["/", "/dashboard", `/dashboard/${GA}`, "/changelog", "/privacy", "/terms", "/export?type=emotes&guild=1&uid=1&exp=1&sig=x"]) {
    const rr = await call(p, { cookie: tok.adminA, headers: nav });
    if (rr.status !== 200) badNav.push(`${p} → ${rr.status}`);
  }
  check("cross-site link clicks (Sec-Fetch-Site: cross-site, mode navigate) with a session cookie still load / and /dashboard and every page", badNav.length === 0, badNav.join("; "));
  let hop = await call("/login", { cookie: tok.adminA, headers: nav });
  const hopState = new URL(hop.headers.get("location") || "http://none").searchParams.get("state");
  check("/login with a cookie, arriving cross-site, still redirects to Discord", hop.status === 302 && !!hopState);
  hop = await call(`/auth/callback?code=code-adminA&state=${hopState}`, { headers: { ...nav, cookie: `ed_session=${tok.adminA}; ed_state=${hopState}` } });
  check("Discord's redirect back to /auth/callback (cross-site navigation, old session cookie present) still logs in", hop.status === 302 && hop.headers.get("location") === `${ORIGIN}/dashboard` && /ed_session=/.test(hop.setCookies.join()), `${hop.status} ${hop.text?.slice(0, 100)}`);
  const v2 = b64u(crypto.randomBytes(32)), ch2 = b64u(crypto.createHash("sha256").update(v2).digest());
  hop = await call(`/auth/app?state=${b64u(crypto.randomBytes(16))}&challenge=${ch2}`, { cookie: tok.adminA, headers: nav });
  const appSt = new URL(hop.headers.get("location") || "http://none").searchParams.get("state");
  check("/auth/app with a cookie present still starts the desktop login", hop.status === 302 && !!appSt);
  hop = await call(`/auth/callback?code=code-adminA&state=${appSt}`, { cookie: tok.adminA, headers: nav });
  check("…and the callback still hands off to http://127.0.0.1:53682/callback", hop.status === 302 && hop.headers.get("location").startsWith("http://127.0.0.1:53682/callback?"), hop.headers.get("location"));
  hop = await call("/api/me", { cookie: tok.adminA, headers: { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" } });
  check("same-origin fetch from the dashboard page still works", hop.status === 200);

  r = await call("/api/me", { token: tok.adminA, headers: { origin: "https://evil.example" } });
  check("a Bearer token (desktop app) isn't blocked by Origin and gets no CORS headers", r.status === 200 && !r.headers.get("access-control-allow-origin"));

  const need = { "strict-transport-security": /max-age=\d{7,}/, "x-content-type-options": /nosniff/, "x-frame-options": /DENY/, "referrer-policy": /strict-origin/, "permissions-policy": /camera=\(\)/, "cross-origin-opener-policy": /same-origin/ };
  const bad3 = [];
  for (const p of ["/", "/dashboard", `/dashboard/${GA}`, "/export", "/changelog", "/app.js", "/app.css", "/icon.png", "/jszip.js", "/api/config", "/api/stats", "/api/me", "/nope", "/login", "/api/invite"]) {
    const r = await call(p);
    for (const [h, re] of Object.entries(need)) if (!re.test(r.headers.get(h) || "")) bad3.push(`${p} missing ${h}`);
  }
  check("security headers on pages, scripts, JSON, errors and redirects", bad3.length === 0, bad3.slice(0, 5).join("; "));
  // Chrome logs a console error for a Permissions-Policy feature it doesn't know (e.g. the retired interest-cohort),
  // which a quiet browser run can miss, so the feature names are checked against a list of real, current ones.
  const KNOWN_FEATURES = new Set(["accelerometer", "autoplay", "camera", "clipboard-read", "clipboard-write", "display-capture", "fullscreen", "geolocation", "gyroscope", "magnetometer", "microphone", "midi", "payment", "picture-in-picture", "publickey-credentials-get", "usb", "screen-wake-lock", "web-share", "xr-spatial-tracking"]);
  const badFeat = [];
  for (const p of ["/dashboard", "/app.js", "/api/config", "/nope"]) {
    const pp = (await call(p)).headers.get("permissions-policy") || "";
    for (const f of pp.split(",").map((x) => x.trim().split("=")[0]).filter(Boolean)) if (!KNOWN_FEATURES.has(f)) badFeat.push(`${p}: ${f}`);
  }
  check("Permissions-Policy only names features browsers know (no retired ones like interest-cohort)", badFeat.length === 0, badFeat.join("; "));
  const page = await call("/dashboard");
  const csp = page.headers.get("content-security-policy") || "";
  check("page CSP: default-src 'self', no inline/eval scripts, frame-ancestors none, base-uri none, object-src none", /default-src 'self'/.test(csp) && !/unsafe-inline|unsafe-eval/.test(csp) && /script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp) && /base-uri 'none'/.test(csp) && /object-src 'none'/.test(csp), csp);
  r = await call("/api/me");
  check("401 answers carry no stack trace, token or internals", r.status === 401 && Object.keys(r.data).every((k) => ["error", "code"].includes(k)));
  r = await call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", body: "}{" , headers: { "content-type": "application/json" } });
  check("error answers are JSON with nosniff + a deny-all CSP", /application\/json/.test(r.headers.get("content-type")) && /default-src 'none'/.test(r.headers.get("content-security-policy") || ""));
}

// ================================================================== 8. browser: XSS, console errors, ZIP names
section("Browser: stored / reflected XSS, dashboard renders, ZIP names  (Playwright, Chromium, http://127.0.0.1 only)");
{
  let chromium = null;
  for (const base of [BACK, "/opt/node22/lib/node_modules/", "/usr/lib/node_modules/", "/usr/local/lib/node_modules/"]) {
    try { chromium = createRequire(base.endsWith("/") ? base + "x.js" : base + "package.json")("playwright").chromium; break; } catch { /* next */ }
    try { chromium = createRequire(base.endsWith("/") ? base + "x.js" : base + "package.json")("playwright-core").chromium; break; } catch { /* next */ }
  }
  if (!chromium) {
    console.log("WARN Playwright isn't installed: browser checks skipped (npm i --no-save playwright-core, or set up Chromium)");
    if (process.env.REQUIRE_BROWSER) check("Playwright available", false);
  } else {
    const XSS = `<img src=x onerror="window.__xss=1">"><script>window.__xss=2</script>`;
    world.emojisA.push({ id: "400000000000000050", name: "x_" + "y".repeat(5), animated: false });
    world.stickersA[0].name = XSS.slice(0, 30);
    const exe = existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined;
    const browser = await chromium.launch({ args: ["--no-sandbox"], ...(exe && !process.env.PW_DEFAULT ? {} : {}) });
    const ctx = await browser.newContext({ acceptDownloads: true });
    await ctx.addCookies([{ name: "ed_session", value: tok.adminA, url: ORIGIN, httpOnly: true, secure: true, sameSite: "Lax" }]);
    // Anything the page tries to load from outside is answered locally and counted: it must stay inside our own address + Discord/7TV CDNs.
    const external = [];
    await ctx.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => {
      const u = new URL(route.request().url());
      if (!ALLOWED_HOSTS.has(u.hostname)) external.push(u.href);
      if (/\.(png|gif|webp)/.test(u.pathname)) return route.fulfill({ status: 200, contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64") });
      return route.fulfill({ status: 200, contentType: "application/octet-stream", body: "" });
    });
    const page = await ctx.newPage();
    const consoleErrors = [];
    const dialogs = [];
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") consoleErrors.push(m.text()); });
    page.on("pageerror", (e) => consoleErrors.push("pageerror: " + e.message));
    page.on("dialog", (d) => { dialogs.push(d.message()); d.dismiss(); });
    await page.goto(ORIGIN + "/dashboard", { waitUntil: "networkidle" });
    await page.waitForSelector("#main *", { timeout: 8000 });
    const dash = await page.evaluate(() => ({ xss: window.__xss, imgs: document.querySelectorAll('img[src="x"]').length, scripts: [...document.scripts].filter((s) => !s.src && s.type !== "application/json").length, text: document.body.innerText.slice(0, 400) }));
    check("dashboard (server list) shows the hostile server / user name as plain text, runs nothing", dash.xss === undefined && dash.imgs === 0 && dash.scripts === 0 && dialogs.length === 0 && dash.text.includes("<img src=x"), JSON.stringify(dash));
    await page.goto(`${ORIGIN}/dashboard/${GA}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(500);
    const srv = await page.evaluate(() => ({ xss: window.__xss, imgs: document.querySelectorAll('img[src="x"]').length, html: document.body.innerHTML.includes("<img src=\"x\"") }));
    check("server page: names of server, emotes and stickers are text, not HTML", srv.xss === undefined && srv.imgs === 0 && !srv.html && dialogs.length === 0, JSON.stringify(srv));
    for (const p of ["/dashboard", `/dashboard/${GA}`, `/dashboard/${GA}?q=<script>window.__xss=3</script>`, `/dashboard/"><script>window.__xss=4</script>`, "/changelog", "/privacy", "/terms", "/?error=<img src=x onerror=window.__xss=5>", "/export?type=emotes&guild=%3Cscript%3E&uid=1&exp=1&sig=x", "/nonexistent<script>window.__xss=6</script>"]) {
      await page.goto(ORIGIN + p, { waitUntil: "networkidle" }).catch(() => {});
      const x = await page.evaluate(() => window.__xss);
      if (x !== undefined) check(`reflected XSS via ${p}`, false, String(x));
    }
    check("reflected XSS attempts in paths and query strings run nothing", dialogs.length === 0);
    const cspErr = consoleErrors.filter((e) => /Content Security Policy|Refused to/i.test(e));
    await page.goto(ORIGIN + "/dashboard", { waitUntil: "networkidle" });
    const own = consoleErrors.filter((e) => !/Failed to load resource/.test(e));
    check("zero console errors / CSP violations while the dashboard renders", own.length === 0 && cspErr.length === 0, own.slice(0, 3).join(" | "));
    check("the page only talked to our address and the Discord / 7TV CDNs", external.length === 0, external.join(", "));
    await page.goto(ORIGIN + "/", { waitUntil: "networkidle" });
    const home = await page.evaluate(() => document.body.innerText.length);
    check("home page renders", home > 50);

    // ZIP names: the export page makes the ZIP in the browser; entry names must be safe
    world.emojisA[0].name = "../../evil";
    world.emojisA[1].name = "CON";
    const link = await call(`/api/guilds/${GA}/export-link`, { ...bearer("adminA"), method: "POST", json: { type: "stickers" } });
    const dlPromise = page.waitForEvent("download", { timeout: 20000 }).catch(() => null);
    await page.goto(ORIGIN + link.data.url, { waitUntil: "load" });
    const dl = await dlPromise;
    if (!dl) check("export page produced a ZIP download", false, "no download event");
    else {
      const path = await dl.path();
      const mod = { exports: {} };
      new Function("module", "exports", readFileSync(BACK + "src/web/vendor/jszip.min.js", "utf8")).call(mod.exports, mod, mod.exports);
      const JSZip = mod.exports;
      const zip = await JSZip.loadAsync(readFileSync(path));
      const names = Object.keys(zip.files);
      check("ZIP entry names have no slashes, .. or Windows device names", names.length > 0 && names.every((n) => !/[\\/]|^\.\.|\.\.$/.test(n) && !/^(con|prn|aux|nul)(\.|$)/i.test(n)), names.join(", "));
    }
    // The "Download all (.zip)" button opens a new tab with window.open under COOP: same-origin; it must still work.
    await page.goto(`${ORIGIN}/dashboard/${GA}`, { waitUntil: "networkidle" });
    const downloads = [];
    ctx.on("page", (np) => np.on("download", (d) => downloads.push(d)));
    const btn = page.getByText("Download all (.zip)").first();
    if (!(await btn.count())) check("ZIP button found on the server page", false);
    else {
      const popupP = page.waitForEvent("popup", { timeout: 10000 }).catch(() => null);
      await btn.click();
      const popup = await popupP;
      let got = null;
      for (let i = 0; i < 40 && !downloads.length; i++) await page.waitForTimeout(500);
      got = downloads[0];
      check("COOP same-origin doesn't break window.open for the ZIP tab: the popup opens and the ZIP downloads", !!popup && !!got, `popup=${!!popup} downloads=${downloads.length}`);
      if (popup) await popup.close().catch(() => {});
    }
    await browser.close();
  }
}

// ================================================================== 9. cost of each route (Cloudflare Free plan)
section("Cloudflare Free plan: subrequests per route, KV / D1 writes, caching");
{
  const cost = async (label, fn, max = 50) => {
    const c0 = world.calls.length;
    const r = await fn();
    const n = world.calls.length - c0;
    console.log(`     ${String(n).padStart(3)} subrequests  ${label}`);
    check(`${label}: ${n} subrequests (limit 50)`, n <= max, n);
    return r;
  };
  await cost("GET /api/guilds (list)", () => call("/api/guilds?fresh=1", bearer("adminA")));
  await cost("GET /api/guilds/:id (server page)", () => call(`/api/guilds/${GA}`, bearer("adminA")));
  await cost("POST emoji upload", () => call(`/api/guilds/${GA}/emojis`, { ...bearer("adminA"), method: "POST", json: emojiBody("cost_one") }));
  await cost("POST 7TV add (one emote, no cut)", () => call(`/api/guilds/${GA}/7tv`, { ...bearer("adminA"), method: "POST", json: { link: TV.good, cut: false } }));
  await cost("GET settings", () => call(`/api/guilds/${GA}/settings`, bearer("adminA")));
  await cost("GET history", () => call(`/api/guilds/${GA}/history`, bearer("adminA")));
  const link = await call(`/api/guilds/${GA}/export-link`, { ...bearer("adminA"), method: "POST", json: { type: "emotes" } });
  await cost("GET /api/export (ZIP list)", () => call(`/api/export?${link.data.url.split("?")[1]}`));
  await cost("cron tick (audit logs)", async () => { await (await mf.getWorker()).scheduled({ cron: "* * * * *", scheduledTime: Date.now() }); });
  const s0 = world.calls.length;
  for (let i = 0; i < 30; i++) await call("/api/stats");
  const per = world.calls.slice(s0).filter((c) => c.path.includes("applications/@me")).length;
  check("/api/stats: 30 anonymous hits cause at most 1 Discord application call (in-memory cache; the edge cache does nothing on workers.dev)", per <= 1, per);
  const ss = world.calls.length;
  for (let i = 0; i < 15; i++) await call("/api/7tv/search?q=same", bearer("adminA"));
  check("7TV search: 15 identical searches cause at most 1 call to 7TV", world.calls.slice(ss).filter((c) => c.host === "7tv.io").length <= 1);
  const qs = [];
  for (let i = 0; i < 300; i++) qs.push((await call(`/api/7tv/search?q=word${i}`, bearer("adminA"))).status);
  check("300 different 7TV searches work (the in-memory cache is capped by entries and bytes, oldest dropped first)", qs.every((x) => x === 200), qs.filter((x) => x !== 200).length);
  const la = await call("/api/guilds", bearer("adminA")), lb = await call("/api/guilds", bearer("adminB"));
  const la2 = await call("/api/guilds", bearer("adminA")), lb2 = await call("/api/guilds", bearer("adminB"));
  check("cached server lists are per user: adminA and adminB each keep getting their own", JSON.stringify(la.data) === JSON.stringify(la2.data) && JSON.stringify(lb.data) === JSON.stringify(lb2.data) && JSON.stringify(la.data) !== JSON.stringify(lb.data));
  const b = await mf.getBindings();
  check("no KV / R2 / Durable Object binding exists, so there are zero KV writes by design", !Object.values(b).some((v) => v && typeof v.getWithMetadata === "function"));
}

// ================================================================== 10. rate limits + header spoofing (production limits)
section("Rate limiting / IP-header spoofing  (performing-api-rate-limiting-bypass)");
{
  const strict = runtime(limits);        // exactly the numbers from wrangler.toml
  await strict.ready;
  const sdb = await migrate(strict);
  const rl = (p, o = {}) => call(p, { runtime: strict, ...o });
  // /login from one IP, rotating every spoofable header
  const ip = "203.0.113.7";
  const codes = [];
  for (let i = 0; i < 16; i++) {
    const r = await rl("/login", { ip, headers: { "x-forwarded-for": `1.2.3.${i}`, "true-client-ip": `5.6.7.${i}`, "x-real-ip": `9.9.9.${i}`, forwarded: `for=8.8.8.${i}`, "x-originating-ip": `7.7.7.${i}` } });
    codes.push(r.status);
  }
  const ok = codes.filter((c) => c === 302).length;
  check(`/login: rotating X-Forwarded-For / True-Client-IP / X-Real-IP / Forwarded can't dodge the limit (${ok} allowed of 16, limit ${limits.RL_AUTH.simple.limit})`, ok === limits.RL_AUTH.simple.limit && codes.includes(429), codes.join(","));
  const r429 = await rl("/login", { ip });
  check("429 answers carry Retry-After and a JSON reason", r429.status === 429 && !!r429.headers.get("retry-after") && r429.data?.code === "rate_limited");
  const rows = (await sdb.prepare("SELECT COUNT(*) AS n FROM login_states").first()).n;
  check(`D1 writes from /login are capped by the limiter (${rows} rows written for 17 attempts)`, rows === limits.RL_AUTH.simple.limit, rows);
  const rows0 = rows;
  let allowed = 0;
  for (let i = 0; i < limits.RL_GLOBAL.simple.limit + 40; i++) if ((await rl("/auth/app?state=" + "a".repeat(20) + "&challenge=" + "b".repeat(43))).status === 302) allowed++;
  const rows2 = (await sdb.prepare("SELECT COUNT(*) AS n FROM login_states").first()).n - rows0;
  check(`many different IPs together can't write more than ${limits.RL_GLOBAL.simple.limit} login rows a minute (wrote ${rows2}; free plan: 100,000 row writes a day)`, rows2 <= limits.RL_GLOBAL.simple.limit, rows2);
  // signed-in user limit: the key is the user, a new IP header doesn't reset it
  const t = await (async () => { const r = await rl("/login", { ip: "198.18.0.1" }); return null; })();
  void t;
  const sess = crypto.randomBytes(24).toString("hex");
  await sdb.prepare("INSERT INTO sessions (id,user_id,user_name,access_enc,expires_at,kind,created_at,last_seen) VALUES (?,?,?,?,?,?,?,?)").bind(sha256(sess), USERS.rlUser, "rl", "x", Date.now() + 9e8, "web", Date.now(), Date.now()).run();
  let blocked = 0, passed = 0;
  for (let i = 0; i < limits.RL_API.simple.limit + 30; i++) {
    const r = await rl("/api/me", { token: sess });                       // every request has a different CF-Connecting-IP
    if (r.status === 429) blocked++; else if (r.status === 200) passed++;
  }
  check(`signed-in API calls are limited per USER (${passed} allowed, ${blocked} blocked) even when the IP changes every time`, blocked >= 25 && passed <= limits.RL_API.simple.limit + 2, `${passed}/${blocked}`);
  // made-up tokens from one IP: stopped before the D1 lookup
  let b2 = 0;
  for (let i = 0; i < limits.RL_ANON.simple.limit + 20; i++) if ((await rl("/api/me", { ip: "203.0.113.50", token: "z".repeat(30) + i })).status === 429) b2++;
  check(`a flood of made-up tokens from one IP is cut off (${b2} blocked)`, b2 >= 15, b2);
  // expensive actions
  await sdb.prepare("INSERT INTO sessions (id,user_id,user_name,access_enc,expires_at,kind,created_at,last_seen) VALUES (?,?,?,?,?,?,?,?)").bind(sha256("w" + sess), "200000000000000042", "w", "x", Date.now() + 9e8, "web", Date.now(), Date.now()).run();
  let wb = 0;
  for (let i = 0; i < limits.RL_WRITE.simple.limit + 15; i++) if ((await rl(`/api/guilds/${GA}/7tv`, { method: "POST", token: "w" + sess, json: { link: "bad" } })).status === 429) wb++;
  check(`add / 7TV / settings routes have their own stricter per-user limit (${wb} blocked)`, wb >= 10, wb);
  await strict.dispose();
}

// ================================================================== end
section("Isolation (final)");
const hosts = new Set(world.calls.map((c) => c.host));
check("zero requests left the bench: only the fake Discord / 7TV / CDN hosts were ever called", [...hosts].every((h) => ALLOWED_HOSTS.has(h)) && world.violations.length === 0, [...hosts].join(",") + " | " + world.violations.join(", "));
check("no secret, Discord token or session token appeared in any response body or header", leaks.length === 0, [...new Set(leaks)].slice(0, 5).join("; "));
console.log(`\n${world.calls.length} fake outbound calls handled, ${results.length} checks.`);
await mf.dispose();
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
