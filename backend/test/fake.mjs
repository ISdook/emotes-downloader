// Fake Discord REST + 7TV for testing the Worker with `wrangler dev`. Records every request.
import http from "node:http";
import { readFileSync } from "node:fs";

const PORT = Number(process.env.FAKE_PORT || 8788);
const BOT = "1575959367180881950";
const G = "111111111111111111";          // test server
const OWNER = "200000000000000001";
const ADMIN_U = "200000000000000002";     // has Administrator via role
const MOD_U = "200000000000000003";       // Manage Expressions only
const CREATOR_U = "200000000000000004";   // Create Expressions only
const NOBODY = "200000000000000005";      // no perms

const roles = [
  { id: G, name: "@everyone", permissions: "0", position: 0 },
  { id: "300000000000000001", name: "Admins", permissions: String(1n << 3n), position: 5, color: 0xff0000 },
  { id: "300000000000000002", name: "Mods", permissions: String(1n << 30n), position: 4 },
  { id: "300000000000000003", name: "Creators", permissions: String(1n << 43n), position: 3 },
  { id: "300000000000000004", name: "Emote Team", permissions: "0", position: 2 },
  { id: "300000000000000009", name: "Bot role", permissions: String((1n << 30n) | (1n << 43n) | (1n << 7n) | (1n << 10n) | (1n << 11n) | (1n << 14n)), position: 6, managed: true },
];
const members = {
  [OWNER]: [], [ADMIN_U]: ["300000000000000001"], [MOD_U]: ["300000000000000002"],
  [CREATOR_U]: ["300000000000000003", "300000000000000004"], [NOBODY]: [], [BOT]: ["300000000000000009"],
};
let emojis = [
  { id: "400000000000000001", name: "KEKW", animated: false },
  { id: "400000000000000002", name: "catJAM", animated: true },
  { id: "400000000000000003", name: "KEKW", animated: false },          // duplicate name on purpose
];
let lastEmoji = null, lastSticker = null;
let stickers = [
  { id: "500000000000000001", name: "wave", format_type: 1 },
  { id: "500000000000000002", name: "dance/party", format_type: 2 },
  { id: "500000000000000003", name: "lottie", format_type: 3 },
  { id: "500000000000000004", name: "gifsticker", format_type: 4 },
];
const channels = [
  { id: "600000000000000000", name: "Text", type: 4, position: 0 },
  { id: "600000000000000001", name: "general", type: 0, position: 1, parent_id: "600000000000000000", permission_overwrites: [] },
  { id: "600000000000000002", name: "bot-commands", type: 0, position: 2, parent_id: "600000000000000000", permission_overwrites: [] },
  { id: "600000000000000003", name: "emote-log", type: 0, position: 3, permission_overwrites: [] },
  { id: "600000000000000004", name: "locked-log", type: 0, position: 4,
    permission_overwrites: [{ id: G, type: 0, allow: "0", deny: String(1n << 11n) }] },
  { id: "600000000000000005", name: "Voice", type: 2, position: 5, permission_overwrites: [] },
];
let audit = [];           // newest first, like Discord
const chaosHits = {};
let nextId = 700000000000000000n;
const sent = [];          // messages posted to channels
const log = [];

function snow() {
  const t = (BigInt(Date.now()) - 1420070400000n) << 22n;
  nextId = t > nextId ? t : nextId + 1n;
  return String(nextId);
}

function send(res, status, data, type = "application/json") {
  res.writeHead(status, { "content-type": type, "access-control-allow-origin": "*" });
  res.end(type === "application/json" ? JSON.stringify(data) : data);
}

const PNG = readFileSync(new URL("./tiny.png", import.meta.url));
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");   // 1x1 GIF

