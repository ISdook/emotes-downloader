// Offline fake of everything the Worker talks to: Discord (OAuth + REST), 7TV (API, GraphQL, CDN) and the
// Discord CDN. It is plugged in as the Worker's *outbound service*, so EVERY fetch() the Worker makes ends up
// here and nothing can reach the real internet. A request to any other host is recorded as a violation.
//
// Personas (all in this file, nothing real):
//   adminA   Administrator in server A (the bot is in A)
//   memberA  plain member of A, no permissions
//   modA     Manage Expressions in A (used to test losing permissions)
//   adminB   Administrator in server B, which the bot has NOT joined (and who is not in A)
//   (visitor = no login at all)

export const GA = "111111111111111111";
export const GB = "222222222222222222";
export const BOT = "1575959367180881950";
export const USERS = {
  adminA: "200000000000000001",
  memberA: "200000000000000002",
  modA: "200000000000000003",
  adminB: "200000000000000004",
  rlUser: "200000000000000005",        // only used by the rate-limit tests
};
export const OWNER_A = "200000000000000099";
const ADMIN = 1n << 3n;
const MANAGE_EXPR = 1n << 30n;

export const ALLOWED_HOSTS = new Set(["discord.com", "cdn.discordapp.com", "media.discordapp.net", "7tv.io", "cdn.7tv.app"]);

// 24-26 character 7TV ids
export const TV = {
  good: "01GOODEMOTE00000000000000",
  evilHost: "01EVILHOST00000000000000A",
  evilIp: "01EVILIP0000000000000000A",
  evilMeta: "01EVILMETA00000000000000A",
  evilSuffix: "01EVILSUFFIX0000000000000",
  evilUserinfo: "01EVILUSERINFO00000000000",
  evilFile: "01EVILFILE00000000000000A",
  evilScheme: "01EVILSCHEME0000000000000",
  evilV6: "01EVILV6000000000000000AA",
  evilPort: "01EVILPORT0000000000000AA",
  big: "01BIGFILE00000000000000AA",
  bigChunked: "01BIGCHUNKED000000000000A",
  redirect: "01REDIRECT0000000000000AA",
  xss: "01XSSNAME00000000000000AA",
};

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));

export function newWorld() {
  const w = {
    violations: [],            // requests to hosts that are not on the allow list
    calls: [],                 // every outbound call: { host, method, path, auth }
    created: [],               // emojis/stickers "added" in Discord: { guild, name, reason }
    revoked: [],
    tokenExchanges: [],        // redirect_uri of each OAuth code exchange
    hits: {},                  // host/path counters for the SSRF canaries
    bigBytesServed: 0,         // how much of the huge 7TV file the Worker actually pulled
    cdnHtml: new Set(),        // emoji ids whose CDN file is served as text/html (hostile CDN)
    // hostile display names from the very start: they end up in sessions, guild lists, pages and audit reasons
    names: { guildA: `<img src=x onerror="window.__xss=1">"><script>window.__xss=2</script>`, userNames: { adminA: `<img src=x onerror="window.__xss=3">` } },
    perms: {                   // role ids a member of A has (mutable: tests take permissions away)
      [USERS.adminA]: ["300000000000000001"],
      [USERS.memberA]: [],
      [USERS.modA]: ["300000000000000002"],
    },
    emojisA: [
      { id: "400000000000000001", name: "KEKW", animated: false },
      { id: "400000000000000002", name: "catJAM", animated: true },
    ],
    stickersA: [{ id: "500000000000000001", name: "wave", format_type: 1 }, { id: "500000000000000002", name: "../../evil", format_type: 1 }],
    emojisB: [{ id: "400000000000000077", name: "secretB", animated: false }],
    xssGuildName: null,
  };
  return w;
}

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

