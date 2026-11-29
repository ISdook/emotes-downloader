// Emote & sticker change log.
//
// When a server picks a Log Channel on the dashboard, the bot posts one embed there for every emote or
// sticker that is added, deleted or edited / renamed:
//   * changes made with the bot (dashboard, desktop app, /emote add) are posted right away, with the real
//     person who did it (the Discord audit log would only show the bot);
//   * changes made by hand in Discord are found by a cron every minute that reads the server's audit log
//     (needs the bot's "View Audit Log" permission). Entries made by the bot itself are skipped there, so
//     nothing is posted twice.
// Cloudflare Workers Free allows 50 subrequests per run, so one cron run polls a few servers (the ones
// polled longest ago first) and stops when its budget is used up; the rest are polled on the next minutes.

export const ACTIONS = {
  60: { action: "Added", type: "Emote" },
  61: { action: "Edited / Renamed", type: "Emote" },
  62: { action: "Deleted", type: "Emote" },
  90: { action: "Added", type: "Sticker" },
  91: { action: "Edited / Renamed", type: "Sticker" },
  92: { action: "Deleted", type: "Sticker" },
};

const COLORS = { Added: 0x34c77b, Deleted: 0xff5d6e, "Edited / Renamed": 0xf5b14c };
const DISCORD_EPOCH = 1420070400000n;
const CRON_BUDGET = 40;            // of the 50 subrequests a Workers Free run may make (D1 doesn't count, but keep room)
const GUILDS_PER_RUN = 12;
const MAX_EMBEDS_PER_GUILD = 20;   // per run; anything beyond is summed up in one line

export function snowflakeTime(id) {
  try {
    return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
  } catch {
    return Date.now();
  }
}