const server = http.createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  const url = new URL(req.url, "http://x");
  const p = url.pathname.replace(/^\/api\/v10/, "");
  const M = req.method;
  const rest0 = (/^\/guilds\/\d+(\/.*)?$/.exec(p) || [])[1] || "";
  log.push({ M, p: p + url.search, auth: req.headers.authorization || "", body: body.slice(0, 300) });
  let m;

  // --- test control
  if (p === "/_log") return send(res, 200, log.splice(0));
  if (p === "/_sent") return send(res, 200, sent.splice(0));
  if (p === "/_audit" && M === "POST") {            // add an audit log entry (a change made by hand in Discord)
    const e = JSON.parse(body);
    e.id = snow();
    audit.unshift(e);
    return send(res, 200, e);
  }
  if (p === "/_seed" && M === "POST") {             // stress.mjs: many emojis / stickers with awkward names
    const q = JSON.parse(body);
    const en = ["KEKW", "kekw", "CON", "nul", "emote", "KEKW", "x".repeat(32), "aux"];
    const sn = ["dance/party", "CON", "Ünïcode ✓", "...", "a".repeat(120), "😀😀", "wave", "WAVE", "com1", " spaced "];
    for (let i = 0; i < (q.emojis || 0); i++) emojis.push({ id: snow(), name: en[i % en.length], animated: i % 3 === 0 });
    for (let i = 0; i < (q.stickers || 0); i++) stickers.push({ id: snow(), name: sn[i % sn.length], format_type: [1, 2, 3, 4][i % 4] });
    return send(res, 200, { emojis: emojis.length, stickers: stickers.length });
  }
  if (p === "/_state") return send(res, 200, { emojis, stickers, lastEmoji, lastSticker });

  // --- chaos (stress.mjs): 01C429… = 7TV says 429 twice, 01CJSN… = broken JSON, 01CTRC… = the file is cut
  //     off, 01C503… = the file answers 503 once. Counted per path.
  chaosHits[p] = (chaosHits[p] || 0) + 1;
  if ((m = /^\/v3\/emotes\/(01C(429|JSN)[0-9A-Z]{18,20})$/.exec(p))) {
    if (m[2] === "429" && chaosHits[p] <= 2) { res.writeHead(429, { "retry-after": "1", "content-type": "application/json" }); return res.end("{}"); }
    if (m[2] === "JSN") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"id": "x", "name": "half'); }
  }
  if (p.startsWith("/cdn/01CTRC")) {
    res.writeHead(200, { "content-type": "image/png", "content-length": String(PNG.length + 5000) });
    res.write(PNG.subarray(0, 40));
    return setTimeout(() => res.destroy(), 50);
  }
  if (p.startsWith("/cdn/01C503") && chaosHits[p] <= 1) { res.writeHead(503); return res.end("busy"); }
  if (rest0 === "/emojis" && M === "POST" && /"name":"drop/.test(body) && (chaosHits["drop"] = (chaosHits["drop"] || 0) + 1)) {
    return req.socket.destroy();                                        // Discord's connection drops
  }
  if (rest0 === "/emojis" && M === "POST" && /"name":"boom/.test(body)) {
    res.writeHead(502, { "content-type": "text/html" }); return res.end("<html>502 Bad Gateway</html>");
  }

  // --- 7TV
  if ((m = /^\/v3\/emotes\/([0-9A-Za-z]{24,26})$/.exec(p))) {
    if (m[1].startsWith("01AWIDE") || m[1].startsWith("01BWIDE")) {   // animated wide emote (01BWIDE: broken file)
      return send(res, 200, { id: m[1], name: "uuh", animated: true,
        host: { url: `http://127.0.0.1:${PORT}/cdn/${m[1]}`, files: [
          { name: "4x.gif", format: "GIF", width: 228, height: 128, size: GIF.length },
          { name: "1x.gif", format: "GIF", width: 57, height: 32, size: GIF.length }] } });
    }
    const wide = m[1].startsWith("01WIDE");
    return send(res, 200, { id: m[1], name: wide ? "Oda Meeting!!" : "ㅋㅋ", animated: false,
      host: { url: `http://127.0.0.1:${PORT}/cdn/${m[1]}`, files: [
        { name: "4x.png", format: "PNG", width: wide ? 384 : 128, height: wide ? 112 : 128, size: PNG.length },
        { name: "1x.png", format: "PNG", width: wide ? 96 : 32, height: wide ? 28 : 32, size: PNG.length }] } });
  }
  if (p.startsWith("/cdn/01AWIDE")) return send(res, 200, GIF, "image/gif");
  if (p.startsWith("/cdn/01BWIDE")) return send(res, 200, Buffer.from("this is not a picture"), "image/gif");
  if (p.startsWith("/cdn/")) return send(res, 200, PNG, "image/png");
  if (p === "/v3/gql") {
    const q = JSON.parse(body).variables;
    const items = Array.from({ length: 6 }, (_, i) => ({ id: `01GQL${String(i).padStart(21, "0")}`, name: `${q.query || "emote"}${i}`,
      animated: i % 2 === 0, host: { url: `//cdn.7tv.app/emote/x${i}`, files: [{ name: "4x.webp", width: i === 0 ? 384 : 128, height: 128, format: "WEBP" }] },
      owner: { display_name: "someone" } }));
    return send(res, 200, { data: { emotes: { count: 600, items } }, _seen: q });
  }

  // --- Discord
  if (p === "/users/@me/guilds") return send(res, 200, [{ id: G, name: "Test Server" }]);
  if (p === "/applications/@me") return send(res, 200, { description: "", approximate_guild_count: 1 });
  if ((m = /^\/webhooks\/\d+\/([^/]+)\/messages\/@original$/.exec(p))) {
    sent.push({ webhook: m[1], ...JSON.parse(body || "{}") });
    return send(res, 200, {});
  }
  if ((m = /^\/channels\/(\d+)\/messages$/.exec(p)) && M === "POST") {
    if (m[1] === "600000000000000004") return send(res, 403, { code: 50013, message: "Missing Permissions" });
    sent.push({ channel: m[1], ...JSON.parse(body) });
    return send(res, 200, { id: snow() });
  }
  if (!(m = /^\/guilds\/(\d+)(\/.*)?$/.exec(p))) return send(res, 404, { message: "nope", code: 0 });
  if (m[1] !== G) return send(res, 404, { code: 10004, message: "Unknown Guild" });
  const rest = m[2] || "";
  if (rest === "") return send(res, 200, { id: G, name: "Test Server: Ünïcode/✓", icon: null, owner_id: OWNER, roles, emojis, stickers, premium_tier: 1 });
  if (rest === "/channels") return send(res, 200, channels);
  if ((m = /^\/members\/(\d+)$/.exec(rest))) {
    return members[m[1]] ? send(res, 200, { user: { id: m[1] }, roles: members[m[1]] }) : send(res, 404, { code: 10007 });
  }
  if (rest.startsWith("/audit-logs")) {
    const before = url.searchParams.get("before");
    let list = audit;
    if (before) list = list.filter((e) => BigInt(e.id) < BigInt(before));
    const users = [{ id: MOD_U, username: "mod_person", global_name: "Mod Person" }, { id: BOT, username: "Emotes Downloader" }];
    return send(res, 200, { audit_log_entries: list.slice(0, Number(url.searchParams.get("limit") || 50)), users });
  }
  if (rest === "/emojis" && M === "POST") {
    const b = JSON.parse(body);
    const e = { id: snow(), name: b.name, animated: b.image.startsWith("data:image/gif") };
    const raw = Buffer.from(b.image.split(",")[1] || "", "base64");     // PNG: width / height from the IHDR chunk
    lastEmoji = { mime: b.image.slice(5, b.image.indexOf(";")), bytes: raw.length,
      w: raw.length > 24 && raw.readUInt32BE(12) === 0x49484452 ? raw.readUInt32BE(16) : null,
      h: raw.length > 24 && raw.readUInt32BE(12) === 0x49484452 ? raw.readUInt32BE(20) : null };
    emojis.push(e);
    audit.unshift({ id: snow(), action_type: 60, user_id: BOT, target_id: e.id, changes: [{ key: "name", new_value: e.name }] });
    return send(res, 201, e);
  }
  if (rest === "/stickers" && M === "POST") {
    const txt = String(body);
    const field = (n) => { const m = new RegExp(`name="${n}"\\r\\n\\r\\n([^\\r]*)`).exec(txt); return m ? m[1] : null; };
    const ft = /name="file"; filename="([^"]*)"\r\nContent-Type: ([^\r]+)/.exec(txt);
    lastSticker = { name: field("name"), tags: field("tags"), filename: ft && ft[1], type: ft && ft[2] };
    const st = { id: snow(), name: field("name") || "uploaded", format_type: ft && /gif/.test(ft[2]) ? 4 : 1 };
    stickers.push(st);
    return send(res, 201, st);
  }
  if ((m = /^\/(emojis|stickers)\/(\d+)$/.exec(rest))) {
    const list = m[1] === "emojis" ? emojis : stickers;
    const it = list.find((x) => x.id === m[2]);
    if (!it) return send(res, 404, { code: 10014, message: "Unknown" });
    if (M === "GET") return send(res, 200, it);
    if (M === "PATCH") { it.name = JSON.parse(body).name; return send(res, 200, it); }
    if (M === "DELETE") {
      if (m[1] === "emojis") emojis = emojis.filter((x) => x !== it); else stickers = stickers.filter((x) => x !== it);
      res.writeHead(204); return res.end();
    }
  }
  if (rest === "/stickers") return send(res, 200, stickers);
  return send(res, 404, { message: `fake: ${M} ${p}` });
});
server.listen(PORT, "127.0.0.1", () => console.log(`fake on ${PORT}`));
