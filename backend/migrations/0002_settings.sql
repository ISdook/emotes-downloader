-- Per-server settings from the dashboard's Settings page.
--   allowed_channels / allowed_roles: JSON arrays of IDs. Empty = no limit.
--   log_channel + log_enabled: where emote & sticker changes are posted.
--   last_audit_id: newest Discord audit log entry already handled (the cron reads only newer ones).
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id         TEXT PRIMARY KEY,
  allowed_channels TEXT NOT NULL DEFAULT '[]',
  allowed_roles    TEXT NOT NULL DEFAULT '[]',
  log_channel      TEXT,
  log_enabled      INTEGER NOT NULL DEFAULT 0,
  last_audit_id    TEXT,
  last_polled      INTEGER NOT NULL DEFAULT 0,      -- ms; the cron polls the longest-waiting servers first
  log_error        TEXT,                            -- last problem (no permission, channel gone…), shown on the dashboard
  updated_by       TEXT,
  updated_at       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS guild_settings_poll ON guild_settings(log_enabled, last_polled);