function rolesA() {
  return [
    { id: GA, name: "@everyone", permissions: "0", position: 0 },
    { id: "300000000000000001", name: "Admins", permissions: String(ADMIN), position: 5 },
    { id: "300000000000000002", name: "Mods", permissions: String(MANAGE_EXPR), position: 4 },
    { id: "300000000000000009", name: "Bot", permissions: String(MANAGE_EXPR | (1n << 43n) | (1n << 7n) | (1n << 10n) | (1n << 11n) | (1n << 14n)), position: 6, managed: true },
  ];
}

export function makeOutbound(w) {
  return async function outbound(request) {
    const url = new URL(request.url);
    const host = url.hostname;
    const path = url.pathname;
    w.calls.push({ host, method: request.method, path, auth: request.headers.get("authorization") || "" });
    if (!ALLOWED_HOSTS.has(host) || url.protocol !== "https:") {
      w.violations.push(`${request.method} ${request.url}`);
      return new Response("blocked by the offline test bench", { status: 599 });
    }
    if (host === "discord.com") return discord(w, request, url);
    if (host === "7tv.io") return sevenTv(w, request, url);
    if (host === "cdn.7tv.app") return sevenTvCdn(w, request, url);
    if (host === "cdn.discordapp.com" || host === "media.discordapp.net") {
      const id = (/(\d{15,21})\.(png|gif)/.exec(path) || [])[1];
      if (id && w.cdnHtml.has(id)) return new Response("<script>alert(1)</script>", { headers: { "content-type": "text/html" } });
      return new Response(PNG, { headers: { "content-type": "image/png" } });
    }
    return new Response("?", { status: 404 });
  };
}

function userFromBearer(w, request) {
  const a = request.headers.get("authorization") || "";
  const m = /^Bearer at-(\w+)$/.exec(a);
  return m ? m[1] : null;
}

