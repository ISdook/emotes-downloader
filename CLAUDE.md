# CLAUDE.md

Notes for Claude (and other AI coding agents) working on **Emotes Downloader**. Read this before changing code.

## What this is

A Windows desktop app by ISdook that downloads 7TV emotes and turns them into Discord emoji (128×128, ≤ 256 KB) and stickers (320×320, ≤ 512 KB). It can cut big emotes into pieces (`:KEKW1: :KEKW2:`). It also has:
- a Converter tab for your own files
- a Browse 7TV window
- a tray icon with a flyout panel
- "Log in with Discord" and a public bot that adds emotes to the user's servers (plus a dashboard website and `/emote add`)
- an auto-updater that installs new versions from GitHub Releases

Users are mostly Arabic speakers on Windows 10/11. Expect Arabic letters in paths and user names.

## Layout

Everything is in one file, **`emotes_downloader.py`** (~6,700 lines). The sections, top to bottom:

| Section (search for the comment) | What's in it |
|---|---|
| top | `__version__`, constants, quality tiers, 7TV API (`EmoteRef`, `fetch_*`, `search_emotes`, `download_emote`, `fetch_thumb*`) |
| `# Image processing` | `load_frames`, `plan_grid`, `compose`, GIF/PNG encoding (shared palette, delta frames), `make_emote` |
| `# Converter` | `convert_media`, ffmpeg download (`NeedFFmpeg`, `install_ffmpeg`), `collect_media` |
| `# Discord` | DPAPI `protect`/`unprotect`, local login catcher `discord_wait_for_code`, `backend_request`, `PublicLink` |
| `# Auto-updater` | `check_for_update`, `apply_update`, portable swap (`finish_portable_update`, `portable_handoff`, `cleanup_after_update`), changelog |
| `# Error log` | `log_error`, `scrub`, `install_error_hooks` (sys/threading excepthook + faulthandler `session-<pid>.txt`), `close_error_log`, crash detection on next start |
| `# Settings` | `DEFAULTS`, `load_config`/`save_config`, save-location presets |
| `# Theme` | `PALETTES` (light / dark / oled), `accent_tokens` (accent, hover, pressed, subtle, border, text, focus, `on_accent` auto contrast), `Tok`, `C` and `V`, `build_theme_tokens` |
| `# Icons` | `draw_icon`: every icon is drawn with Pillow (no icon files) |
| `# GUI` → `run_gui()` | helpers (`scoped_global_binds`, `clipboard_seq`, `showing`), `FastList` (canvas-based Files list), `SendList` (emotes in the Send to Discord panel) and `class App`. App sections are marked `# ================= name =================` |
| `# Command line` | `run_cli`, and `__main__` (handles `--finish-update`, `--update`, `--tray`) |

Other files:
- `CHANGELOG.md` – one `## vX.Y.Z — YYYY-MM-DD` section per release. The build fails without it, and it becomes the release notes and the app's "What's new" window.
- `README.md` – the user guide shown on GitHub, with screenshots in `docs/`.
- `.github/workflows/release.yml` – builds everything on `windows-latest` when a `v*` tag is pushed or a release is published.
- `installer.iss` – Inno Setup script for the setup .exe. It installs per user (`PrivilegesRequired=lowest`).
- `tools/release_notes.py` – prints `__version__` or a CHANGELOG section. Used by the workflow.
- `run.bat`, `build_exe.bat`, `requirements.txt` – for running from source and building locally on Windows.
- `assets/` – `icon.png`, `icon.ico`, `tray.png`.
- `backend/` – the Cloudflare Worker at https://emotes-downloader.isdook.workers.dev (public bot, "Log in with Discord", dashboard website, `/emote` and `/sticker` commands). `src/index.js` (API, login, permission checks, interactions, cron), `src/audit.js` (emote/sticker change log + audit-log cron), `src/guildcfg.js` (per-server settings, command restrictions, signed export links), `src/pieces.js` (cutting with Cloudflare Images), `src/web/` (dashboard page, CSS, browser JS and `vendor/jszip.min.js`, bundled as text), `migrations/` (D1 SQL), `scripts/setup-discord.mjs` (registers commands, interactions URL, bot name/picture), `test/` (fake Discord + 7TV and `run.mjs`, see Testing).
- `tests/gui_smoke.py` – headless GUI smoke test (Settings, reset, tabs, tray panel, leaked handlers). Deployed by `.github/workflows/backend.yml` on every push that touches `backend/`. Cloudflare account `386862aca310d121c9694051718d8a85`, Discord app `1575959367180881950`. Secrets live only in GitHub repo secrets (`CLOUDFLARE_API_TOKEN`, `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_SECRET`) and the Worker; never in code.

