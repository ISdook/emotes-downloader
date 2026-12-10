// Backend test: starts a fake Discord + 7TV (fake.mjs) and `wrangler dev` against it, then checks the bot
// commands, permissions, settings, change log + cron, export links and the 7TV browser API.
//   cd backend && npm install && node test/run.mjs
// Uses ports 8787 (Worker) and 8788 (fake). Writes backend/.dev.vars with TEST secrets (git-ignored) and
// resets the local D1 database in backend/.wrangler. Never touches the real Discord or Cloudflare.
import { spawn, execSync } from "node:child_process";
import crypto from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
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
  "--var", `SEVENTV_API:${FAKE}/v3`, "--var", `SEVENTV_CDN:${FAKE}`, "--var", `SEVENTV_GQL:${FAKE}/v3/gql`, "--var", `DISCORD_PUBLIC_KEY:${pubHex}`], { cwd: BACK, env, shell: WIN, stdio: ["ignore", "pipe", "pipe"] });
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

try {
  // --- bad signature, ping
  let r = await fetch(`${W}/interactions`, { method: "POST", body: "{}", headers: { "x-signature-ed25519": "0".repeat(128), "x-signature-timestamp": "1" } });
  check("interactions reject bad signature", r.status === 401);

  // --- /emote add: no name, no cut
  r = await slash("creator", "emote", "add", [{ name: "link", value: "https://7tv.app/emotes/01WIDE00000000000000000000" }]);
  check("/emote add deferred (type 5)", r.data && r.data.type === 5, JSON.stringify(r.data));
  let w = await waitSent((m) => m.webhook === r.token);
  check("/emote add uses 7TV name, sanitized (Oda_Meeting) and doesn't cut by default", w.hit && /:Oda_Meeting:/.test(w.hit.content) && !/Added in \d+ pieces/.test(w.hit.content), w.hit && w.hit.content);
  check("/emote add: wide note suggests cut:True", w.hit && /cut:True/.test(w.hit.content), w.hit && w.hit.content);
  r = await slash("creator", "emote", "add", [{ name: "link", value: "01NONAME000000000000000000" }]);
  w = await waitSent((m) => m.webhook === r.token);
  check("/emote add: name that cleans to nothing gets a safe fallback (emote)", w.hit && /:emote:/.test(w.hit.content), w.hit && w.hit.content);
  // name was removed from /emote add: an old client that still sends one gets the 7TV name
  r = await slash("creator", "emote", "add", [{ name: "link", value: "01WIDE00000000000000000000" }, { name: "cut", value: true }, { name: "name", value: "ignored_name" }]);
  w = await waitSent((m) => m.webhook === r.token, 9000);
  check("/emote add cut:True names pieces after the 7TV name (Oda_Meeting1..4), a sent name is ignored", w.hit && /Added in 4 pieces: `:Oda_Meeting1:`.*`:Oda_Meeting4:`/.test(w.hit.content) && !/ignored_name/.test(w.hit.content), w.hit && w.hit.content);
  // fit: Crop / Stretch / Bars make one 128 x 128 square (Fill keeps 7TV's file)
  r = await slash("creator", "emote", "add", [{ name: "link", value: "01WIDE00000000000000000000" }, { name: "fit", value: "crop" }]);
  w = await waitSent((m) => m.webhook === r.token, 9000);
  let le = (await fk("/_state")).lastEmoji;
  check("/emote add fit:Crop adds one 128 x 128 PNG", w.hit && /Added \*\*:Oda_Meeting:\*\*/.test(w.hit.content) && le && le.mime === "image/png" && le.w === 128 && le.h === 128,
    `${w.hit && w.hit.content} ${JSON.stringify(le)}`);
  r = await slash("creator", "emote", "add", [{ name: "link", value: "01WIDE00000000000000000000" }]);
  w = await waitSent((m) => m.webhook === r.token, 9000);
  le = (await fk("/_state")).lastEmoji;
  const tinyLen = (await import("node:fs")).readFileSync(new URL("./tiny.png", import.meta.url)).length;
  check("/emote add without fit (Fill) keeps 7TV's own file", le && le.bytes === tinyLen, `${JSON.stringify(le)} tiny=${tinyLen}`);

  // --- animated wide emote: cut into animated WebP pieces
  {
    const a = await api("creator", "POST", `/api/guilds/${G}/7tv`, { link: "01AWIDE0000000000000000000", cut: true });
    check("dashboard: animated wide emote is cut (uuh1 uuh2)", a.status === 200 && a.data.pieces === 2
      && a.data.emojis.map((e) => e.name).join(" ") === "uuh1 uuh2", JSON.stringify(a.data).slice(0, 300));
  }
  // --- a cut that was asked for but can't be made adds nothing (before: one wide emote at the wrong size).
  // 01BWIDE's file is broken, so Images can't cut it.
  {
    const before = (await fk("/_state")).emojis.length;
    const a = await api("creator", "POST", `/api/guilds/${G}/7tv`, { link: "01BWIDE0000000000000000000", cut: true });
    const after = (await fk("/_state")).emojis.length;
    check("dashboard: failed cut adds nothing and says why", a.status === 502 && a.data.code === "cut_failed"
      && /nothing was added/.test(a.data.error) && after === before, JSON.stringify(a));
    r = await slash("creator", "emote", "add", [{ name: "link", value: "01BWIDE0000000000000000000" }, { name: "cut", value: true }]);
    w = await waitSent((m) => m.webhook === r.token, 9000);
    check("/emote add cut:True: failed cut adds nothing and says why", w.hit && /nothing was added/.test(w.hit.content)
      && (await fk("/_state")).emojis.length === before, w.hit && w.hit.content);
  }

  // --- stickers on the dashboard: a 7TV emote made into a 320 x 320 sticker
  {
    const pv = await api("creator", "POST", `/api/guilds/${G}/7tv`, { as: "sticker", link: "01WIDE00000000000000000000", fit: "bars", dry: true });
    check("sticker preview from 7TV: 320 px PNG, 7TV name", pv.status === 200 && pv.data.sticker.size === 320 && pv.data.sticker.name === "Oda_Meeting"
      && /^data:image\/png;base64,/.test(pv.data.sticker.image), JSON.stringify(pv.data).slice(0, 200));
    const n0 = (await fk("/_state")).stickers.length;
    const a = await api("creator", "POST", `/api/guilds/${G}/7tv`, { as: "sticker", link: "01WIDE00000000000000000000", name: "My sticker", fit: "crop" });
    const st = await fk("/_state");
    check("sticker from 7TV added with its name as a PNG", a.status === 200 && a.data.sticker.name === "My sticker" && st.stickers.length === n0 + 1
      && st.lastSticker.type === "image/png" && st.lastSticker.filename === "sticker.png", JSON.stringify([a, st.lastSticker]).slice(0, 300));
    const no = await api("nobody", "POST", `/api/guilds/${G}/7tv`, { as: "sticker", link: "01WIDE00000000000000000000" });
    check("sticker from 7TV needs the upload permission", no.status === 403, JSON.stringify(no));
  }

  // --- the dashboard's Download all (.zip): a signed link like /emote zip, only for admins / Manage Expressions
  {
    const ok = await api("mod", "POST", `/api/guilds/${G}/export-link`, { type: "stickers" });
    const exp = ok.data && Number(new URLSearchParams(ok.data.url.split("?")[1]).get("exp"));
    check("dashboard zip link for Manage Expressions, 5 minutes", ok.status === 200 && /^\/export\?type=stickers&/.test(ok.data.url)
      && Math.abs(exp - Date.now() / 1000 - 300) < 30, JSON.stringify(ok.data));
    const bad = await api("creator", "POST", `/api/guilds/${G}/export-link`, { type: "emotes" });
    check("dashboard zip link refused for Create Expressions only", bad.status === 403, JSON.stringify(bad));
    // The list is shared for 5 minutes: many downloads at once ask Discord only once.
    const q = (await api("owner", "POST", `/api/guilds/${G}/export-link`, { type: "emotes" })).data.url.split("?")[1];
    const e1 = await (await fetch(`${W}/api/export?${q}`)).json();
    await api("creator", "POST", `/api/guilds/${G}/emojis`, { name: "fresh_one", image: `data:image/png;base64,${(await import("node:fs")).readFileSync(new URL("./tiny.png", import.meta.url)).toString("base64")}` });
    const e2 = await (await fetch(`${W}/api/export?${q}`)).json();
    check("export list is reused for 5 minutes (a brand-new emote isn't in it yet)", e1.items.length === e2.items.length
      && !e2.items.some((x) => x.name === "fresh_one") && typeof e2.list_age_seconds === "number", `${e1.items.length} ${e2.items.length}`);
    const nob = await fetch(`${W}/api/export?${q.replace(/uid=\d+/, `uid=${U.nobody}`)}`);
    check("cached list still checks the link (changed user → refused)", nob.status === 403);
  }

  // --- zip commands
  r = await slash("creator", "emote", "zip");
  check("/emote zip refused for Create Expressions only", r.data.data.flags === 64 && /Administrator/.test(r.data.data.content), JSON.stringify(r.data));
  r = await slash("mod", "emote", "zip");
  const btn = r.data.data.components && r.data.data.components[0].components[0];
  check("/emote zip for Manage Expressions: ephemeral link button", r.data.data.flags === 64 && btn && btn.style === 5 && /\/export\?type=emotes/.test(btn.url), JSON.stringify(r.data));
  r = await slash("admin", "sticker", "zip");
  const sbtn = r.data.data.components[0].components[0];
  check("/sticker zip for Administrator", /type=stickers/.test(sbtn.url));
  r = await slash("nobody", "sticker", "zip");
  check("/sticker zip refused for no permission", /Administrator/.test(r.data.data.content));

  // --- export API
  const q = btn.url.split("?")[1];
  r = await fetch(`${W}/api/export?${q}`); let ex = await r.json();
  check("export metadata: 3 emotes with CDN urls", r.status === 200 && ex.items.length >= 3 && ex.items[1].url.endsWith("400000000000000002.gif") && ex.guild.file === "Test Server_ Ünïcode_✓", JSON.stringify(ex).slice(0, 300));
  r = await fetch(`${W}/api/export?${sbtn.url.split("?")[1]}`); ex = await r.json();
  const fmts = ex.items.slice(0, 4).map((i) => i.url.replace(/^https:\/\/([^/]+)\/stickers\/\d+\./, "$1 ")).join(",");
  check("export stickers: png/apng→.png, lottie→.json, gif from media.discordapp.net", fmts === "cdn.discordapp.com png,cdn.discordapp.com png,cdn.discordapp.com json,media.discordapp.net gif", fmts);
  r = await fetch(`${W}/api/export?${q.replace(/sig=.{5}/, "sig=AAAAA")}`);
  check("export: tampered link refused", r.status === 403);
  r = await fetch(`${W}/api/export?${q.replace("type=emotes", "type=stickers")}`);
  check("export: changing the type breaks the signature", r.status === 403);
  r = await fetch(`${W}/api/export/file?${q}&f=../../evil`);
  check("export proxy: refuses anything but a Discord emoji/sticker file", r.status === 400);
  r = await fetch(`${W}/export?${q}`);
  check("/export page served", r.status === 200 && (await r.text()).includes("app.js"));
  r = await fetch(`${W}/changelog`);
  check("/changelog page served", r.status === 200 && (await r.text()).includes("app.js"));
  r = await fetch(`${W}/jszip.js`);
  check("/jszip.js served", r.status === 200 && (await r.text()).includes("JSZip v3"));

  // --- settings
  r = await api("mod", "GET", `/api/guilds/${G}/settings`);
  check("settings: Manage Expressions alone can't open settings", r.status === 403 && /Manage Server/.test(r.data.error), JSON.stringify(r.data));
  r = await api("admin", "GET", `/api/guilds/${G}/settings`);
  check("settings: admin gets channels, roles, bot status", r.status === 200 && r.data.channels.length === 5 && r.data.roles.some((x) => x.name === "Emote Team") && !r.data.roles.some((x) => x.name === "Bot role") && r.data.bot.view_audit_log === true, JSON.stringify(r.data).slice(0, 400));
  r = await api("admin", "PUT", `/api/guilds/${G}/settings`, { allowed_channels: ["600000000000000002", "999"], allowed_roles: ["300000000000000004"], log_channel: "600000000000000005", log_enabled: true });
  check("settings: voice channel refused as log channel", r.status === 400, JSON.stringify(r.data));
  r = await api("admin", "PUT", `/api/guilds/${G}/settings`, { allowed_channels: ["600000000000000002", "999"], allowed_roles: ["300000000000000004"], log_channel: "600000000000000003", log_enabled: true });
  check("settings saved (unknown channel dropped)", r.status === 200 && r.data.settings.allowed_channels.join() === "600000000000000002" && r.data.settings.log_enabled, JSON.stringify(r.data));
  r = await api("owner", "GET", `/api/guilds/${G}`);
  check("guild API has can_settings for owner", r.data.can_settings === true && r.data.can_manage === true);
  r = await api("creator", "GET", `/api/guilds/${G}`);
  check("guild API: creator can't manage or change settings", r.data.can_settings === false && r.data.can_manage === false);

  // --- restrictions on commands
  r = await slash("creator", "emote", "dashboard", [], "600000000000000001");
  check("blocked in a channel that isn't allowed (ephemeral)", r.data.data.flags === 64 && /can't be used in this channel/.test(r.data.data.content) && r.data.data.content.includes("<#600000000000000002>"), r.data.data.content);
  r = await slash("admin", "emote", "dashboard", [], "600000000000000001");
  check("Allowed Channels apply to admins too", /can't be used in this channel/.test(r.data.data.content));
  r = await slash("creator", "emote", "dashboard", [], "800000000000000001", { id: "800000000000000001", type: 11, parent_id: "600000000000000002" });
  check("a thread inside an allowed channel is allowed", /dashboard/.test(r.data.data.content), r.data.data.content);
  r = await slash("mod", "emote", "zip");
  check("Allowed Roles: Manage Expressions without the role is blocked", /Only members with/.test(r.data.data.content), r.data.data.content);
  r = await slash("admin", "emote", "zip");
  check("Allowed Roles: Administrator bypasses", r.data.data.components, r.data.data.content);
  r = await slash("creator", "emote", "zip");
  check("Allowed Roles never weaken zip: role but no Manage Expressions → refused", /Administrator/.test(r.data.data.content));

  // --- immediate change log (dashboard rename / delete, /emote add)
  await fk("/_sent");
  r = await api("admin", "PATCH", `/api/guilds/${G}/emojis/400000000000000001`, { name: "KEKW_new" });
  w = await waitSent((m) => m.channel === "600000000000000003");
  const e1 = w.hit && w.hit.embeds[0];
  check("log: rename posted with old -> new, who and timestamps", e1 && e1.title === "Emote Edited / Renamed" && /`:KEKW:` -> `:KEKW_new:`/.test(e1.fields[0].value) && /<@200000000000000002>/.test(e1.fields[1].value) && /<t:\d+:F>/.test(e1.fields[2].value) && /<t:\d+:R>/.test(e1.fields[2].value) && e1.thumbnail, JSON.stringify(e1));
  r = await api("admin", "DELETE", `/api/guilds/${G}/stickers/500000000000000001`);
  w = await waitSent((m) => m.channel === "600000000000000003");
  check("log: sticker delete posted with its name", w.hit && w.hit.embeds[0].title === "Sticker Deleted" && /wave/.test(w.hit.embeds[0].fields[0].value), JSON.stringify(w.hit));
  r = await slash("creator", "emote", "add", [{ name: "link", value: "01NONAME000000000000000000" }, { name: "name", value: "pogU" }]);
  w = await waitSent((m) => m.channel === "600000000000000003", 8000);
  check("log: /emote add posted as Added by the real user", w.hit && w.hit.embeds[0].title === "Emote Added" && /200000000000000004/.test(w.hit.embeds[0].fields[1].value) && /\/emote add/.test(w.hit.embeds[0].footer.text), JSON.stringify(w.hit));

  // --- cron: audit log polling
  await fk("/_sent");
  r = await fetch(`${W}/__scheduled?cron=*+*+*+*+*`);
  await sleep(500);
  let sentNow = await fk("/_sent");
  check("cron first run only sets a starting point (no old history posted)", r.status === 200 && sentNow.length === 0, JSON.stringify(sentNow).slice(0, 200));
  await fk("/_audit", { method: "POST", body: JSON.stringify({ action_type: 61, user_id: U.mod, target_id: "400000000000000002", changes: [{ key: "name", old_value: "catJAM", new_value: "catDANCE" }] }) });
  await fk("/_audit", { method: "POST", body: JSON.stringify({ action_type: 90, user_id: U.mod, target_id: "500000000000000009", changes: [{ key: "name", new_value: "newsticker" }, { key: "format_type", new_value: 4 }] }) });
  await fk("/_audit", { method: "POST", body: JSON.stringify({ action_type: 60, user_id: "1575959367180881950", target_id: "400000000000000077", changes: [{ key: "name", new_value: "botmade" }] }) });
  await fk("/_audit", { method: "POST", body: JSON.stringify({ action_type: 22, user_id: U.mod, target_id: U.nobody }) });   // a ban: ignored
  r = await fetch(`${W}/__scheduled?cron=*+*+*+*+*`);
  await sleep(800);
  sentNow = await fk("/_sent");
  const titles = sentNow.flatMap((m) => m.embeds.map((e) => e.title));
  check("cron posts manual changes, skips the bot's own and non-emote entries", titles.join(",") === "Emote Edited / Renamed,Sticker Added", titles.join(","));
  const se = sentNow[0] && sentNow[0].embeds[1];
  check("cron embed: GIF sticker thumbnail from media.discordapp.net, user name", se && /media\.discordapp\.net\/stickers\/500000000000000009\.gif/.test(se.thumbnail.url) && /Mod Person/.test(se.fields[1].value), JSON.stringify(se));
  r = await fetch(`${W}/__scheduled?cron=*+*+*+*+*`);
  await sleep(500);
  check("cron doesn't post the same change twice", (await fk("/_sent")).length === 0);

  // --- log channel the bot can't post in
  r = await api("admin", "PUT", `/api/guilds/${G}/settings`, { allowed_channels: [], allowed_roles: [], log_channel: "600000000000000004", log_enabled: true });
  r = await api("admin", "GET", `/api/guilds/${G}/settings`);
  check("settings warn when the bot can't post in the log channel", r.data.bot.log_channel_ok === false, JSON.stringify(r.data.bot));
  await api("admin", "PATCH", `/api/guilds/${G}/emojis/400000000000000003`, { name: "KEKW_two" });
  await sleep(800);
  r = await api("admin", "GET", `/api/guilds/${G}/settings`);
  check("failed log post is shown on the dashboard", /can't post in the log channel/.test(r.data.settings.log_error || ""), JSON.stringify(r.data.settings));

  // --- other cron minutes still work (bio at :00/:30 uses a separate path)
  r = await fetch(`${W}/__scheduled?cron=*/30+*+*+*+*`);
  check("legacy 30-minute cron still handled", r.status === 200);

  // --- 7TV browser
  r = await api("creator", "GET", `/api/7tv/search?q=kek&sort=trending&anim=static&page=2`);
  check("7TV search: only still emotes, wide emote shows pieces", r.status === 200 && r.data.items.length === 3 && r.data.items.every((e) => !e.animated) && r.data.total === 600, JSON.stringify(r.data).slice(0, 300));
  r = await api("creator", "GET", `/api/7tv/search?sort=top&anim=animated`);
  check("7TV search: animated filter", r.data.items[0].pieces === 3 || r.data.items.every((e) => e.preview.endsWith("/2x.webp")), JSON.stringify(r.data.items[0]));
  r = await fetch(`${W}/api/7tv/search?q=x`);
  check("7TV search needs a login", r.status === 401);

  // --- cutting: all pieces of one emote come out the same size (fake Images binding, no Worker)
  {
    // piece 2 is too big at 128 px, everything fits at 96 px
    const fakeImages = { input: () => {
      let size = 0, left = 0;
      const h = {
        transform: (o) => { if (o.height) size = o.height; if (o.trim) left = o.trim.left; return h; },
        output: async () => ({ response: () => new Response(new Uint8Array(size === 128 && left > 0 ? 300 * 1024 : 100 * 1024)) }),
      };
      return h;
    } };
    const pieces = await cutWithImages(fakeImages, new Uint8Array(10), { cols: 2, rows: 1, animated: true, limit: 256 * 1024 });
    check("cut: one piece too big makes every piece smaller (same size), animated pieces are WebP", pieces.length === 2 && pieces.every((p) => p.size === 96 && p.mime === "image/webp"),
      JSON.stringify(pieces.map((p) => p.size)));
  }

  // --- cutting: never more than MAX_IMAGE_JOBS image jobs (Workers Free: 50 subrequests per request)
  {
    let calls = 0;
    const huge = { input: () => {
      const h = { transform: () => h, output: async () => { calls++; return { response: () => new Response(new Uint8Array(900 * 1024)) }; } };
      return h;
    } };
    let err = null;
    try { await cutWithImages(huge, new Uint8Array(10), { cols: 8, rows: 1, animated: true, limit: 256 * 1024 }); } catch (e) { err = e; }
    check("cut: an 8-piece emote that never fits stops at the image-job cap", !!err && calls <= MAX_IMAGE_JOBS && calls >= 16,
      `calls=${calls} err=${err && err.message}`);
    // pad keeps the shape (no squeeze stretching)
    let fit = null;
    const spy = { input: () => { const h = { transform: (o) => { if (o.fit) fit = o; return h; },
      output: async () => ({ response: () => new Response(new Uint8Array(10)) }) }; return h; } };
    await cutWithImages(spy, new Uint8Array(10), { cols: 2, rows: 1, animated: false, limit: 256 * 1024 });
    check("cut: pads to squares with see-through sides instead of stretching", fit && fit.fit === "pad" && /rgba\(0,0,0,0\)/.test(fit.background),
      JSON.stringify(fit));
  }

  // --- fit modes: names from the app, Cloudflare fits underneath
  {
    check("fit: Fill stretches only a little, else bars; Stretch/Bars/Crop map to squeeze/pad/cover",
      cfFit("fill", 384, 128, 3, 1) === "squeeze" && cfFit("fill", 192, 128, 2, 1) === "pad" && cfFit("stretch", 1, 9) === "squeeze"
      && cfFit("bars", 1, 1) === "pad" && cfFit("crop", 9, 1) === "cover" && cfFit("nonsense", 256, 128, 2, 1) === "squeeze");
    let seen = [];
    const spy = { input: () => { const h = { transform: (o) => { seen.push(o); return h; },
      output: async (o) => { seen.push(o); return { response: () => new Response(new Uint8Array(o.format === "image/gif" ? 600 * 1024 : 10)) }; } }; return h; } };
    let err = null;
    try { await squareWithImages(spy, new Uint8Array(10), { fit: "cover", animated: true, limit: 512 * 1024, steps: STICKER_STEPS, format: "image/gif" }); } catch (e) { err = e; }
    check("sticker: animated is GIF (not WebP), tries 320 → 240 → 160, crop = cover, then says it's too big",
      !!err && seen.filter((o) => o.fit === "cover").map((o) => o.width).join() === "320,240,160" && seen.every((o) => !o.format || o.format === "image/gif"),
      JSON.stringify(seen).slice(0, 300));
    seen = [];
    const sq = await squareWithImages(spy, new Uint8Array(10), { fit: "pad", animated: false, limit: 256 * 1024 });
    check("single emoji with Bars: 128 px PNG with see-through sides", sq.size === 128 && sq.mime === "image/png" && seen[0].fit === "pad" && /rgba/.test(seen[0].background));
    const cmd = (await import("node:fs")).readFileSync(new URL("../scripts/setup-discord.mjs", import.meta.url), "utf8");
    check("/emote add has fit choices and no name option", /name: "fit"/.test(cmd) && /value: "crop"/.test(cmd) && !/name: "name"/.test(cmd));
  }

  // --- logout only by POST from the dashboard
  {
    const g = await fetch(`${W}/logout`, { redirect: "manual", headers: { cookie: `ed_session=${tok.nobody}` } });
    const still = await fetch(`${W}/api/me`, { headers: { cookie: `ed_session=${tok.nobody}` } });
    const x = await fetch(`${W}/logout`, { method: "POST", headers: { cookie: `ed_session=${tok.nobody}`, origin: "https://evil.example" } });
    const still2 = await fetch(`${W}/api/me`, { headers: { cookie: `ed_session=${tok.nobody}` } });
    check("logout: GET and other sites can't log you out", g.status !== 302 && still.status === 200 && x.status === 403 && still2.status === 200,
      `${g.status} ${still.status} ${x.status} ${still2.status}`);
  }

  // --- the start page's "Add the bot" link works before the page script runs
  {
    const inv = await fetch(`${W}/api/invite`, { redirect: "manual" });
    check("/api/invite redirects to the bot invite", inv.status === 302 && /discord\.com\/oauth2\/authorize/.test(inv.headers.get("location") || ""),
      `${inv.status} ${inv.headers.get("location")}`);
  }

  // --- export links: files still load a while after the link ends (big, slow ZIPs), the list doesn't
  {
    const fenv = { DISCORD_CLIENT_SECRET: "client-secret-test-1234567890" };
    const old = await signExport(fenv, { type: "emotes", guild: G, uid: U.owner }, -2);          // ended 2 minutes ago
    const ps = new URLSearchParams(exportQuery(old));
    const listCheck = await verifyExport(fenv, ps);
    const fileCheck = await verifyExport(fenv, ps, 30 * 60);
    check("export: an ended link still serves files (grace), not the list", !!listCheck.error && !!fileCheck.link,
      JSON.stringify({ listCheck, fileCheck }));
  }

  // --- 7TV stickers: a size that is far too big skips the next one (fewer image jobs, faster answer)
  {
    const sizes = [];
    const fakeImg = { input: () => { let sz = 0; const h = { transform: (o) => { if (o.width) sz = o.width; return h; },
      output: async () => { sizes.push(sz); return { response: () => new Response(new Uint8Array(sz === 160 ? 300 * 1024 : 2000 * 1024)) }; } }; return h; } };
    const sq = await squareWithImages(fakeImg, new Uint8Array(10), { animated: true, limit: 512 * 1024, steps: STICKER_STEPS, format: "image/gif" });
    check("sticker: way too big at 320 skips 240 and goes to 160", sq.size === 160 && sizes.join(",") === "320,160", sizes.join(","));
  }

  // --- busy server: more audit log entries than the cron can read in one run (fake DB + API, no Worker)
  {
    const ent = (id) => ({ id: String(id), action_type: 60, user_id: "u1", target_id: `t${id}`, changes: [{ key: "name", new_value: `e${id}` }] });
    const run = async (lastId) => {
      const posted = [];
      let reads = 0;
      const db = { prepare: () => ({ bind: () => ({
        all: async () => ({ results: [{ guild_id: "g1", log_channel: "c1", last_audit_id: lastId }] }), run: async () => ({}) }) }) };
      const fakeApi = async (_env, method, path, o) => {
        if (method === "POST") { posted.push(...o.json.embeds); return { status: 200, data: {} }; }
        reads++;
        const b = /before=(\d+)/.exec(path);
        const top = b ? BigInt(b[1]) - 1n : 5000n;
        return { status: 200, data: { audit_log_entries: Array.from({ length: 100 }, (_, i) => ent(top - BigInt(i))), users: [] } };
      };
      await pollAuditLogs({ DB: db }, fakeApi, "bot");
      return { posted, reads };
    };
    let b = await run("1000");          // 4,000 entries behind: only 300 can be read
    check("audit log: busy server says changes were skipped", b.reads === 3 && b.posted[0].title === "Some changes weren't logged"
      && b.posted.length <= 20 && b.posted[b.posted.length - 1].title === "More changes", JSON.stringify(b.posted.map((e) => e.title)));
    b = await run("4950");              // 50 behind: everything is read, no warning
    check("audit log: normal server has no skip warning", b.reads === 1 && !b.posted.some((e) => e.title === "Some changes weren't logged")
      && b.posted.length === 20, JSON.stringify(b.posted.map((e) => e.title)));
  }

  // --- the page links versioned files, so a deploy is picked up at once
  {
    const html = await (await fetch(`${W}/dashboard`)).text();
    const js = /src="(\/app\.js\?v=[0-9a-z]+)"/.exec(html);
    const css = /href="(\/app\.css\?v=[0-9a-z]+)"/.exec(html);
    const jsOk = js && (await fetch(W + js[1])).status === 200;
    const cssOk = css && (await fetch(W + css[1])).status === 200;
    check("page links versioned app.js and app.css that load", !!(jsOk && cssOk), html.slice(0, 400));
  }

  // --- unchanged things
  r = await fetch(`${W}/api/config`); const cfg = await r.json();
  check("invite asks for audit log + messages permissions", /permissions=8797166783616/.test(cfg.invite), cfg.invite);
  r = await api("nobody", "GET", `/api/guilds/${G}`);
  check("no-permission user still gets 403 on a server", r.status === 403);
} catch (e) {
  fails++;
  console.log("CRASH", e);
}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
if (fails || process.env.SHOW_LOG) console.log(wlog.split("\n").filter((l) => /rror|✘|exception|audit logs|cut failed/i.test(l)).slice(-30).join("\n"));
// With a shell (Windows) wr is only cmd.exe: stop the whole tree, or wrangler keeps port 8787 busy.
if (WIN) { try { execSync(`taskkill /pid ${wr.pid} /T /F`, { stdio: "ignore" }); } catch {} } else wr.kill("SIGTERM");
fake.kill();
process.exit(fails ? 1 : 0);