async function discord(w, request, url) {
  const p = url.pathname.replace(/^\/api\/v10/, "");
  const M = request.method;
  const botAuth = request.headers.get("authorization") === "Bot bot-token-test";
  let m;
  if (p === "/oauth2/token" && M === "POST") {
    const f = new URLSearchParams(await request.text());
    if (f.get("grant_type") === "authorization_code") {
      w.tokenExchanges.push(f.get("redirect_uri"));
      const who = /^code-(\w+)$/.exec(f.get("code") || "");
      if (!who || !USERS[who[1]]) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: `at-${who[1]}`, refresh_token: `rt-${who[1]}`, expires_in: 604800 });
    }
    return json({ error: "unsupported" }, 400);
  }
  if (p === "/oauth2/token/revoke") { w.revoked.push(new URLSearchParams(await request.text()).get("token")); return json({}); }
  if (p === "/users/@me" && !botAuth) {
    const who = userFromBearer(w, request);
    if (!who || !USERS[who]) return json({ message: "401: Unauthorized", code: 0 }, 401);
    return json({ id: USERS[who], username: who, global_name: w.names.userNames[who] || who });
  }
  if (p === "/users/@me/guilds") {
    if (botAuth) return json([{ id: GA, name: w.names.guildA }]);
    const who = userFromBearer(w, request);
    if (!who) return json({ code: 0 }, 401);
    if (who === "adminB") return json([{ id: GB, name: "Server B", owner: false, permissions: String(ADMIN) }]);
    if (USERS[who] && w.perms[USERS[who]]) {
      const bits = (w.perms[USERS[who]] || []).includes("300000000000000001") ? ADMIN : (w.perms[USERS[who]] || []).includes("300000000000000002") ? MANAGE_EXPR : 0n;
      return json([{ id: GA, name: w.names.guildA, owner: false, permissions: String(bits) }]);
    }
    return json([]);
  }
  if (p === "/applications/@me") return json({ description: "x", approximate_guild_count: 1 });
  if ((m = /^\/guilds\/(\d+)$/.exec(p)) && M === "GET") {
    if (!botAuth) return json({ code: 0 }, 401);
    if (m[1] !== GA) return json({ message: "Missing Access", code: 50001 }, 403);          // the bot is not in B
    return json({ id: GA, name: w.names.guildA, icon: null, owner_id: OWNER_A, roles: rolesA(), premium_tier: 0, emojis: w.emojisA, stickers: w.stickersA });
  }
  if ((m = /^\/guilds\/(\d+)\/members\/(\d+)$/.exec(p)) && M === "GET") {
    if (m[1] !== GA) return json({ message: "Missing Access", code: 50001 }, 403);
    const uid = m[2];
    if (uid === BOT) return json({ user: { id: BOT }, roles: ["300000000000000009"] });
    const roles = w.perms[uid];
    if (!roles) return json({ message: "Unknown Member", code: 10007 }, 404);
    return json({ user: { id: uid }, roles });
  }
  if ((m = /^\/guilds\/(\d+)\/channels$/.exec(p)) && M === "GET") {
    if (m[1] !== GA) return json({ code: 50001 }, 403);
    return json([{ id: "600000000000000001", name: "general", type: 0, position: 1, permission_overwrites: [] }]);
  }
  if ((m = /^\/guilds\/(\d+)\/stickers$/.exec(p)) && M === "GET") return json(m[1] === GA ? w.stickersA : [], m[1] === GA ? 200 : 403);
  if ((m = /^\/guilds\/(\d+)\/emojis$/.exec(p)) && M === "POST") {
    if (m[1] !== GA) return json({ message: "Missing Access", code: 50001 }, 403);
    const b = JSON.parse(await request.text());
    w.created.push({ guild: m[1], kind: "emoji", name: b.name, reason: decodeURIComponent(request.headers.get("x-audit-log-reason") || "") });
    return json({ id: "900000000000000001", name: b.name, animated: false });
  }
  if ((m = /^\/guilds\/(\d+)\/stickers$/.exec(p)) && M === "POST") {
    if (m[1] !== GA) return json({ message: "Missing Access", code: 50001 }, 403);
    w.created.push({ guild: m[1], kind: "sticker", reason: decodeURIComponent(request.headers.get("x-audit-log-reason") || "") });
    return json({ id: "900000000000000002", name: "s", format_type: 1 });
  }
  if ((m = /^\/guilds\/(\d+)\/(emojis|stickers)\/(\d+)$/.exec(p))) {
    // Discord scopes the id to the server in the URL: an id from another server is "Unknown".
    const list = m[1] === GA ? (m[2] === "emojis" ? w.emojisA : w.stickersA) : null;
    if (!list) return json({ message: "Missing Access", code: 50001 }, 403);
    const i = list.findIndex((e) => e.id === m[3]);
    if (i < 0) return json({ message: "Unknown Emoji", code: 10014 }, 404);
    if (M === "DELETE") { w.created.push({ guild: m[1], kind: `delete-${m[2]}`, id: m[3], reason: decodeURIComponent(request.headers.get("x-audit-log-reason") || "") }); list.splice(i, 1); return new Response(null, { status: 204 }); }
    if (M === "PATCH") { const b = JSON.parse(await request.text()); list[i].name = b.name; return json(list[i]); }
    return json(list[i]);
  }
  if (/\/audit-logs/.test(p)) return json({ audit_log_entries: [], users: [] });
  if (/\/channels\/\d+\/messages/.test(p)) return json({ id: "1" });
  return json({ message: "Unknown", code: 0 }, 404);
}

function emoteJson(id, host, files, extra = {}) {
  return { id, name: extra.name || "Pog", animated: false, host: { url: host, files }, owner: { display_name: "someone" }, ...extra };
}
const FILES = [{ name: "4x.png", format: "PNG", width: 128, height: 128, size: 4000 }, { name: "1x.png", format: "PNG", width: 32, height: 32, size: 1000 }];

