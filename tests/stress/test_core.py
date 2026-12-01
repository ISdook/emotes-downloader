"""Stress / pressure tests for the app's core (no window): network chaos, bulk work, files, leaks.

    python3.12 tests/stress/test_core.py            (needs root for the disk-full and read-only checks)

Every check prints PASS or FAIL with what went wrong; the exit code is the number of failures.
The tests only talk to a local chaos server (tests/stress/chaos.py) and write into temp folders.
"""
import gc
import io
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent))
sys.path.insert(0, str(HERE))
os.environ.setdefault("LOCALAPPDATA", tempfile.mkdtemp())

import chaos  # noqa: E402
import emotes_downloader as ed  # noqa: E402

FAILS = []
RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}
FRIENDLY = (RuntimeError, ed.NotFound)


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"\n      → {detail}" if not ok and detail else ""), flush=True)
    if not ok:
        FAILS.append(name)


def run(fn):
    """Runs fn(); returns (result, exception, seconds)."""
    t = time.monotonic()
    try:
        return fn(), None, time.monotonic() - t
    except BaseException as e:  # noqa
        return None, e, time.monotonic() - t


def ref(base, mode, eid, kind="anim"):
    anim = kind.startswith("anim")
    wide = kind.endswith("wide")
    w, h = (384, 112) if wide else (128, 128)
    files = [{"name": f"4x.{e}", "width": w, "height": h} for e in (["webp", "gif"] if anim else ["png", "webp"])]
    return ed.EmoteRef(eid, f"emo_{eid}", anim, {"url": f"{base}/{mode}/{eid}{'-wide' if wide else ''}", "files": files})


def rss_mb():
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1]) / 1024
    except OSError:
        pass
    try:
        import psutil
        return psutil.Process().memory_info().rss / 2 ** 20
    except ImportError:
        return 0.0


def fds():
    try:
        return len(os.listdir("/proc/self/fd"))
    except OSError:
        try:
            import psutil
            p = psutil.Process()
            return p.num_handles() if hasattr(p, "num_handles") else p.num_fds()
        except ImportError:
            return 0


def files_in(d):
    return sorted(p for p in Path(d).rglob("*") if p.is_file())


def valid_image(p):
    from PIL import Image
    try:
        with Image.open(p) as im:
            im.load()
            for i in range(getattr(im, "n_frames", 1)):
                im.seek(i)
                im.load()
        return True
    except Exception:
        return False


# ------------------------------------------------------------------ 1. network chaos (single requests)

