// Per-server settings (dashboard → Settings): where and by whom bot commands may be used, and the log
// channel for emote / sticker changes. Stored in D1 (table guild_settings, migrations/0002_settings.sql).
// Also: the short-lived signed links for /emote zip and /sticker zip.

const enc = new TextEncoder();

export const TEXT_CHANNEL_TYPES = new Set([0, 5]);            // text, announcement: can hold the log
export const COMMAND_CHANNEL_TYPES = new Set([0, 2, 5, 13, 15]); // + voice chat, stage, forum (its posts)
const MAX_LIST = 100;

function parseList(text) {
  try {
    const v = JSON.parse(text || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function emptySettings(guildId) {
  return { guild_id: guildId, allowed_channels: [], allowed_roles: [], log_channel: null, log_enabled: false, log_error: null };
}

export async function getSettings(env, guildId) {
  const row = await env.DB.prepare(
    "SELECT guild_id, allowed_channels, allowed_roles, log_channel, log_enabled, log_error FROM guild_settings WHERE guild_id = ?")
    .bind(guildId).first();
  if (!row) return emptySettings(guildId);
  return {
    guild_id: guildId,
    allowed_channels: parseList(row.allowed_channels),
    allowed_roles: parseList(row.allowed_roles),
    log_channel: row.log_channel || null,
    log_enabled: !!row.log_enabled,
    log_error: row.log_error || null,
  };
}

// Checks a new settings body against the server's real channels and roles. Returns the clean settings.
export function cleanSettings(body, channels, roles, guildId) {
  const chanById = new Map(channels.map((c) => [c.id, c]));
  const roleIds = new Set(roles.map((r) => r.id));
  const ids = (v) => [...new Set((Array.isArray(v) ? v : []).map(String))];
  const allowedChannels = ids(body.allowed_channels).filter((id) => chanById.has(id) && COMMAND_CHANNEL_TYPES.has(chanById.get(id).type));
  const allowedRoles = ids(body.allowed_roles).filter((id) => roleIds.has(id) && id !== guildId);
  if (allowedChannels.length > MAX_LIST || allowedRoles.length > MAX_LIST) {
    return { error: `Pick at most ${MAX_LIST} channels and ${MAX_LIST} roles.` };
  }
  let logChannel = body.log_channel ? String(body.log_channel) : null;
  if (logChannel && !(chanById.has(logChannel) && TEXT_CHANNEL_TYPES.has(chanById.get(logChannel).type))) {
    return { error: "The log channel must be a text channel in this server." };
  }
  const logEnabled = !!body.log_enabled && !!logChannel;
  if (body.log_enabled && !logChannel) return { error: "Pick a log channel first." };
  return { allowed_channels: allowedChannels, allowed_roles: allowedRoles, log_channel: logChannel, log_enabled: logEnabled };
}

export async function saveSettings(env, guildId, s, userId, before) {
  // A new log channel (or turning logging on) starts from "now": the cron doesn't post old history.
  const restart = !before || !before.log_enabled || before.log_channel !== s.log_channel;
  await env.DB.prepare(
    `INSERT INTO guild_settings (guild_id, allowed_channels, allowed_roles, log_channel, log_enabled, last_audit_id, last_polled,
       log_error, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?)
     ON CONFLICT(guild_id) DO UPDATE SET allowed_channels = excluded.allowed_channels, allowed_roles = excluded.allowed_roles,
       log_channel = excluded.log_channel, log_enabled = excluded.log_enabled,
       last_audit_id = CASE WHEN ? THEN NULL ELSE guild_settings.last_audit_id END,
       log_error = NULL, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
    .bind(guildId, JSON.stringify(s.allowed_channels), JSON.stringify(s.allowed_roles), s.log_channel, s.log_enabled ? 1 : 0,
      userId, Date.now(), restart ? 1 : 0).run();
}

// Is this slash command allowed here? Returns null when it is, or the (ephemeral) reason it isn't.
// Allowed Channels: applies to everyone. Allowed Roles: Administrators always pass.
export function commandBlock(settings, it, isAdmin) {
  const ch = settings.allowed_channels;
  if (ch.length) {
    const here = it.channel_id;
    const parent = it.channel && it.channel.parent_id;           // a thread or forum post: its parent counts
    if (!ch.includes(here) && !(parent && ch.includes(parent))) {
      const list = ch.slice(0, 10).map((id) => `<#${id}>`).join(", ");
      return `The bot's commands can't be used in this channel. Use ${ch.length === 1 ? "" : "one of "}${list}${ch.length > 10 ? " …" : ""}.`;
    }
  }
  const roles = settings.allowed_roles;
  if (roles.length && !isAdmin) {
    const mine = (it.member && it.member.roles) || [];
    if (!roles.some((r) => mine.includes(r))) {
      const list = roles.slice(0, 10).map((id) => `<@&${id}>`).join(", ");
      return `Only members with ${roles.length === 1 ? "the role" : "one of these roles"} ${list}${roles.length > 10 ? " …" : ""} can use the bot in this server.`;
    }
  }
  return null;
}

// Effective permissions of a member in one channel (base permissions + the channel's overwrites).
export function channelPerms(base, channel, guildId, memberRoles, userId) {
  const ADMIN = 1n << 3n;
  if (base & ADMIN) return base;
  let p = base;
  const ow = channel.permission_overwrites || [];
  const everyone = ow.find((o) => o.id === guildId);
  if (everyone) p = (p & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  for (const o of ow) {
    if (o.type === 0 && o.id !== guildId && memberRoles.includes(o.id)) {
      allow |= BigInt(o.allow);
      deny |= BigInt(o.deny);
    }
  }
  p = (p & ~deny) | allow;
  const mine = ow.find((o) => o.type === 1 && o.id === userId);
  if (mine) p = (p & ~BigInt(mine.deny)) | BigInt(mine.allow);
  return p;
}

// ------------------------------------------------------------------ signed export links

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

let _hmacKey = null;
async function hmacKey(env) {
  if (_hmacKey) return _hmacKey;
  const base = await crypto.subtle.importKey("raw", enc.encode(env.DISCORD_CLIENT_SECRET), "HKDF", false, ["deriveKey"]);
  _hmacKey = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("emotes-downloader"), info: enc.encode("export-link-v1") },
    base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
  return _hmacKey;
}

export const EXPORT_MINUTES = 5;    // short: a link is made right before it's used
const EXPORT_TYPES = new Set(["emotes", "stickers"]);

function exportPayload(p) {
  return `export|${p.type}|${p.guild}|${p.uid}|${p.exp}`;
}

export async function signExport(env, { type, guild, uid }, minutes = EXPORT_MINUTES) {
  const exp = Math.floor(Date.now() / 1000) + minutes * 60;
  const p = { type, guild, uid, exp: String(exp) };
  const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(exportPayload(p)))));
  return { ...p, sig };
}

