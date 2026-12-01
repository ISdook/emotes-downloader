// Cutting wide (or tall) emotes into square pieces, like the desktop app does:
//   KEKW (4:1)  ->  :KEKW1: :KEKW2: :KEKW3: :KEKW4:
// The Worker can't decode GIFs itself (10 ms CPU on the free plan), so the cropping is done by the
// Cloudflare Images binding (env.IMAGES). Only the numbers are worked out here.

export const MAX_PIECES = 8;                 // Discord shows up to ~8 emojis side by side on one line
export const PIECE_SIZES = [128, 96, 64];    // tried in this order until every piece fits in 256 KB
// Animated pieces are made as animated WebP with a set quality. Cloudflare's GIFs are big (ome5, 103 frames:
// 354 KB per 128 px piece, still over 256 KB at 64 px), and WebP without a quality is near-lossless (698 KB).
// At quality 80 the same piece is ~120 KB. Discord takes animated WebP emojis and keeps them animated.
export const ANIM_FORMAT = "image/webp";
// Tried in order until every piece fits: full size first, then lower quality, then smaller.
export const ANIM_STEPS = [{ size: 128, quality: 80 }, { size: 128, quality: 60 }, { size: 96, quality: 60 }, { size: 64, quality: 60 }];
const STILL_STEPS = PIECE_SIZES.map((size) => ({ size }));

// How the emote fills its square(s), with the desktop app's names:
//   fill    = fill the pieces, but only stretch a little (≤ ~15%); a shape further off gets see-through bars
//             (the app stretches up to 33%, which looked squashed on 1.5:1 emotes cut in 2, so the web is stricter)
//   stretch = always stretch to fill (Cloudflare "squeeze")
//   bars    = never cut anything off, see-through bars (Cloudflare "pad")
//   crop    = fill by trimming the edges (Cloudflare "cover")
export const FITS = ["fill", "stretch", "bars", "crop"];
export const FIT_LABELS = { fill: "Fill", stretch: "Stretch", bars: "Bars", crop: "Crop" };

export function cleanFit(fit) {
  const f = String(fit || "").toLowerCase();
  return FITS.includes(f) ? f : "fill";
}

// The Cloudflare Images `fit` for a cols x rows area and an emote of w x h.
export function cfFit(fit, w, h, cols = 1, rows = 1) {
  fit = cleanFit(fit);
  if (fit === "stretch") return "squeeze";
  if (fit === "bars") return "pad";
  if (fit === "crop") return "cover";
  const d = (cols / rows) / (Math.max(1, Number(w) || 1) / Math.max(1, Number(h) || 1));
  return d >= 0.87 && d <= 1.15 ? "squeeze" : "pad";
}

function fitTransform(fit, width, height) {
  return fit === "pad" ? { width, height, fit: "pad", background: "rgba(0,0,0,0)" } : { width, height, fit };
}

// Same rule as auto_grid() in the desktop app: each piece is one full-height square.
// 384x112 (3.4:1) -> 4 pieces, 256x128 (2:1) -> 2, 160x128 -> 1 (not cut).
export function pieceGrid(w, h) {
  w = Math.max(1, Number(w) || 1);
  h = Math.max(1, Number(h) || 1);
  const r = w >= h ? w / h : h / w;
  const n = r < 1.5 ? 1 : Math.min(MAX_PIECES, Math.ceil(r - 0.25));
  return w >= h ? { cols: n, rows: 1, count: n } : { cols: 1, rows: n, count: n };
}

// KEKW -> KEKW1, KEKW2 … (the name is shortened so the number still fits in 32 characters)
export function pieceNames(name, count) {
  if (count <= 1) return [name];
  const digits = String(count).length;
  let base = String(name).slice(0, 32 - digits);
  if (base.length < 1) base = "emote";
  return Array.from({ length: count }, (_, i) => `${base}${i + 1}`);
}

// Where piece i sits in the resized image (left to right, then top to bottom).
export function pieceBox(i, cols, size) {
  return { mode: "area", left: (i % cols) * size, top: Math.floor(i / cols) * size, width: size, height: size };
}