def network(base):
    # A rate limit (429 + Retry-After) or a busy server (503) once: should be waited out and retried.
    for mode, what in (("r429-1", "429 once"), ("r503-2", "503 twice")):
        r = ref(base, mode, f"net{mode}", "anim")
        res, err, sec = run(lambda r=r: ed.download_emote(r))
        check(f"network: {what} is retried and the animated WebP still arrives",
              err is None and res and res[1] == "webp",
              f"got {res[1] if res else None!r}, error {type(err).__name__}: {err}" if err or not res else f"got {res[1]}")

    # Connection dropped in the middle of the file, or a short (truncated) file: retried, then fine.
    for mode in ("reset-1", "trunc-1"):
        r = ref(base, mode, f"net{mode}", "still")
        res, err, sec = run(lambda r=r: ed.download_emote(r))
        check(f"network: {mode.split('-')[0]} mid-download once is retried",
              err is None and res and res[1] == "png" and len(res[0]) == len(chaos.body("png")),
              f"{type(err).__name__}: {err}" if err else f"{res[1]}, {len(res[0])} bytes")

    # Always broken: must end as the app's own friendly error (RuntimeError), never a raw socket error.
    for mode in ("reset-99", "trunc-99"):
        res, err, sec = run(lambda mode=mode: ed.http_get(f"{base}/{mode}/x/4x.png", timeout=2))
        check(f"network: {mode.split('-')[0]} every time → friendly error, not a crash",
              isinstance(err, FRIENDLY) and "<" not in str(err),
              f"{type(err).__name__}: {err}")

    # A server that stops sending in the middle: must give up (timeout) with a friendly error.
    res, err, sec = run(lambda: ed.http_get(f"{base}/stall-99/x/4x.png", timeout=2))
    check("network: stalled download → friendly timeout error (not a raw TimeoutError)",
          isinstance(err, FRIENDLY), f"{type(err).__name__}: {err} after {sec:.1f}s")
    check("network: stalled download gives up in reasonable time", sec < 20, f"{sec:.1f}s")

    # A dead link: no pointless retries, quick NotFound.
    ed_hits_before = chaos.stats().get("/dead/x/4x.png", 0)
    res, err, sec = run(lambda: ed.http_get(f"{base}/dead/x/4x.png", timeout=5))
    hits = chaos.stats().get("/dead/x/4x.png", 0) - ed_hits_before
    check("network: dead link (404) → NotFound right away, asked once", isinstance(err, ed.NotFound) and hits == 1 and sec < 2,
          f"{type(err).__name__}, {hits} requests, {sec:.1f}s")

    # A file that isn't an image (garbage / empty): a clear message, not Pillow's internals.
    for mode in ("garbage", "empty"):
        data = ed.http_get(f"{base}/{mode}/x/4x.png")
        res, err, sec = run(lambda data=data: ed.load_frames(data))
        msg = str(err or "")
        check(f"network: {mode} file → clear error message",
              err is not None and "BytesIO" not in msg and "0x" not in msg and msg.strip() != "",
              f"{type(err).__name__}: {msg!r}")


# ------------------------------------------------------------------ 1b. encoding: animations that pause

def encoding():
    """Animations where nothing moves for a frame or more (very common: blinking, pauses, wide emotes whose
    pieces are still on one side). Every saved GIF must decode completely, in both encoder paths."""
    from PIL import Image, ImageDraw

    def anim(transparent_bg, pause_at, n=24, size=(128, 128)):
        out = []
        for i in range(n):
            im = Image.new("RGBA", size, (0, 0, 0, 0) if transparent_bg else (30, 30, 40, 255))
            if not (pause_at[0] <= i < pause_at[1]):
                ImageDraw.Draw(im).ellipse((10 + i * 3, 30, 60 + i * 3, 80), fill=(250, 200, 40, 255))
            else:
                ImageDraw.Draw(im).ellipse((10 + pause_at[0] * 3, 30, 60 + pause_at[0] * 3, 80), fill=(250, 200, 40, 255))
            out.append((im, 50))
        return out

    def blank_frame(transparent_bg, n=20):
        out = anim(transparent_bg, (99, 99), n)
        out[7] = (Image.new("RGBA", (128, 128), (0, 0, 0, 0)), 50)       # a fully see-through frame (a "blink")
        return out
    cases = {
        "opaque animation with a pause (delta path)": anim(False, (8, 14)),
        "see-through animation with a pause": anim(True, (8, 14)),
        "see-through animation with an empty frame": blank_frame(True),
        "opaque animation with identical frames at the end": anim(False, (18, 24)),
    }
    for name, frames in cases.items():
        for colors, step, scale, thresh in ed.GIF_TIERS[:3]:
            data = ed.encode_gif(frames, colors, step, scale, thresh)
            from PIL import Image as I
            try:
                im = I.open(io.BytesIO(data))
                total = 0
                for i in range(im.n_frames):
                    im.seek(i)
                    im.load()
                    total += im.info.get("duration", 0)
                err = None
            except Exception as e:  # noqa
                err = f"{type(e).__name__} at frame {i}: {str(e)[:80]}"
            want = sum(d for _, d in frames)
            ok = err is None and b"GIF89a" not in data[6:] and abs(total - want) <= 10 * len(frames)
            check(f"encoding: {name} (tier {colors}/{step}) → valid GIF, same length",
                  ok, err or f"plays {total} ms, should be {want} ms" + (", has a 2nd GIF header" if b"GIF89a" in data[6:] else ""))
            if not ok:
                break


