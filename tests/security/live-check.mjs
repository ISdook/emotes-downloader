// Safe live check of a deployed Worker: at most 20 read-only requests, one per line below, no floods, no /cdn-cgi/.
//   node tests/security/live-check.mjs https://emotes-downloader.isdook.workers.dev [--browser]
// Sends a normal browser User-Agent (Cloudflare's Browser Integrity Check blocks bare curl-like clients).
// The only request that writes anything is GET /login, which stores one login-state row in D1 (that is the
// "OAuth login initiation response" whose cookie flags are checked). --browser also loads /dashboard in
// Chromium (Playwright) with a hard cap on how many requests it may make, and checks for console errors.
import { createRequire } from "node:module";
const BASE = (process.argv[2] || "").replace(/\/$/, "");
if (!/^https?:\/\//.test(BASE)) { console.log("usage: node live-check.mjs <https://host> [--browser]"); process.exit(2); }
const BUDGET = 20;
let used = 0;
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
let fails = 0;
const check = (name, ok, detail = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? `  -> ${String(detail).slice(0, 300)}` : ""}`); };

async function get(path, { method = "GET", headers = {} } = {}) {
  if (path.includes("/cdn-cgi/")) throw new Error("never touch /cdn-cgi/");
  if (++used > BUDGET) throw new Error("request budget used up");
  const r = await fetch(BASE + path, { method, headers: { "user-agent": UA, accept: "*/*", ...headers }, redirect: "manual" });
  const text = await r.text();
  let data = null; try { data = JSON.parse(text); } catch { /* html */ }
  return { status: r.status, headers: r.headers, text, data, cookies: r.headers.getSetCookie?.() || [] };
}
const evil = { origin: "https://evil.example" };
const needed = { "strict-transport-security": /max-age=\d{7,}/, "x-content-type-options": /nosniff/, "x-frame-options": /DENY/, "referrer-policy": /strict-origin/, "permissions-policy": /camera=\(\)/, "cross-origin-opener-policy": /same-origin/ };
const missing = (r) => Object.entries(needed).filter(([h, re]) => !re.test(r.headers.get(h) || "")).map(([h]) => h);
const noCors = (r) => !r.headers.get("access-control-allow-origin") && !r.headers.get("access-control-allow-credentials");

let r = await get("/dashboard");
const csp = r.headers.get("content-security-policy") || "";
check("headers on the dashboard page: HSTS, nosniff, frame deny, referrer, permissions, COOP", r.status === 200 && missing(r).length === 0, missing(r).join(","));
check("CSP: default-src 'self', no unsafe-inline/eval, frame-ancestors none, object-src none", /default-src 'self'/.test(csp) && !/unsafe-/.test(csp) && /frame-ancestors 'none'/.test(csp) && /object-src 'none'/.test(csp), csp);
const pp = (r.headers.get("permissions-policy") || "").split(",").map((x) => x.trim().split("=")[0]).filter(Boolean);
const KNOWN = new Set(["accelerometer", "autoplay", "camera", "clipboard-read", "clipboard-write", "display-capture", "fullscreen", "geolocation", "gyroscope", "magnetometer", "microphone", "midi", "payment", "picture-in-picture", "publickey-credentials-get", "usb", "screen-wake-lock", "web-share", "xr-spatial-tracking"]);
check("Permissions-Policy only names features browsers know (no retired ones like interest-cohort)", pp.length > 0 && pp.every((f) => KNOWN.has(f)), pp.join(","));
r = await get("/app.js");
check("script: headers present, no source map reference, no secrets", r.status === 200 && missing(r).length === 0 && !/sourceMappingURL/.test(r.text) && !/Bot [A-Za-z0-9._-]{40,}|client_secret/i.test(r.text), missing(r).join(","));
r = await get("/api/config", { headers: evil });
check("CORS: /api/config with Origin https://evil.example gets no Access-Control-* headers", r.status === 200 && noCors(r) && missing(r).length === 0);
r = await get("/api/me", { headers: { ...evil, cookie: "ed_session=not-a-real-session-0000000000000" } });
check("CORS + auth: /api/me with a fake cookie from evil.example → 401, no ACAO/ACAC, no stack trace", r.status === 401 && noCors(r) && Object.keys(r.data || {}).every((k) => ["error", "code"].includes(k)), r.status + " " + r.text);
r = await get("/api/me", { method: "OPTIONS", headers: { ...evil, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } });
check("CORS preflight from evil.example is not approved", !r.headers.get("access-control-allow-origin") && !r.headers.get("access-control-allow-methods"), r.status);
r = await get("/api/guilds");
check("unauthenticated /api/guilds → 401", r.status === 401);
r = await get("/api/guilds/111111111111111111/settings");
check("unauthenticated server settings → 401", r.status === 401);
r = await get("/api/export");
check("export without a signed link → 403, nothing leaked", r.status === 403 && !/items|guild/.test(r.text.replace(/This download link/g, "")));
r = await get("/login");
const loc = new URL(r.headers.get("location") || "http://none");
const ck = r.cookies.join("\n");
check("OAuth start: 302 to Discord with state and redirect_uri on this site's own address", r.status === 302 && loc.hostname === "discord.com" && !!loc.searchParams.get("state") && loc.searchParams.get("redirect_uri") === `${new URL(BASE).origin}/auth/callback`, r.headers.get("location"));
check("OAuth state cookie: HttpOnly, Secure, SameSite=Lax", /ed_state=/.test(ck) && /HttpOnly/i.test(ck) && /Secure/i.test(ck) && /SameSite=Lax/i.test(ck), ck);
r = await get("/app.js.map");
const r2 = await get("/.env");
check("no source map and no .env: both answer 404 with no source or secrets", r.status === 404 && r2.status === 404 && !/DISCORD_BOT_TOKEN|async function/.test(r.text + r2.text));

if (process.argv.includes("--browser")) {
  let chromium;
  for (const base of [process.cwd() + "/", "/opt/node22/lib/node_modules/", "/usr/lib/node_modules/", "/usr/local/lib/node_modules/"]) {
    try { chromium = createRequire(base + "x.js")("playwright").chromium; break; } catch { /* next */ }
  }
  if (!chromium) console.log("WARN Playwright not found: browser check skipped");
  else {
    const browser = await chromium.launch({ args: ["--no-sandbox"] });
    const page = await (await browser.newContext({ userAgent: UA })).newPage();
    const errors = [];
    let browserReqs = 0;
    const host = new URL(BASE).host;
    await page.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.host !== host) return route.continue();
      if (u.pathname.startsWith("/cdn-cgi/") || used + browserReqs >= BUDGET) return route.abort();
      browserReqs++;
      return route.continue();
    });
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text()); });
    page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
    await page.goto(BASE + "/dashboard", { waitUntil: "load" });
    await page.waitForTimeout(2500);
    const text = await page.evaluate(() => document.body.innerText);
    used += browserReqs;
    // the 401 from /api/me on a logged-out visit is expected and shows up as a console "Failed to load resource"
    const real = errors.filter((e) => !/Failed to load resource/.test(e));
    check(`dashboard renders in Chromium for a visitor (${browserReqs} requests), zero console errors / CSP violations`, /Log in|Discord/i.test(text) && real.length === 0, real.join(" | ") || text.slice(0, 100));
    await browser.close();
  }
}
console.log(`\n${used} requests used (budget ${BUDGET}).`);
console.log(fails ? `${fails} FAILED` : "ALL PASSED");
process.exit(fails ? 1 : 0);
