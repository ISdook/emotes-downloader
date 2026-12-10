// Starts the same offline runtime as run.mjs on http://127.0.0.1:8797 and leaves it running (Ctrl+C to stop),
// for poking at by hand or for trying live-check.mjs without touching anything real.
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newWorld, makeOutbound, BOT } from "./world.mjs";
import { readdirSync, readFileSync } from "node:fs";
const BACK = fileURLToPath(new URL("../../backend/", import.meta.url));
const { Miniflare } = await import(pathToFileURL(createRequire(BACK + "package.json").resolve("miniflare")).href);
const world = newWorld();
const mf = new Miniflare({
  modules: true, scriptPath: BACK + "src/index.js", cf: false, port: 8797, host: "127.0.0.1",
  modulesRules: [{ type: "Text", include: ["**/*.html", "**/*.css", "**/*.client.js", "**/vendor/*.js"] }, { type: "Data", include: ["**/*.png"] }, { type: "ESModule", include: ["**/*.js"] }],
  compatibilityDate: "2024-11-01", compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "serve" },
  bindings: { DISCORD_CLIENT_ID: BOT, DISCORD_PUBLIC_KEY: "00".repeat(32), PUBLIC_URL: "http://127.0.0.1:8797", DISCORD_BOT_TOKEN: "bot-token-test", DISCORD_CLIENT_SECRET: "client-secret-test-1234567890abcdef" },
  outboundService: makeOutbound(world),
});
await mf.ready;
const db = await mf.getD1Database("DB");
const sql = readdirSync(BACK + "migrations").sort().map((f) => readFileSync(BACK + "migrations/" + f, "utf8")).join("\n");
for (const st of sql.split("\n").map((l) => l.replace(/--.*$/, "")).join("\n").split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
console.log("Offline Worker on http://127.0.0.1:8797 (fake Discord / 7TV). Ctrl+C to stop.");
setInterval(() => {}, 1 << 30);