# ------------------------------------------------------------------ 2. bulk + concurrency

def bulk(base, out):
    """100 emotes at once (8 threads like Save all), a mix of still / big animated / wide, 1 in 5 with a
    temporary network problem. Every one should be saved; nothing may hang."""
    modes = ["ok", "ok", "ok", "ok", "r429-1", "r503-1", "reset-1", "trunc-1"]
    kinds = ["still", "anim", "animwide", "anim", "still"]
    refs = [ref(base, modes[i % len(modes)], f"bulk{i:03d}", kinds[i % len(kinds)]) for i in range(100)]

    def one(r):
        raw, ext = ed.download_emote(r)
        frames = ed.load_frames(raw)
        return ed.make_emote(frames, r.name, out, "auto", 1, 1, 128, "auto", None, "emoji")
    t = time.monotonic()
    results, errors = [], []
    with ThreadPoolExecutor(8) as pool:
        futs = [pool.submit(one, r) for r in refs]
        for r, f in zip(refs, futs):
            try:
                results.append(f.result(timeout=180))
            except Exception as e:  # noqa
                errors.append(f"{r.name} ({r.host['url'].split('/')[-2]}): {type(e).__name__}: {e}")
    sec = time.monotonic() - t
    check("bulk: 100 emotes in parallel with network hiccups → all saved", not errors,
          f"{len(errors)} failed, e.g. " + " | ".join(errors[:3]))
    bad = [p for p in files_in(out) if not valid_image(p)]
    check("bulk: every saved file is a complete image", not bad, f"{len(bad)} broken: {bad[:3]}")
    check("bulk: finished in reasonable time", sec < 150, f"{sec:.0f}s")


def overlapping(base, out):
    """Two batches saving the same emotes into the same folder at the same time (e.g. Save all while the
    tray's "Save" runs): both must succeed and the files must be complete."""
    refs = [ref(base, "ok", f"dup{i:02d}", "anim") for i in range(12)]
    frames = {r.id: ed.load_frames(ed.download_emote(r)[0]) for r in refs}
    errors = []

    def batch():
        for r in refs:
            try:
                ed.make_emote(frames[r.id], r.name, out, "auto", 1, 1, 128, "auto", None, "emoji")
            except Exception as e:  # noqa
                errors.append(f"{type(e).__name__}: {e}")
    ts = [threading.Thread(target=batch) for _ in range(4)]
    [t.start() for t in ts]
    [t.join(120) for t in ts]
    check("overlap: 4 batches writing the same files at once → no errors", not errors, " | ".join(errors[:3]))
    bad = [p for p in files_in(out) if not valid_image(p)]
    check("overlap: files written by 4 batches at once are complete", not bad, str(bad[:3]))
    tmp = [p for p in files_in(out) if not p.suffix.lower() in (".gif", ".png", ".webp")]
    check("overlap: no leftover temp files", not tmp, str(tmp[:5]))


# ------------------------------------------------------------------ 3. names