Dependencies: Python 3.12, Pillow, customtkinter, pystray, tkinterdnd2. PyInstaller only for builds.

## Releasing (every user-visible change ships as a release)

1. Bump `__version__` in `emotes_downloader.py`.
2. Add a `## vX.Y.Z — YYYY-MM-DD` section at the top of `CHANGELOG.md`. Write it for users, in plain English.
3. Update `README.md` if a feature or screen changed.
4. Commit, then push to `main`.
5. Publish a GitHub release with the tag `vX.Y.Z`, target `main`, title `vX.Y.Z` and the changelog section as its text. Pushing the tag also works from a normal PC, but Claude's cloud sandbox can't push tags (HTTP 403), so publish there through the GitHub website. The workflow checks that the tag matches `__version__` and attaches four files. The updater depends on these names, so don't rename them:
   - `Emotes-Downloader-Portable.exe`
   - `Emotes-Downloader-Setup.exe`
   - `emotes_downloader.py`
   - `Emotes-Downloader-Python.zip`
6. Wait for the "Release" workflow to finish, and check that all four files are on the release.

The owner (ISdook) has given standing permission to publish releases without asking first.

## Theme (v1.15)

- **Never hardcode a colour.** CTk widgets take `C["name"]`: a `Tok` that CTk treats as a (light, dark) pair but that always answers with the current theme, so a theme or accent change is only a redraw. Plain Tk widgets, canvas items and Pillow get `V["name"]` (the current `#RRGGBB`) and must repaint in an `on_theme(widget, fn)` hook (removed when the widget is destroyed). Icons: pass a token to `self.ico(name, C[...], size)` and they follow by themselves.
- Text/icons on an accent fill use `C["on_accent"]`; accent used as text or an icon on a card uses `C["accent_text"]`; outlines for keyboard focus use `C["focus"]`. Never `"white"` on an accent.
- `apply_theme()` runs in `run_gui()` before the first window exists (no flash). Switching calls CTk's `AppearanceModeTracker.update_callbacks` (wrapped: one `update_idletasks` for the whole redraw, then icons, then `on_theme` hooks). Dark and OLED are both CTk's "dark" index; `THEME["dark_variant"]` picks the palette.
- On a theme switch, `_windows_set_titlebar_color` is replaced by a DWM call (no hide/show of every window). At window creation CustomTkinter's own code still runs, then the Windows 11 caption colour is set.
- `ctk.ThemeManager.theme` defaults point at tokens, so widgets without explicit colours follow the theme too.
- `tests/theme_test.py` switches every mode and extreme accents live, scans every widget and canvas item for colours left from the old theme, checks contrast, saving and a flash-free restart.

## Things that broke before (don't repeat them)

- **Arabic and other non-ASCII paths.** Don't write `.bat`/`cmd` scripts with paths in them: cmd reads them in the legacy code page and garbles the path. That broke the old portable updater. Do file work in Python.
- **The updater runs on the user's OLD version.** A fix to `apply_update` only helps once users have that version. `finish_portable_update` runs inside the newly downloaded .exe, and `installer.iss` belongs to the new setup, so fixes there apply right away.
- **Portable updates must leave one .exe.**
  - The new `X.new.exe` takes over `X.exe`. If the old file is locked, it renames it aside to `X.old.exe` (renaming a running .exe is allowed on Windows).
  - `cleanup_after_update` deletes `X.new.exe` and `X.old*.exe`.
  - Opening a leftover `X.new.exe` hands off to `X.exe` (`portable_handoff`).
  - Only ever delete those leftover names, never other files in the folder.