export function exportQuery(p) {
  return new URLSearchParams({ type: p.type, guild: p.guild, uid: p.uid, exp: p.exp, sig: p.sig }).toString();
}

// Returns the link's fields when the signature is right and it hasn't expired, else a reason string.
// graceSeconds: extra time after the link's end. The ZIP page loads the list once while the link is valid,
// then fetches files; a big, slow download through the file proxy can go past the link's end.
export async function verifyExport(env, params, graceSeconds = 0) {
  const p = {
    type: params.get("type") || "", guild: params.get("guild") || "", uid: params.get("uid") || "",
    exp: params.get("exp") || "", sig: params.get("sig") || "",
  };
  if (!EXPORT_TYPES.has(p.type) || !/^\d{15,21}$/.test(p.guild) || !/^\d{15,21}$/.test(p.uid) || !/^\d{9,12}$/.test(p.exp)
      || !/^[A-Za-z0-9_-]{43}$/.test(p.sig)) {
    return { error: "This download link isn't valid. Run the command again in Discord." };
  }
  const sig = Uint8Array.from(atob(p.sig.replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), sig, enc.encode(exportPayload(p)));
  if (!ok) return { error: "This download link isn't valid. Run the command again in Discord." };
  if ((Number(p.exp) + graceSeconds) * 1000 < Date.now()) {
    return { error: `This download link expired (links work for ${EXPORT_MINUTES} minutes). Run the command again in Discord.` };
  }
  return { link: p };
}

// File name for a ZIP entry: Windows-safe, and never empty.
export function safeFileName(name, fallback) {
  const n = String(name || "").replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "_").replace(/^[ .]+|[ .]+$/g, "").slice(0, 80);
  return n || fallback;
}

// Where each emote / sticker file is on Discord's CDN, and the name it gets in the ZIP.
export function exportFiles(type, items) {
  const out = [];
  for (const x of items) {
    if (type === "emotes") {
      const ext = x.animated ? "gif" : "png";
      out.push({ id: x.id, name: x.name, ext, file: `${x.id}.${ext}`, url: `https://cdn.discordapp.com/emojis/${x.id}.${ext}` });
    } else {
      const f = Number(x.format_type);
      const ext = f === 3 ? "json" : f === 4 ? "gif" : "png";       // 1 PNG, 2 APNG, 3 Lottie, 4 GIF
      const url = f === 4 ? `https://media.discordapp.net/stickers/${x.id}.gif`
        : `https://cdn.discordapp.com/stickers/${x.id}.${ext}`;
      out.push({ id: x.id, name: x.name, ext, file: `${x.id}.${ext}`, url, format: f });
    }
  }
  return out;
}

// The only Discord CDN files the export proxy may fetch.
export function proxyTarget(type, file) {
  const m = /^(\d{15,21})\.(png|gif|json)$/.exec(String(file || ""));
  if (!m) return null;
  if (type === "emotes") return m[2] === "json" ? null : `https://cdn.discordapp.com/emojis/${m[1]}.${m[2]}`;
  if (m[2] === "gif") return `https://media.discordapp.net/stickers/${m[1]}.gif`;
  return `https://cdn.discordapp.com/stickers/${m[1]}.${m[2]}`;
}