def names():
    bad = {n: ed.sanitize_name(n) for n in ("CON", "con", "Nul", "aux", "PRN", "COM1", "lpt9", "COM¹")}
    bad = {k: v for k, v in bad.items() if v.upper() in RESERVED}
    check("names: Windows reserved names (CON, NUL, COM1…) are never used as file names", not bad, str(bad))
    pieces = [ed.sanitize_name("CON", 1) + "1", ed.sanitize_name("aux", 1)]
    check("names: reserved names stay valid Discord names", all(re.fullmatch(r"[A-Za-z0-9_]{2,32}", p) for p in pieces), str(pieces))
    weird = ["", " ", "_", "a", "..", "../../evil", "x" * 1000, "سيرفر " * 80, "😀" * 50, "‏‎​",
             "é" * 40, "名前" * 30, "a/b\\c:d*e?f\"g<h>i|j", "\x00\x1f", "ÄÖÜß" * 20]
    out = {repr(n)[:30]: ed.sanitize_name(n, 2) for n in weird}
    bad = {k: v for k, v in out.items() if not re.fullmatch(r"[A-Za-z0-9_]{2,30}", v)}
    check("names: Unicode / overlong / path-like names → valid 2–30 character names", not bad, str(bad))
    long_ar = ed.sanitize_name("ا" * 300), ed.sanitize_name("ا" * 301)
    check("names: two long Arabic names that differ only at the end don't collide", long_ar[0] != long_ar[1], str(long_ar))
    for t in ("CON", "a" * 400, "nul.", " . ", "x" * 50 + "\\..\\" + "y"):
        f = ed.folder_name(t)
        ok = f.upper().split(".")[0] not in RESERVED and 0 < len(f) <= 120 and not f.endswith((".", " ")) and "\\" not in f and "/" not in f
        check(f"names: set folder name for {t[:12]!r}… is safe on Windows", ok, f"{f!r} ({len(f)} chars)")


# ------------------------------------------------------------------ 4. files: disk full, read-only, locked, deleted

def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True)