async function sevenTv(w, request, url) {
  let m;
  if ((m = /^\/v3\/emotes\/([0-9A-Za-z]+)$/.exec(url.pathname))) {
    const id = m[1];
    const good = "//cdn.7tv.app/emote/" + id;
    switch (id) {
      case TV.good: return json(emoteJson(id, good, FILES));
      case TV.evilHost: return json(emoteJson(id, "https://evil.example/pwn", FILES));
      case TV.evilIp: return json(emoteJson(id, "http://127.0.0.1:8080/emote/x", FILES));
      case TV.evilMeta: return json(emoteJson(id, "http://169.254.169.254/latest/meta-data", FILES));
      case TV.evilSuffix: return json(emoteJson(id, "https://cdn.7tv.app.evil.example/emote/x", FILES));
      case TV.evilUserinfo: return json(emoteJson(id, "https://cdn.7tv.app@evil.example/emote/x", FILES));
      case TV.evilFile: return json(emoteJson(id, good, [{ name: "../../../../etc/passwd", format: "PNG", width: 128, height: 128 }, { name: "4x.png?x=https://evil.example", format: "PNG", width: 128, height: 128 }]));
      case TV.evilScheme: return json(emoteJson(id, "file:///etc/passwd", FILES));
      case TV.evilV6: return json(emoteJson(id, "http://[fd00::1]/emote/x", FILES));
      case TV.evilPort: return json(emoteJson(id, "https://cdn.7tv.app:8443/emote/x", FILES));
      case TV.big: return json(emoteJson(id, good, [{ name: "4x.png", format: "PNG", width: 128, height: 128, size: 100 }]));
      case TV.bigChunked: return json(emoteJson(id, good, [{ name: "4x.png", format: "PNG", width: 128, height: 128, size: 100 }]));
      case TV.redirect: return json(emoteJson(id, good, [{ name: "4x.png", format: "PNG", width: 128, height: 128, size: 100 }]));
      default: return json({ error: "not found" }, 404);
    }
  }
  if (url.pathname === "/v3/gql") {
    return json({ data: { emotes: { count: 3, items: [
      emoteJson(TV.good, "//cdn.7tv.app/emote/" + TV.good, FILES, { name: "<img src=x onerror=alert(1)>" }),
      emoteJson(TV.xss, "https://evil.example/e/" + TV.xss, FILES, { name: "evil-preview" }),
      emoteJson("01OTHERGOODEMOTE000000AA", "//cdn.7tv.app/emote/01OTHERGOODEMOTE000000AA", FILES, { name: "ok" }),
    ] } } });
  }
  return json({}, 404);
}

async function sevenTvCdn(w, request, url) {
  w.hits["cdn:" + url.pathname] = (w.hits["cdn:" + url.pathname] || 0) + 1;
  if (url.pathname === `/emote/${TV.big}/4x.png`) {
    // 64 MB "image" in 64 KB chunks; counts how much the Worker really reads
    let sent = 0;
    const chunk = new Uint8Array(65536);
    const stream = new ReadableStream({
      pull(ctl) {
        if (sent >= 64 * 1024 * 1024) { ctl.close(); return; }
        sent += chunk.length;
        w.bigBytesServed = sent;
        ctl.enqueue(chunk);
      },
    });
    return new Response(stream, { headers: { "content-type": "image/png", "content-length": String(64 * 1024 * 1024) } });
  }
  if (url.pathname === `/emote/${TV.bigChunked}/4x.png`) {
    // same, but without Content-Length: only a capped read can stop it
    let sent = 0;
    const chunk = new Uint8Array(65536);
    return new Response(new ReadableStream({ pull(ctl) { if (sent >= 64 * 1024 * 1024) { ctl.close(); return; } sent += chunk.length; ctl.enqueue(chunk); } }), { headers: { "content-type": "image/png" } });
  }
  if (url.pathname === `/emote/${TV.redirect}/4x.png`) {
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
  }
  if (/\/4x\.png$|\/1x\.png$|\/2x\.webp$/.test(url.pathname)) return new Response(PNG, { headers: { "content-type": "image/png", "content-length": String(PNG.length) } });
  return new Response("not found", { status: 404 });
}
