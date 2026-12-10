# Security test bench (zero quota)

```
cd backend && npm install && npm run test:security
```

Runs the real Worker (`backend/src`) in a local Cloudflare runtime (Miniflare, the engine behind `wrangler dev`)
with in-memory D1 and rate-limit storage. A fake Discord (OAuth, REST, CDN) and fake 7TV (API, GraphQL, CDN) are
plugged in as the Worker's **outbound service** (`world.mjs`), so every `fetch()` the Worker makes lands in the
fake. A request to any other host (evil.example, 127.0.0.1, 169.254.169.254, an IPv6 private address…) is recorded
and fails the run. Nothing can reach the real internet, Cloudflare, KV, D1, R2 or Discord, and no `.wrangler`
state or `.dev.vars` is written. No binding is `remote`, and there is no auth-bypass flag anywhere.

Personas: **adminA** (Administrator in server A, bot joined), **memberA** (plain member of A), **modA** (Manage
Expressions in A), **adminB** (Administrator of server B, which the bot has not joined), and the **visitor** (no login).
Logins go through the real `/login` → Discord → `/auth/callback` flow (and the desktop PKCE flow).

What is checked (≈140 checks): OAuth state / PKCE / redirect_uri / cookie flags; BOLA across guilds, emojis, stickers and
export links; stale permissions; forced browsing and method-override probes; mass assignment; SSRF through 7TV
answers; oversized bodies and 64 MB downloads; signed-interaction replay; CORS, CSRF and security headers; stored and
reflected XSS and console errors in Chromium (Playwright, optional: `REQUIRE_BROWSER=1` makes it mandatory); the ZIP page's
file names; subrequests per route (Workers Free: 50); rate limits with the production numbers from `wrangler.toml`
while spoofing `X-Forwarded-For`, `True-Client-IP` and friends; secrets never appearing in any answer.

`SECURITY_BACKEND=/path/to/other/backend` (run from inside that folder) runs the same attacks against another
checkout, e.g. to see which checks fail on an older version.

Not covered here (can't be measured offline): real CPU time per request (use `npx wrangler check startup` for the
startup profile), and zone-level WAF / Bot Fight Mode (not available on `*.workers.dev`).
The Cache API (`caches.default`) works locally but does nothing on `*.workers.dev`, so the in-memory layer in
`cached()` is what saves Discord / 7TV calls in production; this bench can't show the difference.

## Live check (read-only, at most 20 requests)

```
node tests/security/live-check.mjs https://emotes-downloader.isdook.workers.dev --browser
```

Checks headers, CORS, 401/403 on protected routes, the OAuth state cookie flags and (with `--browser`) that the
dashboard renders in Chromium with no console errors. It stops itself at 20 requests, never touches `/cdn-cgi/`,
and sends a normal browser User-Agent. `GET /login` stores one login-state row in D1 (that's the only write).
`node tests/security/serve.mjs` starts the offline Worker on http://127.0.0.1:8797 so you can try the script
without touching anything real.
