// Backend test: starts a fake Discord + 7TV (fake.mjs) and `wrangler dev` against it, then checks the bot
// commands, permissions, settings, change log + cron, export links and the 7TV browser API.
//   cd backend && npm install && node test/run.mjs
// Uses ports 8787 (Worker) and 8788 (fake). Writes backend/.dev.vars with TEST secrets (git-ignored) and
// resets the local D1 database in backend/.wrangler. Never touches the real Discord or Cloudflare.
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pollAuditLogs } from "../src/audit.js";
import { signExport, exportQuery, verifyExport } from "../src/guildcfg.js";
import { cutWithImages, MAX_IMAGE_JOBS, cfFit, squareWithImages, STICKER_STEPS } from "../src/pieces.js";

const BACK = fileURLToPath(new URL("..", import.meta.url));
const FAKE = "http://127.0.0.1:8788";
const W = "http://127.0.0.1:8787";
const G = "111111111111111111";
const U = { owner: "200000000000000001", admin: "200000000000000002", mod: "200000000000000003", creator: "200000000000000004", nobody: "200000000000000005" };
const env = { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" };
// Windows: npx is npx.cmd, which Node only starts through a shell.
const WIN = process.platform === "win32";

// A Worker left running by an earlier run would answer instead of this code: stop instead of testing it.
for (const u of [W, FAKE]) {
  if (await fetch(u, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false)) {
    console.log(`Port ${new URL(u).port} is already in use (an old test server?). Stop it and run again.`);
    process.exit(2);
  }
}

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const pubHex = publicKey.export({ format: "der", type: "spki" }).subarray(12).toString("hex");
writeFileSync(`${BACK}/.dev.vars`, "DISCORD_BOT_TOKEN=bot-token-test\nDISCORD_CLIENT_SECRET=client-secret-test-1234567890\n");
rmSync(`${BACK}/.wrangler/state`, { recursive: true, force: true });
execSync("npx wrangler d1 migrations apply emotes-downloader --local", { cwd: BACK, env, stdio: "ignore" });
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const tok = Object.fromEntries(Object.entries(U).map(([k, id]) => [k, `test-session-token-${k}-0123456789abcdef`]));
const sql = Object.entries(U).map(([k, id]) => `INSERT INTO sessions (id,user_id,user_name,access_enc,expires_at,kind,created_at,last_seen) VALUES ('${sha(tok[k])}','${id}','${k}','x',${Date.now() + 9e8},'web',${Date.now()},${Date.now()});`).join("");
execSync(`npx wrangler d1 execute emotes-downloader --local --command "${sql}"`, { cwd: BACK, env, stdio: "ignore" });

const fake = spawn("node", [fileURLToPath(new URL("./fake.mjs", import.meta.url))], { stdio: "ignore" });
const wr = spawn("npx", ["wrangler", "dev", "--port", "8787", "--test-scheduled", "--var", `DISCORD_API:${FAKE}/api/v10`,
  "--var", `SEVENTV_API:${FAKE}/v3`, "--var", `SEVENTV_GQL:${FAKE}/v3/gql`, "--var", `DISCORD_PUBLIC_KEY:${pubHex}`], { cwd: BACK, env, shell: WIN, stdio: ["ignore", "pipe", "pipe"] });
let wlog = "";
wr.stdout.on("data", (d) => { wlog += d; });
wr.stderr.on("data", (d) => { wlog += d; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60; i++) { try { await fetch(`${W}/api/config`); break; } catch { await sleep(1000); } }

let fails = 0;
const check = (name, ok, extra = "") => { if (!ok) fails++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && extra ? "  → " + extra : ""}`); };
const api = async (who, method, path, body) => {
  const r = await fetch(W + path, { method, headers: { authorization: `Bearer ${tok[who]}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const perms = { owner: (1n << 53n) - 1n, admin: 1n << 3n, mod: 1n << 30n, creator: 1n << 43n, nobody: 0n };
const roleOf = { owner: [], admin: ["300000000000000001"], mod: ["300000000000000002"], creator: ["300000000000000003", "300000000000000004"], nobody: [] };
async function slash(who, cmd, sub, options = [], channel = "600000000000000002", channelObj) {
  const it = { type: 2, id: "1", token: `tok-${Math.random().toString(36).slice(2)}`, guild_id: G, channel_id: channel,
    channel: channelObj || { id: channel, type: 0 },
    member: { user: { id: U[who], username: who }, roles: roleOf[who], permissions: String(perms[who]) },
    data: { name: cmd, options: [{ type: 1, name: sub, options }] } };
  const body = JSON.stringify(it);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.sign(null, Buffer.from(ts + body), privateKey).toString("hex");
  const r = await fetch(`${W}/interactions`, { method: "POST", headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts, "content-type": "application/json" }, body });
  return { status: r.status, data: await r.json().catch(() => null), token: it.token };
}
const fk = async (p, opts) => (await fetch(FAKE + p, opts)).json();
const waitSent = async (pred, ms = 6000) => {
  const all = [];
  for (let t = 0; t < ms; t += 250) { all.push(...await fk("/_sent")); const hit = all.find(pred); if (hit) return { hit, all }; await sleep(250); }
  return { hit: null, all };
};


// ------------------------------------------------------------------ backend stress: 7TV / Discord chaos
// Run:  cd backend && npm install && node test/stress.mjs
// (the export-page part needs `npm i --no-save playwright-core` and Google Chrome; it's skipped without them)
try {
  const ID = (p) => (p + "0".repeat(26)).slice(0, 26);
  let r;
  // 7TV rate limit on the lookup (429 twice): should be waited out and work.
  r = await api("admin", "POST", `/api/guilds/${G}/7tv`, { link: ID("01C429"), cut: false });
  check("7TV 429 on lookup → retried, emote added", r.status === 200, `${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  // 7TV answers broken JSON: a clear 502 about 7TV, not "something went wrong on our side".
  r = await api("admin", "POST", `/api/guilds/${G}/7tv`, { link: ID("01CJSN"), cut: false });
  check("7TV broken JSON → 502 that names 7TV", r.status === 502 && /7TV/.test(r.data && r.data.error), `${r.status} ${JSON.stringify(r.data)}`);
  // 7TV file cut off in the middle: clear 502, nothing added.
  r = await api("admin", "POST", `/api/guilds/${G}/7tv`, { link: ID("01CTRC"), cut: false });
  check("7TV file cut off mid-download → 502 that names 7TV", r.status === 502 && /7TV/.test(r.data && r.data.error), `${r.status} ${JSON.stringify(r.data)}`);
  // 7TV file 503 once: retried.
  r = await api("admin", "POST", `/api/guilds/${G}/7tv`, { link: ID("01C503"), cut: false });
  check("7TV file 503 once → retried, emote added", r.status === 200, `${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
  // Discord drops the connection on an upload / answers an HTML 502.
  const png = "data:image/png;base64," + readFileSync(new URL("./tiny.png", import.meta.url)).toString("base64");
  r = await api("admin", "POST", `/api/guilds/${G}/emojis`, { name: "drop_me", image: png });
  check("Discord drops the connection on upload → 502 that names Discord", r.status === 502 && /Discord/.test(r.data && r.data.error), `${r.status} ${JSON.stringify(r.data)}`);
  r = await api("admin", "POST", `/api/guilds/${G}/emojis`, { name: "boom_x", image: png });
  check("Discord HTML 502 → readable error without HTML", r.status === 502 && !/<html/i.test(r.data && r.data.error), `${r.status} ${JSON.stringify(r.data)}`);

  // 40 adds at once (dashboard + /emote add): every answer is a proper answer, never a 500.
  const jobs = [];
  for (let i = 0; i < 20; i++) jobs.push(api(["admin", "owner", "mod", "creator"][i % 4], "POST", `/api/guilds/${G}/7tv`, { link: ID(i % 5 ? "01OK" + i : "01C429" + i), cut: false }));
  for (let i = 0; i < 20; i++) jobs.push(slash(["creator", "admin"][i % 2], "emote", "add", [{ name: "link", value: ID("01OKS" + i) }]));
  const all = await Promise.all(jobs);
  const codes = all.map((x) => x.status);
  check("40 adds at once → no 500 errors", !codes.includes(500), JSON.stringify(codes));
  const followUps = [];
  for (let t = 0; t < 40 && followUps.length < 20; t++) { followUps.push(...(await fk("/_sent")).filter((m) => m.webhook)); await sleep(250); }
  check("40 adds at once → every /emote add got its answer", followUps.length >= 20, `${followUps.length} of 20`);

  // ZIP export under load: 300 emotes + 120 stickers with duplicate / reserved / odd names, CDN trouble.
  await fk("/_seed", { method: "POST", body: JSON.stringify({ emojis: 300, stickers: 120 }) });
  let pw = null;
  try { pw = await import("playwright-core"); } catch { console.log("SKIP export page (npm i --no-save playwright-core to run it)"); }
  if (pw) {
    const browser = await pw.chromium.launch({ executablePath: process.env.CHROME || "/usr/bin/google-chrome", args: ["--no-sandbox"] });
    const ctx = await browser.newContext({ acceptDownloads: true });
    const seen = {};
    let flaky = 0;
    await ctx.route(/cdn\.discordapp\.com|media\.discordapp\.net/, (rt) => {
      const u = rt.request().url();
      seen[u] = (seen[u] || 0) + 1;
      const h = [...u].reduce((a, c) => a + c.charCodeAt(0), 0);
      if (seen[u] === 1 && h % 4 === 0) { flaky++; return rt.fulfill({ status: 429, headers: { "retry-after": "1", "access-control-allow-origin": "*" }, body: "" }); }
      if (seen[u] === 1 && h % 13 === 0) { flaky++; return rt.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" }, body: "" }); }
      return rt.fulfill({ status: 200, contentType: u.includes(".json") ? "application/json" : "image/png",
        headers: { "access-control-allow-origin": "*" }, body: u.includes(".json") ? "{}" : readFileSync(new URL("./tiny.png", import.meta.url)) });
    });
    for (const [type, want] of [["emotes", null], ["stickers", null]]) {
      const z = await slash("admin", type === "emotes" ? "emote" : "sticker", "zip");
      const url = z.data.data.components[0].components[0].url.replace("https://", "http://");
      const meta = await (await fetch(W + "/api/export?" + url.split("?")[1])).json();
      const page = await ctx.newPage();
      const dl = page.waitForEvent("download", { timeout: 120000 }).catch(() => null);
      await page.goto(url);
      const d = await dl;
      let names = [];
      if (d) {
        const f = `/tmp/stress-${type}.zip`;
        await d.saveAs(f);
        names = execSync(`python3 -c "import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('\\n'.join(z.namelist()))" ${f}`).toString().trim().split("\n");
      }
      const text = await page.textContent("body");
      check(`export ${type}: ${meta.items.length} files under load with 429 / 503 from the CDN → all in the ZIP`,
        d && names.length === meta.items.length, `${names.length} of ${meta.items.length} in the ZIP; page says: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
      const lower = names.map((n) => n.toLowerCase());
      check(`export ${type}: file names are unique (Windows ignores case)`, new Set(lower).size === names.length, `${names.length - new Set(lower).size} duplicates`);
      const reserved = names.filter((n) => /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(n));
      check(`export ${type}: no Windows reserved names (CON, NUL, COM1…) that can't be unzipped`, !reserved.length, reserved.slice(0, 5).join(", "));
      const bad = names.filter((n) => /[<>:"/\\|?*\x00-\x1f]/.test(n) || n.length > 100 || /[ .]\.[a-z]+$/.test(n) || /^[ .]/.test(n));
      check(`export ${type}: no file names Windows can't create`, !bad.length, bad.slice(0, 5).join(" | "));
      await page.close();
    }
    console.log(`   (the CDN said 429 / 503 to ${flaky} first tries)`);
    await browser.close();
  }
} catch (e) {
  fails++;
  console.log("CRASH", e);
}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
if (fails) console.log(wlog.split("\n").filter((l) => /rror|✘|exception/i.test(l)).slice(-15).join("\n"));
wr.kill("SIGTERM"); fake.kill();
process.exit(fails ? 1 : 0);