def filesystem(base, frames_anim, frames_wide):
    root = hasattr(os, "geteuid") and os.geteuid() == 0
    if root:
        mnt = tempfile.mkdtemp()
        if sh(f"mount -t tmpfs -o size=96k tmpfs {mnt}").returncode == 0:
            # Disk full while saving a cut emote: a clear error, and no half-written files left behind.
            res, err, sec = run(lambda: ed.make_emote(frames_wide, "fullDisk", mnt, "auto", 1, 1, 128, "auto", None, "emoji"))
            left = files_in(mnt)
            broken = [p for p in left if not valid_image(p)]
            check("files: disk full → the save fails with an error (not silently)", err is not None, "no error raised")
            check("files: disk full → no half-written (broken) files left", not broken,
                  f"{len(broken)} broken of {len(left)}: {[p.name for p in broken]}")
            msg = str(err or "")
            check("files: disk full → message says the disk is full", "full" in msg.lower() or "space" in msg.lower(), repr(msg))
            sh(f"umount {mnt}")
        ro = tempfile.mkdtemp()
        if sh(f"mount -t tmpfs -o size=4m,ro tmpfs {ro}").returncode == 0:
            res, err, sec = run(lambda: ed.make_emote(frames_anim, "readOnly", ro, "auto", 1, 1, 128, "auto", None, "emoji"))
            msg = str(err or "")
            check("files: read-only folder → error that says the folder can't be written",
                  err is not None and ("read-only" in msg.lower() or "can't" in msg.lower() or "permission" in msg.lower())
                  and "Errno" not in msg, f"{type(err).__name__}: {msg!r}")
            sh(f"umount {ro}")
    else:
        print("SKIP  files: disk full / read-only need Linux + root (mount)")

    # Locked file (Windows: Discord / a browser / antivirus has it open). Windows reports a sharing
    # violation as PermissionError on open / replace. Simulated here for the first two tries.
    out = Path(tempfile.mkdtemp())
    target = out / "lockedEmote.gif"
    tries = {"n": 0}
    import builtins
    real_open, real_replace = builtins.open, os.replace

    def locked_open(file, mode="r", *a, **k):
        if "w" in mode or "a" in mode or "x" in mode:
            if Path(str(file)).name.startswith("lockedEmote") and tries["n"] < 2:
                tries["n"] += 1
                raise PermissionError(13, "The process cannot access the file because it is being used by another process", str(file))
        return real_open(file, mode, *a, **k)

    def locked_replace(src, dst, *a, **k):
        if Path(str(dst)).name.startswith("lockedEmote") and tries["n"] < 2:
            tries["n"] += 1
            raise PermissionError(13, "The process cannot access the file because it is being used by another process", str(dst))
        return real_replace(src, dst, *a, **k)
    builtins.open = io.open = locked_open
    os.replace = locked_replace
    try:
        res, err, sec = run(lambda: ed.make_emote(frames_anim, "lockedEmote", out, "auto", 1, 1, 128, "auto", None, "emoji"))
    finally:
        builtins.open = io.open = real_open
        os.replace = real_replace
    check("files: a file locked for a moment by another program → saved after a short retry",
          err is None and target.exists() and valid_image(target), f"{type(err).__name__}: {err}")
    leftovers = [p.name for p in files_in(out) if p != target]
    check("files: no temp files left after the locked-file retry", not leftovers, str(leftovers))

    if sys.platform.startswith("win"):
        # The real thing on Windows: another program holds the file with no sharing for 1.5 s.
        import ctypes
        out = Path(tempfile.mkdtemp())
        target = out / "realLock.gif"
        target.write_bytes(b"old")
        h = ctypes.windll.kernel32.CreateFileW(str(target), 0x80000000, 0, None, 3, 0x80, None)   # GENERIC_READ, no sharing
        threading.Timer(1.5, lambda: ctypes.windll.kernel32.CloseHandle(h)).start()
        res, err, sec = run(lambda: ed.make_emote(frames_anim, "realLock", out, "auto", 1, 1, 128, "auto", None, "emoji"))
        check("files (Windows): a file locked by another program for 1.5 s → saved after waiting",
              err is None and valid_image(target), f"{type(err).__name__}: {err} after {sec:.1f}s")
        h = ctypes.windll.kernel32.CreateFileW(str(target), 0x80000000, 0, None, 3, 0x80, None)
        res, err, sec = run(lambda: ed.make_emote(frames_anim, "realLock", out, "auto", 1, 1, 128, "auto", None, "emoji"))
        ctypes.windll.kernel32.CloseHandle(h)
        check("files (Windows): a file that stays locked → clear 'open in another program' message",
              err is not None and "another program" in str(err), f"{type(err).__name__}: {err}")
        for nm in ("CON", "nul", "COM1"):
            out = Path(tempfile.mkdtemp())
            res, err, sec = run(lambda nm=nm: ed.make_emote(frames_anim, nm, out, "auto", 1, 1, 128, "auto", None, "emoji"))
            got = files_in(out)
            check(f"files (Windows): an emote named {nm} is really saved as a file", err is None and got and valid_image(got[0]),
                  f"{type(err).__name__ if err else ''} {err or ''} {got}")

    # Save folder deleted between two saves (user cleaned up): made again.
    out = Path(tempfile.mkdtemp()) / "Emotes"
    ed.make_emote(frames_anim, "first", out, "auto", 1, 1, 128, "auto", None, "emoji")
    import shutil
    shutil.rmtree(out)
    res, err, sec = run(lambda: ed.make_emote(frames_anim, "second", out, "auto", 1, 1, 128, "auto", None, "emoji"))
    check("files: save folder deleted meanwhile → made again", err is None and (out / "second.gif").exists(), str(err))

    # A long Windows path: very long set name inside a deep folder still gives a path under 240 characters.
    deep = Path(tempfile.mkdtemp()) / ("d" * 60) / ("e" * 60)
    folder = deep / ed.folder_name("Z" * 300)
    p = folder / (ed.sanitize_name("x" * 300, 1) + "1.gif")
    rel = len(str(p)) - len(str(deep))
    check("files: set folder + emote file name add at most ~150 characters to the path (Windows 260 limit)",
          rel <= 150, f"adds {rel} characters")


# ------------------------------------------------------------------ 5. converter: mixed + broken inputs