export function snowflakeAt(ms) {
  return ((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n).toString();
}

function bigger(a, b) {
  if (!a) return b;
  if (!b) return a;
  return BigInt(a) > BigInt(b) ? a : b;
}

export function previewUrl(ev) {
  if (!ev.id) return null;
  if (ev.type === "Emote") return `https://cdn.discordapp.com/emojis/${ev.id}.${ev.animated ? "gif" : "png"}?size=96`;
  if (ev.format === 3) return null;                                  // Lottie: no picture
  return `https://media.discordapp.net/stickers/${ev.id}.${ev.format === 4 ? "gif" : "png"}?size=160`;
}

// ev: { action, type, id, name, old_name, animated, format, user: { id, name }, at (ms), via }
export function logEmbed(ev) {
  const t = Math.floor((ev.at || Date.now()) / 1000);
  const shown = (n) => (ev.type === "Emote" ? `\`:${n}:\`` : `**${n}**`);
  const name = ev.old_name && ev.old_name !== ev.name ? `${shown(ev.old_name)} -> ${shown(ev.name)}` : shown(ev.name || "?");
  const who = ev.user && ev.user.id
    ? `<@${ev.user.id}>\n${ev.user.name ? `${ev.user.name} · ` : ""}\`${ev.user.id}\``
    : "Unknown";
  const fields = [
    { name: "Name", value: name.slice(0, 1024), inline: false },
    { name: "By", value: who.slice(0, 1024), inline: true },
    { name: "When", value: `<t:${t}:F>\n<t:${t}:R>`, inline: true },
  ];
  if (ev.extra) fields.push({ name: "Details", value: String(ev.extra).slice(0, 1024), inline: false });
  const embed = {
    title: `${ev.type} ${ev.action}`,
    color: COLORS[ev.action] || 0x7c5cff,
    fields,
    footer: { text: ev.via ? `Emotes Downloader · ${ev.via}` : "Emotes Downloader" },
    timestamp: new Date(t * 1000).toISOString(),
  };
  const thumb = previewUrl(ev);
  if (thumb) embed.thumbnail = { url: thumb };
  if (ev.id) embed.description = `ID \`${ev.id}\``;
  return embed;
}

// Turns one Discord audit log entry into a log event (or null if it isn't an emote/sticker change).
export function eventFromEntry(entry, users) {
  const a = ACTIONS[entry.action_type];
  if (!a) return null;
  const ch = Object.fromEntries((entry.changes || []).map((c) => [c.key, c]));
  const nameCh = ch.name || {};
  let name = nameCh.new_value ?? nameCh.old_value ?? null;
  let oldName = null;
  if (entry.action_type === 61 || entry.action_type === 91) {
    oldName = nameCh.old_value ?? null;
    name = nameCh.new_value ?? oldName;
  }
  if (entry.action_type === 62 || entry.action_type === 92) name = nameCh.old_value ?? name;
  const u = users.get(entry.user_id) || {};
  const extra = [];
  if (entry.action_type === 91) {
    for (const key of ["tags", "description"]) {
      const c = ch[key];
      if (c && c.old_value !== c.new_value) extra.push(`${key}: ${c.old_value || "—"} -> ${c.new_value || "—"}`);
    }
  }
  const format = ch.format_type ? Number(ch.format_type.new_value ?? ch.format_type.old_value) : undefined;
  return {
    ...a, id: entry.target_id, name: name || (entry.options && entry.options.name) || "unknown",
    old_name: oldName, format, animated: false,
    user: entry.user_id ? { id: entry.user_id, name: u.global_name || u.username || "" } : null,
    at: snowflakeTime(entry.id), via: "Discord", extra: extra.join("\n") || undefined,
  };
}

// ------------------------------------------------------------------ settings rows

export async function logTarget(env, guildId) {
  const row = await env.DB.prepare("SELECT log_channel, log_enabled FROM guild_settings WHERE guild_id = ?")
    .bind(guildId).first();
  return row && row.log_enabled && row.log_channel ? row.log_channel : null;
}

async function postEmbeds(env, api, guildId, channel, embeds) {
  for (let i = 0; i < embeds.length; i += 10) {
    const r = await api(env, "POST", `/channels/${channel}/messages`, {
      bot: true, json: { embeds: embeds.slice(i, i + 10), allowed_mentions: { parse: [] } },
    });
    if (r.status !== 200 && r.status !== 201) {
      const why = r.status === 403 || (r.data && r.data.code === 50013) || (r.data && r.data.code === 50001)
        ? "The bot can't post in the log channel. Give it View Channel, Send Messages and Embed Links there."
        : r.status === 404 ? "The log channel doesn't exist anymore. Pick another one."
          : `Discord answered ${r.status} when posting the log.`;
      await env.DB.prepare("UPDATE guild_settings SET log_error = ? WHERE guild_id = ?").bind(why, guildId).run();
      return false;
    }
  }
  return true;
}

// Collects the bot's own changes during one request and posts them once at the end (one message for up
// to 10 changes, e.g. all pieces of a cut emote).
export class AuditQueue {
  constructor(env, api) {
    this.env = env;
    this.api = api;
    this.byGuild = new Map();
    this.targets = new Map();
  }

  // Is logging on for this server? (cached for the request; used to skip extra lookups when it's off)
  async enabled(guildId) {
    if (!this.targets.has(guildId)) {
      let t = null;
      try { t = await logTarget(this.env, guildId); } catch { t = null; }
      this.targets.set(guildId, t);
    }
    return !!this.targets.get(guildId);
  }

  add(guildId, ev) {
    if (!this.byGuild.has(guildId)) this.byGuild.set(guildId, []);
    this.byGuild.get(guildId).push({ at: Date.now(), ...ev });
  }

  async flush() {
    const work = [...this.byGuild.entries()];
    this.byGuild.clear();
    for (const [guildId, events] of work) {
      try {
        if (!(await this.enabled(guildId))) continue;
        await postEmbeds(this.env, this.api, guildId, this.targets.get(guildId), events.map(logEmbed));
      } catch (e) {
        console.log("log post failed:", e && e.message);
      }
    }
  }
}

// ------------------------------------------------------------------ cron: changes made by hand in Discord

export async function pollAuditLogs(env, api, botId, budget = CRON_BUDGET) {
  const rows = (await env.DB.prepare(
    "SELECT guild_id, log_channel, last_audit_id FROM guild_settings WHERE log_enabled = 1 AND log_channel IS NOT NULL "
    + "ORDER BY last_polled ASC LIMIT ?").bind(GUILDS_PER_RUN).all()).results || [];
  let used = 0;
  const done = [];
  for (const row of rows) {
    if (used + 3 > budget) break;
    const gid = row.guild_id;
    const r = await api(env, "GET", `/guilds/${gid}/audit-logs?limit=100`, { bot: true });
    used++;
    const t = Date.now();
    if (r.status !== 200) {
      const why = r.status === 403 ? "The bot needs the “View Audit Log” permission to log changes made in Discord."
        : r.status === 404 ? "The bot isn't in this server anymore." : null;
      await env.DB.prepare("UPDATE guild_settings SET last_polled = ?, log_error = COALESCE(?, log_error) WHERE guild_id = ?")
        .bind(t, why, gid).run();
      if (r.status === 429) break;                         // slow down: try the rest next minute
      continue;
    }
    let entries = (r.data && r.data.audit_log_entries) || [];
    const users = new Map(((r.data && r.data.users) || []).map((u) => [u.id, u]));
    const last = row.last_audit_id;
    if (!last) {
      // First run after turning logging on: start from now, don't post the server's old history.
      let base = snowflakeAt(t);
      for (const e of entries) base = bigger(base, e.id);
      await env.DB.prepare("UPDATE guild_settings SET last_audit_id = ?, last_polled = ?, log_error = NULL WHERE guild_id = ?")
        .bind(base, t, gid).run();
      done.push(gid);
      continue;
    }
    // Busy server: more than 100 entries since last time. Read older pages until we reach `last`.
    const oldestOf = (list) => list.reduce((m, e) => (BigInt(e.id) < BigInt(m) ? e.id : m), list[0].id);
    let pages = 1;
    let full = entries.length >= 100;          // the last page read was full: there may be older entries
    while (full && pages < 3 && used + 2 <= budget) {
      const oldest = oldestOf(entries);
      if (BigInt(oldest) <= BigInt(last)) break;
      const more = await api(env, "GET", `/guilds/${gid}/audit-logs?limit=100&before=${oldest}`, { bot: true });
      used++;
      pages++;
      if (more.status !== 200) break;
      const got = (more.data && more.data.audit_log_entries) || [];
      for (const u of (more.data && more.data.users) || []) users.set(u.id, u);
      full = got.length >= 100;
      if (!got.length) break;
      entries = entries.concat(got);
    }
    // Still not back to `last` (more than ~300 changes of any kind since the last poll, or out of budget):
    // the changes in between can't be read now. Say so in the log instead of skipping them silently.
    const gap = full && entries.length > 0 && BigInt(oldestOf(entries)) > BigInt(last);
    const fresh = entries.filter((e) => BigInt(e.id) > BigInt(last)).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    let newest = last;
    for (const e of fresh) newest = bigger(newest, e.id);
    const events = fresh
      .filter((e) => ACTIONS[e.action_type] && e.user_id !== botId)   // the bot's own changes were posted already
      .map((e) => eventFromEntry(e, users))
      .filter(Boolean);
    let embeds = events.slice(0, MAX_EMBEDS_PER_GUILD).map(logEmbed);
    if (events.length > MAX_EMBEDS_PER_GUILD) {
      embeds = embeds.slice(0, MAX_EMBEDS_PER_GUILD - 1);
      embeds.push({ title: "More changes", color: 0x7c5cff,
        description: `…and ${events.length - (MAX_EMBEDS_PER_GUILD - 1)} more emote/sticker changes. See Server Settings → Audit Log.` });
    }
    if (gap) {
      if (embeds.length >= MAX_EMBEDS_PER_GUILD) embeds.splice(embeds.length - 2, 1);   // keep the "More changes" line
      const since = snowflakeTime(last);
      embeds.unshift({ title: "Some changes weren't logged", color: 0x7c5cff,
        description: `The server had too many audit log entries at once, so older emote/sticker changes since <t:${Math.floor(since / 1000)}:f> `
          + "couldn't be read. See Server Settings → Audit Log." });
    }
    let ok = true;
    if (embeds.length) {
      if (used + Math.ceil(embeds.length / 10) > budget) break;      // no room this run: keep `last` as it is
      used += Math.ceil(embeds.length / 10);
      ok = await postEmbeds(env, api, gid, row.log_channel, embeds);
    }
    await env.DB.prepare(`UPDATE guild_settings SET last_audit_id = ?, last_polled = ?${ok ? ", log_error = NULL" : ""} WHERE guild_id = ?`)
      .bind(newest, t, gid).run();
    done.push(gid);
  }
  return { polled: done.length, subrequests: used };
}