- **Pillow WebP frame durations.** `info["duration"]` is only filled in after the frame is decoded: call `im.load()` or `convert()` before reading it. Skipping this made the Browse previews play in slow motion. Durations ≤ 10 ms play at 100 ms, as in browsers.
- **`Image.Resampling.NEAREST == 0`**, which is falsy. Write `if method is None`, never `method or LANCZOS`.
- **CTkScrollableFrame** has a 200 px minimum because of its scrollbar. Shrink `_scrollbar` when you want a short box.
- **Never build one CTk widget per list row for big lists.** 800 rows made adding and clicking take seconds. Use `FastList`, which draws only the visible rows on one canvas, or a `tk.Listbox`. Update single rows instead of rebuilding the list.
- **Memory with big batches.** Free `frames`/`raw` after saving or converting items that aren't on screen. The Emotes tab keeps 40 decoded files (LRU in `_remember_loaded`).
- **Late binding in lambdas inside loops.** Bind loop variables as defaults (`lambda lbl=lbl: ...`).
- **Narrow side panels.** Settings rows and the options columns (Emotes 320 px, Converter 330 px) have fixed widths. After adding a control, take a screenshot and check that nothing at the bottom is cut off.
- **Never redraw a preview on every `<Configure>`.** Tab switches, restoring the window and each step of a resize send `<Configure>`; re-making a big animated preview there froze the app for ~0.5–1 s each time. Use `_on_canvas_size` (redraws only when the size really changed, debounced). The Emotes preview is composed on a background thread (`_preview_pool`), first frame right away; PhotoImages are only made on the UI thread, in small chunks.
- **Animations must pause when they can't be seen.** Every `after()` animation loop checks `showing(widget)` (other tab, minimized, tray) and waits 250 ms instead of swapping frames.
- **CustomTkinter leaks app-wide handlers.** `CTkScrollableFrame` (and `CTkToplevel` in CTk 6) call `bind_all` and never unbind, so every window opened made every click and scroll slower and kept closed windows in memory. `run_gui` wraps both classes with `scoped_global_binds` to remove them on destroy. Don't call `bind_all` yourself.
- **Never set `WS_EX_COMPOSITED` on a Tk window.** A v1.14 "Smooth drawing" option did this to stop flicker. Afterwards every new `CTkToplevel` (Settings, Log, dialogs) hung forever inside CustomTkinter's `update()` on Windows. The xvfb smoke test can't catch Win32-only bugs like this, so run `tests/gui_smoke.py` on Windows too when you touch native window styles.
- **Tk photos are a limited Windows resource.** Browse 7TV made one `PhotoImage` per frame (up to 240 per emote) and never freed them; after a few pages of animated emotes Tk ran out of GDI handles and aborted the app (`0x80000003` in `create_image`, issue #1). Previews now have ≤ `THUMB_MAX_FRAMES` (60) frames, the window keeps ≤ `PHOTO_BUDGET` (2400) photos (far-off-screen emotes give theirs back, `fill_visible` places them again on scroll), and a new search frees the old ones. `tests/browse_photos.py` checks this.
- **Fully see-through GIF frames broke the file.** In `encode_gif`'s disposal-2 path, a frame that's completely transparent equals Pillow's cleared background, so Pillow wrote a second `GIF89a` header mid-file (every Pillow version; browsers / Discord stop there). Such frames get their own spare transparent index (`tindex + 1`, palette ≤ 254 colours) and per-frame `info["transparency"]`; never pass `transparency=` to `save()` there. `tests/stress/test_core.py encoding` checks it.
- **Network errors must not escape as raw exceptions.** `http_get` retries 429 / 5xx / dropped / cut-off downloads (Retry-After ≤ 10 s, else 0.5, 1, 2 s; a timeout only once) and turns everything into `RuntimeError` / `NotFound`. `download_emote` only catches `RuntimeError`, so a raw `IncompleteRead` / `TimeoutError` used to skip the format fallback and fail the emote. `backend_request` does the same with `DiscordError` (non-JSON answers, cut connections) and waits for 429s in 0.25 s steps so `cancel` (Stop) works.
- **Write files with `write_file`** (temp file + `os.replace`, retries a Windows sharing violation for ~4 s, readable errors for a full disk / read-only folder). Never `write_bytes` an output file directly: a full disk left half-written emotes.
- **Windows device names.** `sanitize_name` and `folder_name` never return CON / PRN / AUX / NUL / COM1–9 / LPT1–9 (also `COM` + a piece number); the export page's ZIP names don't either. `folder_name` is ≤ 80 characters.
- **Set item state on the worker thread, not in a queued `self.ui` call.** The Converter queued `status="working"` for the UI; it ran after the file had finished and left rows stuck on "working…".
- **Don't poll the clipboard on the UI thread.** Windows makes the copying app render its data, which can block for a long time. `_watch_clipboard` reads only when `GetClipboardSequenceNumber` changes, and not at all when the option is off.
- **Dialogs from a window with a grab need a parent.** `filedialog` without `parent=` opens behind a grabbed window (Settings), which then looks frozen. Pass `parent=` and release the grab while it's open.
- **Late callbacks into closed windows.** Login, logout and update checks finish after the user may have closed Settings. Settings is built once and hidden (`withdraw`), pages are cached frames, and `rebuild(page)` checks the window still exists. Each page is built inside an error boundary.
- **`self.discord.d` is the same dict as `self.cfg["discord_public"]`.** Never replace or clear `cfg` without keeping that dict (Reset all settings used to lose the login).
- **Settings file values can be anything.** `load_config` runs `_clean_config`, which puts back defaults for wrong types / out-of-range values. Add new keys to `DEFAULTS` so they're checked too.

## Discord feature rules (from the owner)

Only one mode: **Log in with Discord** with the public bot (`PublicLink`, `App.discord`). The old "own bot" mode (`DiscordLink`) was removed in v1.12.0 at the owner's request; on start the app deletes any old `cfg["discord"]` (own bot token) and shows a one-time hint to log in.

Public bot / backend rules (non-negotiable):
- The bot token and client secret never go in the app. The app only sends its session token (Bearer) to the backend.
- The client never gets the bot's server list. `/api/guilds` returns only the user's servers: **ready** (bot in + Administrator / Manage Expressions / Create Expressions) and **invite** (bot not in + Administrator / Manage Server).
- Every server action re-checks live, with the bot, that the user is in that server and has the permission (`authorize()`); 403 otherwise. Never trust a guild_id alone.
- Logout deletes the session, revokes the Discord token and clears cached lists. Session tokens are stored only hashed; Discord tokens only AES-GCM encrypted.
- Desktop login: `/auth/app?state&challenge` → Discord → `/auth/callback` → one-time ticket to `http://127.0.0.1:53682/callback` → `/auth/redeem` with the verifier.
- Test the backend with `cd backend && npm install && node test/run.mjs`: it runs `wrangler dev` against a fake Discord + 7TV (`test/fake.mjs`) and checks commands, permissions, settings, the change log and cron, export links and the 7TV browser API (all should PASS). Set `LANG=C.UTF-8` if a headless browser is used for the dashboard, or Chrome names non-ASCII downloads "download".

Bot rules:
- The bot is named **Emotes Downloader** and uses the app icon. `backend/scripts/setup-discord.mjs` sets the name, picture and bio after every deploy. The picture is uploaded only when the name changes, or when you run the Backend workflow by hand with **force_picture** (Discord limits picture changes). `backend/src/web/icon.png` must be a copy of `assets/icon.png`.
- The bio (`src/profile.js`, ≤ 400 characters) has the GitHub link, "Made by ISdook" and the server count. A cron every 30 minutes updates the count. `/api/stats` gives only the number, never the server list.
- **Cloudflare Workers Free only**: HTTP interactions (no Gateway / WebSocket, no "Watching X servers" presence), 10 ms CPU, 50 subrequests per run, one cron trigger `* * * * *` (`scheduled()` decides: audit-log poll every minute, bio at :00/:30, cleanup 03:17 UTC). No heavy work on the Worker: ZIPs are made in the browser.
- `/emote add`: **no `name` option** (removed at the owner's request: always the 7TV name, cleaned to `[A-Za-z0-9_]{2,32}`, fallback `emote`; a `name` sent by an old command registration is ignored). `cut` defaults to **false**; `fit` is a choice of `fill` (default) / `stretch` / `bars` / `crop`. Pieces are `<name>1…<name>N` with the name shortened to fit 32. The dashboard keeps cutting on by default (checkbox) and still lets you type a name.
- **Fit** (`pieces.js` `cfFit`): the app's names on top of Cloudflare fits. `stretch` → `squeeze`, `bars` → `pad` (see-through), `crop` → `cover`, `fill` → `squeeze` only when the shape is within ~15% (0.87–1.15), else `pad`. The web's Fill is stricter than the app's (≤ 33%) on purpose: a 1.5:1 emote cut in 2 looked squashed. With Fill, a single (uncut) emoji is 7TV's own file; Stretch / Bars / Crop make a 128 px square (`squareWithImages`, ANIM_STEPS / still steps). The dashboard remembers the choice in `localStorage`.
- **Stickers on the dashboard**: `POST /api/guilds/<id>/7tv` with `as: "sticker"` makes one square with Images at 320 → 240 → 160 px (`STICKER_STEPS`) until ≤ 512 KB, **PNG or GIF** (Discord stickers can't be WebP), checks free sticker slots, and uploads with `createSticker` (also used by `/stickers` uploads). Own files: still pictures are made 320 × 320 PNG in the **browser** (canvas, with the fit), GIF / APNG and 320 × 320 PNGs are sent as they are. Animated stickers from 7TV are often over 512 KB even at 160 px (Cloudflare GIFs are big): the error points to the desktop app.
- **Dashboard ZIP**: `POST /api/guilds/<id>/export-link` (Administrator or Manage Expressions, checked live) returns the same signed `/export` link as the commands; the page opens it in a new tab. Emotes and stickers are separate ZIPs.
- **Website changelog** at `/changelog` (`WEB_CHANGES` in `app.client.js`, newest first, tags `new` / `fix` / `change`). Add a plain-English entry for every website or bot change people can see, in the same commit. The start page links the newest entry. App changes stay in `CHANGELOG.md`.
- **Desktop app card** on the server page (`appCard`): it's the owner's own app, so it says "Our desktop app" (never "Sponsored"); the × hides it for the browser session.
- `/emote zip` and `/sticker zip`: Administrator or Manage Expressions, checked on every use (interaction `member.permissions`) and again live when the export page asks for the list. The answer is ephemeral with a link button to `/export?type&guild&uid&exp&sig` (HMAC-SHA256, key derived from the client secret, **5 minutes**). `/api/export` checks the user live every time, but the server's list itself is cached for 5 minutes (`EXPORT_CACHE_SECONDS`, key `export-<type>-<guild>`), so many people downloading at once cost one Discord call; the page says when the list is older than ~20 s. The page downloads files from Discord's CDN (falls back to `/api/export/file`, a proxy that only serves Discord emoji/sticker files for a valid link) and builds the ZIP with JSZip. `/sticker` has `default_member_permissions` = Manage Expressions; `/emote` can't (Discord applies it to the whole command, and `/emote add` is for Create Expressions too).
- Per-server **Settings** (dashboard, Administrator or Manage Server, table `guild_settings`): Allowed Channels (everyone, threads count via their parent), Allowed Roles (Administrators bypass), log channel. Every command checks them first and answers blocked users ephemerally. Allowed Roles never loosen the zip check.
- **Change log**: changes made through the bot are logged right away with the real user (`AuditQueue`, flushed after the response); the cron reads `/guilds/{id}/audit-logs` for servers with a log channel (oldest-polled first, ≤ 40 subrequests per run), skips entries made by the bot itself, and remembers `last_audit_id`. Turning the log on starts from "now". Posting problems are stored in `log_error` and shown on the dashboard. The invite asks for View Audit Log, View Channel, Send Messages, Embed Links (`BOT_PERMS`, and `PERM_BOT` in the app).
- Wide 7TV emotes are cut into pieces (`src/pieces.js`, same rule as `auto_grid`, max 8) by the **Cloudflare Images binding** (`env.IMAGES`), because the Worker has only 10 ms of CPU on the free plan. `wrangler dev` can't make GIFs ("not supported in local mode"), so locally an animated cut fails. Test the real cut after deploying (the dashboard's `dry: true` preview on `/api/guilds/<id>/7tv` cuts without adding). Free plan: 5,000 different transformations a month.
  - Pieces use `fit: "pad"` with a see-through background (`squeeze` stretched a 1.5:1 emote by 33%). One cut makes at most `MAX_IMAGE_JOBS` (20) image jobs, so with 7TV, up to 8 Discord uploads (plus retries) and the log it stays under the 50-subrequest limit.
  - **All pieces of one emote must be the same size.** Shrinking only the piece over 256 KB gave mismatched halves.
  - **Animated pieces are animated WebP with a quality** (`ANIM_STEPS`: 128 px q80, 128 q60, 96 q60, 64 q60). Cloudflare GIFs are huge (ome5: 354 KB per 128 px piece) and WebP without `quality` is near-lossless (698 KB); q80 is ~120 KB. Discord accepts animated WebP emojis and keeps them animated (tested). Still pieces stay PNG (128, 96, 64).
  - **When a cut was asked for and fails, nothing is added** and the reason is shown (`code: "cut_failed"`). Silently adding one wide emote at the wrong size looked like a bug to users. The one-piece fallback with a note is only for previews.
- Show results line by line: green for success, red with the reason for failure.
- **Send to Discord** sends all ticked Files (`_checked()`), or the current one if none are ticked. Panel items are dicts (`name`, `ext`, `path` or `data`, `kb`, `status`, `msg`); files are read only when sent. One failure never stops the batch; full slots are skipped locally; long 429s are waited out with a countdown and **Stop**; Send again retries only items not added.
- The login (session) is stored with Windows DPAPI (`protect`). Never log or commit tokens.

## Testing (no Windows here, so test headless)

- GUI tests run the real app under `xvfb-run -a -s "-screen 0 1400x900x24" python3.12 <script>`.
- A test script imports `emotes_downloader`, monkeypatches `ctk.CTk.mainloop` to schedule actions with `self.after(...)`, takes screenshots with ImageMagick `import -window root`, then calls `os._exit(0)`. The app object is at `root._emotes_app`.
- Point `ed.CONFIG_PATH` at a temp JSON file so tests don't share settings.
- The sandbox can't reach 7TV, Discord or most websites. Fake them:
  - Monkeypatch `ed.http_get` or `ed.search_emotes` with local files.
  - For Discord, use a small fake REST server and set `ed.DISCORD_API` to it.
- `xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/gui_smoke.py` checks Settings (open/close many times, every page, reset), tab switching, the tray panel and leaked handlers. Pass a broken settings JSON as the argument to test bad persisted state.
- Run `python3.12 -m pyflakes emotes_downloader.py` before committing (ignore the `_tkinter_finder` warning).
- `customtkinter` isn't pinned, so builds get the newest version (6.x at the time of v1.14). Test with the version the release workflow installs.
- **Stress tests** (`tests/stress/`, all should PASS; run them after changes to downloading, saving, encoding, Send to Discord or the Converter):
  - `python3.12 tests/stress/test_core.py [encoding|network|bulk|overlap|names|files|converter|leaks]`: network chaos against `tests/stress/chaos.py` (429, 503, dropped / cut-off / stalled downloads, garbage, 404), 100 emotes in parallel, 4 batches writing the same files, Windows names, disk full / read-only (Linux + root: tmpfs mounts), locked files, the Converter with broken files, memory / file / thread growth. On Windows it also tests a real file lock and saving emotes named CON / NUL / COM1.
  - `xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/stress/test_gui.py` (or run it on Windows without xvfb): 100 emotes with network trouble, rapid clicks, Select all ×301, Save all ×25, tab / Settings / Log / window-state spam during a batch, Send to Discord against a server answering 429 / 500 / garbage / dropped connections, Stop during a 30 s wait, the Converter with broken files; watches UI stalls (> 1.5 s fails) and the error log.
  - `cd backend && npm i --no-save playwright-core && LANG=C.UTF-8 node test/stress.mjs`: 7TV 429 / broken JSON / cut-off files, Discord dropping connections, 40 adds at once, and the export page ZIP with 345 emotes + 124 stickers while the CDN answers 429 / 503 (needs Google Chrome; set `CHROME=` for another path).
- When a change affects layout, take a screenshot and look at it.

## Backend security rules (v1.15 audit)

- **Run `cd backend && npm run test:security` after any backend change** (zero quota, fully offline, see `tests/security/README.md`), plus `node test/run.mjs`.
- **7TV answers are untrusted data.** Only `https://cdn.7tv.app/<folder>/<id>` is ever fetched (`cdnBase`), file names must match `FILE_NAME`, redirects are never followed (`redirect: "manual"`), and a file is read with a cap (`MAX_7TV_FILE`). `SEVENTV_CDN` (a var) adds one allowed origin for tests only.
- **Read request bodies with `readJson` / `readForm` / `readBody`** (hard size caps, 413 over the limit). Never `req.json()` / `req.text()` / `req.formData()` directly: the Free plan has 128 MB memory and 10 ms CPU.
- **Rate limits** are Workers Rate Limiting bindings (`[[ratelimits]]` in `wrangler.toml`, no KV or D1 writes). Anonymous routes use `CF-Connecting-IP` (the edge sets it); signed-in routes use the user id. Never key a limit on `X-Forwarded-For` / `True-Client-IP`. Starting a login writes a D1 row, so `/login` and `/auth/app` have the tightest limits (D1 free plan: 100,000 row writes a day, and it fails hard when used up).
- **`redirect_uri` comes from `PUBLIC_URL`**, never from the request's Host.
- **`caches.default` does nothing on `*.workers.dev`.** `cached()` has an in-memory layer for that. Never put permission decisions in it (`authorize()` reads the member live).
- Every answer gets the headers in `EVERYWHERE` (HSTS, nosniff, frame deny, COOP, permissions policy) through `secure()` in `fetch()`. Cookie-authenticated requests need a same-origin `Origin` for every non-GET and are refused when the browser says `Sec-Fetch-Site: cross-site`.
- Slash-command requests older than 5 minutes are refused (replay). The export file proxy sets the content type from the file extension and sandboxes the answer.

## Error log

- Errors go to `%LOCALAPPDATA%\EmotesDownloader\logs\errors.log` (rolls to `errors.old.log` past 1 MB). Call `log_error(msg, exc)` wherever an exception is caught and shown to the user; `say(msg, "err")` logs by itself (pass `log=False` if you already called `log_error` with the traceback).
- `install_error_hooks()` runs first in `__main__`. Tk callback errors go through `root.report_callback_exception`. Always call `close_error_log()` before `os._exit()`, or the next start thinks the app crashed.
- Everything logged or put in a report goes through `scrub()` (hides the home folder and tokens). Never log Discord tokens or session data.

## Writing style for anything users see

- UI text, CHANGELOG and README use short, plain English, because many users aren't native speakers.
- Say what happened and what to do next ("Couldn't save … Move the app to Documents").
- Don't use jargon in error messages. Suggest a fix when there is one.

## Commits

Use descriptive messages (`vX.Y.Z: what changed`). Never commit secrets, `build/`, `dist/` or `*.new.exe`; `.gitignore` covers these.