def converter(base):
    d = Path(tempfile.mkdtemp())
    from PIL import Image
    (d / "anim.webp").write_bytes(chaos.body("webp"))
    (d / "anim.gif").write_bytes(chaos.body("gif"))
    (d / "still.png").write_bytes(chaos.body("png"))
    (d / "still.avif").write_bytes(chaos.body("avif"))
    (d / "huge.png").write_bytes(b"")
    Image.new("RGB", (6000, 6000), "red").save(d / "huge.png")          # very big picture
    (d / "zero.png").write_bytes(b"")
    (d / "broken.gif").write_bytes(chaos.body("gif")[:300])              # cut-off GIF
    (d / "notimage.webp").write_bytes(os.urandom(2000))
    (d / "عربي ملف.png").write_bytes(chaos.body("png"))
    results = {}
    for p in sorted(d.iterdir()):
        def go(p=p):
            fr = ed.load_any(p)
            return ed.convert_media(fr, 128, 128)
        res, err, sec = run(go)
        results[p.name] = (res, err, sec)
    good = ["anim.webp", "anim.gif", "still.png", "still.avif", "huge.png", "عربي ملف.png"]
    bad = [n for n in good if results[n][1] is not None]
    check("converter: still / animated / AVIF / huge / Arabic-named files convert", not bad,
          "; ".join(f"{n}: {type(results[n][1]).__name__}: {results[n][1]}" for n in bad))
    for n in ("zero.png", "notimage.webp", "broken.gif"):
        res, err, sec = results[n]
        msg = str(err or "")
        ok = (err is None and res) or (err is not None and "BytesIO" not in msg and "0x" not in msg and "PIL" not in msg)
        check(f"converter: {n} → converts or fails with a clear message", ok, f"{type(err).__name__}: {msg!r}")
    slow = {n: round(v[2], 1) for n, v in results.items() if v[2] > 20}
    check("converter: no single file takes over 20 s", not slow, str(slow))


# ------------------------------------------------------------------ 6. leaks: memory, open files, threads

def leaks(base):
    refs = [ref(base, "ok", f"leak{i:02d}", ["anim", "still", "animwide"][i % 3]) for i in range(30)]
    raws = [ed.download_emote(r) for r in refs]
    rss, fdn, thr = [], [], []
    for rnd in range(4):
        out = tempfile.mkdtemp()
        with ThreadPoolExecutor(8) as pool:
            list(pool.map(lambda x: ed.make_emote(ed.load_frames(x[1][0]), x[0].name, out, "auto", 1, 1, 128, "auto",
                                                  x[1], "emoji"), zip(refs, raws)))
        import shutil
        shutil.rmtree(out, ignore_errors=True)
        gc.collect()
        rss.append(rss_mb())
        fdn.append(fds())
        thr.append(threading.active_count())
    grow = rss[-1] - rss[1]
    check("leaks: memory doesn't keep growing over repeated heavy batches", grow < 80, f"RSS MB per round: {[round(x) for x in rss]}")
    check("leaks: open files don't keep growing", fdn[-1] - fdn[0] <= 2, f"fds per round: {fdn}")
    check("leaks: threads don't keep growing", thr[-1] - thr[0] <= 1, f"threads per round: {thr}")


def main():
    srv, base = chaos.start()
    print(f"chaos server {base}")
    sections = [("encoding", encoding), ("network", lambda: network(base)), ("bulk", lambda: bulk(base, tempfile.mkdtemp())),
                ("overlap", lambda: overlapping(base, tempfile.mkdtemp())), ("names", names)]
    fa = ed.load_frames(chaos.body("webp"))
    fw = ed.load_frames(chaos.body("webp", wide=True))
    sections += [("files", lambda: filesystem(base, fa, fw)), ("converter", lambda: converter(base)),
                 ("leaks", lambda: leaks(base))]
    only = set(sys.argv[1:])
    for name, fn in sections:
        if only and name not in only:
            continue
        print(f"\n== {name}")
        try:
            fn()
        except Exception:  # noqa
            FAILS.append(f"{name} crashed")
            print(f"FAIL  {name}: the test section itself crashed\n" + traceback.format_exc())
    print(f"\n{len(FAILS)} FAILED" if FAILS else "\nALL PASSED")
    for f in FAILS:
        print("  -", f)
    ed.close_error_log()
    os._exit(min(len(FAILS), 100))


if __name__ == "__main__":
    main()