// Cuts `bytes` (a GIF/PNG/WebP) into pieces with the Images binding.
// Returns [{ bytes, size }] in order. Throws if Images isn't available or a piece can't fit `limit`.
// Workers Free allows 50 subrequests per request. A cut also needs 7TV, Discord uploads (one per piece, maybe
// retried) and the log, so the image jobs of one cut are capped at MAX_IMAGE_JOBS.
export const MAX_IMAGE_JOBS = 20;

export async function cutWithImages(images, bytes, { cols, rows, animated, limit, maxJobs = MAX_IMAGE_JOBS, fit = "pad" }) {
  if (!images) throw new Error("Images binding missing");
  const count = cols * rows;
  const format = animated ? ANIM_FORMAT : "image/png";
  const one = async (i, size, quality) => {
    const res = await images
      .input(new Response(bytes).body)
      .transform(fitTransform(fit, cols * size, rows * size))
      .transform({ trim: pieceBox(i, cols, size) })
      .output({ format, anim: !!animated, ...(quality ? { quality } : {}) });
    const out = new Uint8Array(await res.response().arrayBuffer());
    return { bytes: out, size, mime: format };
  };
  // Every piece of one emote must be the same size, or the cut emote looks broken (before, only the piece
  // that was over 256 KB was made smaller, so you got e.g. a 128 px left half next to a 96 px right half).
  // So every step makes all pieces again (see ANIM_STEPS; still emotes: 128, 96, 64 px). When the biggest piece
  // is far over the limit, the next step can't fit either, so it's skipped (fewer image jobs).
  const steps = animated ? ANIM_STEPS : STILL_STEPS;
  let jobs = 0;
  for (let s = 0; s < steps.length; s++) {
    if (jobs + count > maxJobs) break;
    const { size, quality } = steps[s];
    const pieces = await Promise.all(Array.from({ length: count }, (_, i) => one(i, size, quality)));
    jobs += count;
    const biggest = Math.max(...pieces.map((p) => p.bytes.length));
    if (biggest <= limit) return pieces;
    if (biggest > limit * 1.8 && s < steps.length - 2) s++;     // way too big: skip one step
  }
  throw new Error("a piece is still over 256 KB after making it smaller");
}

// One emote that is too big for 256 KB: make it smaller instead of failing. Returns { bytes, mime }.
export async function shrinkWithImages(images, bytes, { animated, limit }) {
  if (!images) throw new Error("Images binding missing");
  const format = animated ? ANIM_FORMAT : "image/png";
  for (const { size, quality } of animated ? ANIM_STEPS : STILL_STEPS) {
    const res = await images
      .input(new Response(bytes).body)
      .transform({ width: size, height: size, fit: "scale-down" })
      .output({ format, anim: !!animated, ...(quality ? { quality } : {}) });
    const out = new Uint8Array(await res.response().arrayBuffer());
    if (out.length <= limit) return { bytes: out, mime: format };
  }
  throw new Error("Still too big");
}

// One square picture with a fit (a single emoji with Stretch / Bars / Crop, or a sticker). Tried at each size
// in `steps` until it fits `limit`. Returns { bytes, mime, size }.
//   format: the output type. Emojis: animated WebP / PNG. Stickers: GIF / PNG (Discord stickers can't be WebP).
export const STICKER_STEPS = [{ size: 320 }, { size: 240 }, { size: 160 }];

export async function squareWithImages(images, bytes, { fit = "pad", animated, limit, steps, format }) {
  if (!images) throw new Error("Images binding missing");
  format = format || (animated ? ANIM_FORMAT : "image/png");
  steps = steps || (animated ? ANIM_STEPS : STILL_STEPS);
  let last = 0;
  for (let s = 0; s < steps.length; s++) {
    const { size, quality } = steps[s];
    const res = await images
      .input(new Response(bytes).body)
      .transform(fitTransform(fit, size, size))
      .output({ format, anim: !!animated, ...(quality && format === ANIM_FORMAT ? { quality } : {}) });
    const out = new Uint8Array(await res.response().arrayBuffer());
    last = out.length;
    if (out.length <= limit) return { bytes: out, mime: format, size };
    if (out.length > limit * 1.8 && s < steps.length - 2) s++;     // way too big: the next size can't fit either
  }
  throw new Error(`still ${Math.round(last / 1024)} KB at the smallest size`);
}
