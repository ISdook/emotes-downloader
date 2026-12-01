"""GUI pressure test: the real app under xvfb, with a chaotic 7TV and a chaotic Emotes Downloader server.

    xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/stress/test_gui.py      (Linux)
    py -3.12 tests/stress/test_gui.py                                              (Windows: opens the real window)

What it does (all at once, as fast as the event loop allows):
  * 100 7TV emotes in the Files list (still, big animated, wide), 1 in 4 with network trouble, a few dead
  * clicks through the list as fast as possible, spams Select all, spams Save all (double submits)
  * clears / removes files while a batch save is running
  * switches tabs, opens and closes Settings and the Log, hides / shows / resizes the window, over and over
  * Send to Discord with 40 emotes against a server that answers 429, 500, garbage and drops connections,
    then a long rate limit that is stopped with Stop
  * Converter with 40 mixed and broken files, Convert spammed
Watches: errors in the app's error log, UI freezes (event loop stalls), photo / thread / memory growth,
and that every queue finishes. Prints PASS / FAIL; the exit code is the number of failures.
"""
import gc
import json
import os
import random
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent))
sys.path.insert(0, str(HERE))
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp()

import chaos  # noqa: E402
import emotes_downloader as ed  # noqa: E402
import customtkinter as ctk  # noqa: E402

FAILS, ERRORS = [], []
OUT = Path(tempfile.mkdtemp()) / "Emotes"
CFG = Path(tempfile.mkdtemp()) / "cfg.json"
ed.CONFIG_PATH = CFG
CFG.write_text(json.dumps({"save_preset": "custom", "out_dir": str(OUT), "discord_after_save": False,
                           "check_updates": False, "watch_clipboard": False,
                           "discord_public": {"session": ed.protect("test-session"), "user": {"name": "tester", "id": "1"}}}))
ed.check_for_update = lambda *a, **k: None

real_log = ed.log_error


def spy_log(msg, exc=None):
    tb = ""
    if isinstance(exc, tuple):
        tb = "".join(traceback.format_exception(*exc))
    elif isinstance(exc, BaseException):
        tb = "".join(traceback.format_exception(exc))
    ERRORS.append((msg, tb))
    return real_log(msg, exc)


ed.log_error = spy_log


def check(name, ok, detail=""):
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"\n      → {detail}" if not ok and detail else ""), flush=True)
    if not ok:
        FAILS.append(name)


# ------------------------------------------------------------------ chaotic Emotes Downloader server

class Backend(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    script = {}            # emote name -> list of behaviours for its tries ("429", "429long", "500", "garbage", "drop", "ok")
    added = []

    def log_message(self, *a):
        pass

    def _json(self, code, obj, raw=None):
        data = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/guilds?"):
            return self._json(200, {"ready": [{"id": "111", "name": "Stress Server", "icon": None}], "invite": []})
        if self.path.startswith("/api/guilds/111"):
            return self._json(200, {"static": 0, "animated": 0, "stickers": [], "limit": 250, "sticker_limit": 60,
                                    "tier": 3, "emojis": []})
        self._json(404, {"error": "nope"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        name = body.get("name", "")
        plan = Backend.script.get(name, ["ok"])
        step = plan.pop(0) if len(plan) > 1 else plan[0]
        if step == "429":
            return self._json(429, {"error": "Discord asked to slow down.", "retry_after": 1})
        if step == "429long":
            return self._json(429, {"error": "Discord asked to slow down.", "retry_after": 30})
        if step == "500":
            return self._json(500, {"error": "Something went wrong on our side. Please try again."})
        if step == "garbage":
            return self._json(200, None, raw=b"<html>Bad gateway</html>")
        if step == "drop":
            self.send_response(200)
            self.send_header("Content-Length", "500")
            self.end_headers()
            self.wfile.write(b'{"ok": tr')
            self.close_connection = True
            return
        Backend.added.append(name)
        self._json(200, {"ok": True, "emoji": {"id": str(len(Backend.added)), "name": name}})


def start_backend():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{srv.server_address[1]}"


# ------------------------------------------------------------------ helpers

def walk(w):
    yield w
    for c in w.winfo_children():
        yield from walk(c)


def button(win, text_start, mapped=True):
    for w in walk(win):
        if isinstance(w, ctk.CTkButton) and str(w.cget("text")).strip().startswith(text_start) and (w.winfo_ismapped() or not mapped):
            return w
    return None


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


def make_refs(base, n=100):
    modes = ["ok", "ok", "ok", "r429-1", "ok", "reset-1", "ok", "trunc-1", "r503-1", "ok"]
    kinds = ["still", "anim", "animwide", "anim", "still"]
    refs = []
    for i in range(n):
        mode = "dead" if i in (13, 57) else ("garbage" if i == 77 else modes[i % len(modes)])
        kind = kinds[i % len(kinds)]
        anim = kind.startswith("anim")
        wide = kind.endswith("wide")
        w, h = (384, 112) if wide else (128, 128)
        files = [{"name": f"4x.{e}", "width": w, "height": h} for e in (["webp", "gif"] if anim else ["png", "webp"])]
        refs.append(ed.EmoteRef(f"g{i:03d}", f"stress_{i:03d}", anim,
                                {"url": f"{base}/{mode}/g{i:03d}{'-wide' if wide else ''}", "files": files}))
    return refs


# ------------------------------------------------------------------ the scenario

def scenario(root, app, base):
    """Runs on a worker thread; does UI work through ui() and waits for it."""
    def ui(fn, timeout=60):
        box, ev = {}, threading.Event()

        def run():
            try:
                box["r"] = fn()
            except Exception as e:  # noqa
                box["e"] = e
                box["tb"] = traceback.format_exc()
            ev.set()
        root.after(0, run)
        if not ev.wait(timeout):
            raise TimeoutError(f"UI didn't answer in {timeout}s (frozen?)")
        if "e" in box:
            raise RuntimeError(box["tb"])
        return box.get("r")

    def wait_until(cond, timeout, step=0.2):
        t = time.monotonic()
        while time.monotonic() - t < timeout:
            if ui(cond):
                return True
            time.sleep(step)
        return False

    refs = make_refs(base)
    ui(lambda: app.set_items("Stress set", [dict(name=r.name, ref=r, path=None, frames=None, raw=None) for r in refs]))
    check("load: 100 emotes in the list", ui(lambda: len(app.items)) == 100)

    # rapid clicking through the list (every click starts a download; only the last one may show)
    for i in range(0, 100, 3):
        ui(lambda i=i: app.select_item(i))
    last = 99
    ui(lambda: app.select_item(last))
    ok = wait_until(lambda: app.current is app.items[last], 60)
    check("rapid clicks: the last clicked emote is the one shown", ok,
          f"current = {ui(lambda: app.current and app.current['name'])}")

    # select all spam
    for k in range(301):
        ui(lambda k=k: (app.all_var.set(k % 2 == 0), app.on_check_all()))
    n_checked = ui(lambda: len(app.flist.checked))
    label = ui(lambda: app.save_all_btn.cget("text"))
    check("select all ×301: ticks and the button agree", n_checked == 100 and "100" in label, f"{n_checked} ticked, button {label!r}")

    # Save all spammed: only one batch may run
    starts = {"n": 0}
    real_work = app.work

    def counting_work(fn, done=None, label=None):
        r = real_work(fn, done, label)
        if r:
            starts["n"] += 1
        return r
    app.work = counting_work
    ui(lambda: [app.on_save(True) for _ in range(25)])
    check("double submit: Save all clicked 25× starts one batch", starts["n"] == 1, f"{starts['n']} batches started")
    # meanwhile: tabs, Settings, Log, window state, removing files
    t0 = time.monotonic()
    for k in range(60):
        ui(lambda k=k: app.switch_tab("Converter" if k % 2 == 0 else "Emotes"))
    for k in range(8):
        ui(lambda: app.open_settings(random.choice(["General", "Saving", "Discord", "About"])))
        ui(lambda: button(app.settings_win, "Done", mapped=False).invoke())
    for k in range(5):
        ui(lambda: app.show_log())
        ui(lambda: app.log_win.destroy() if getattr(app, "log_win", None) is not None and app.log_win.winfo_exists() else None)
    for k in range(40):
        ui(lambda k=k: root.withdraw() if k % 2 == 0 else root.deiconify())
    for k in range(40):
        ui(lambda k=k: root.geometry(f"{1080 + (k % 7) * 40}x{770 + (k % 5) * 30}"))
    ui(lambda: root.deiconify())
    ui(lambda: app.switch_tab("Emotes"))
    ui(lambda: app.em_remove())              # remove the ticked ones (all) while saving
    print(f"      (pressure while saving took {time.monotonic() - t0:.1f}s)")
    done = wait_until(lambda: not app.busy, 300, 0.5)
    check("batch save under pressure finishes (not stuck busy)", done)
    app.work = real_work
    saved = sorted(p for p in OUT.rglob("*") if p.is_file())
    import re as _re
    got = {m.group(1) for p in saved for m in [_re.search(r"stress_(\d{3})", str(p))] if m}
    missing = sorted(set(f"{i:03d}" for i in range(100)) - got - {"013", "057", "077"})   # 2 dead links + 1 not a picture
    check("batch save: emotes with temporary network trouble are saved too (97 of 100; 3 are broken on purpose)",
          not missing, f"{len(got)} saved; missing {missing[:10]}")

    # memory / photos after heavy use
    imgs0 = ui(lambda: len(root.tk.call("image", "names")))
    refs2 = make_refs(base, 60)
    ui(lambda: app.set_items("again", [dict(name=r.name, ref=r, path=None, frames=None, raw=None) for r in refs2]))
    for rnd in range(2):
        for i in range(0, 60, 2):
            ui(lambda i=i: app.select_item(i))
            wait_until(lambda i=i: app.current is app.items[i] or i in (12, 13), 20, 0.05)
    gc.collect()
    imgs1 = ui(lambda: len(root.tk.call("image", "names")))
    check("photos: clicking through 60 emotes twice doesn't pile up Tk photos", imgs1 - imgs0 < 400, f"{imgs0} → {imgs1}")

    # --- Send to Discord with a chaotic server
    files = sorted(p for p in OUT.rglob("*") if p.is_file())[:40]
    names = [f"s{i:02d}" for i in range(len(files))]
    plans = ["ok", ["429", "ok"], ["500"], ["garbage"], ["drop"], ["429", "429", "ok"]]
    for i, nm in enumerate(names):
        p = plans[i % len(plans)]
        Backend.script[nm] = list(p) if isinstance(p, list) else [p]
    payload = {"kind": "emoji", "items": [dict(name=nm, ext=p.suffix.lstrip("."), path=str(p), kb=p.stat().st_size // 1024,
                                              status=None, msg=None) for nm, p in zip(names, files)]}
    ui(lambda: app.open_send_panel(payload))
    ok = wait_until(lambda: any(isinstance(w, ctk.CTkLabel) and "Stress Server" in str(w.cget("text")) for w in walk(app.send_win)), 20)

    def pick_server():
        for w in walk(app.send_win):
            if isinstance(w, ctk.CTkLabel) and "Stress Server" in str(w.cget("text")):
                inner = getattr(w, "_label", w)          # CTkLabel takes clicks on its inner label
                inner.event_generate("<Button-1>", x=5, y=5)
                return True
        return False
    check("send: the server list loads", ok and ui(pick_server))
    ready = wait_until(lambda: button(app.send_win, "Send") is not None
                       and button(app.send_win, "Send").cget("state") == "normal", 20)
    check("send: the Send button becomes active after picking the server", ready)
    sb = ui(lambda: button(app.send_win, "Send"))
    ui(lambda: sb.invoke())
    wait_until(lambda: app._send_busy, 5, 0.05)
    t0 = time.monotonic()
    finished = wait_until(lambda: str(button(app.send_win, "Close") and button(app.send_win, "Close").cget("text")) == "Close"
                          and not app._send_busy, 240, 0.5)
    sec = time.monotonic() - t0
    check("send: 40 emotes against 429 / 500 / garbage / dropped answers → the batch finishes", finished, f"after {sec:.0f}s")
    results = ui(lambda: [ln for w in walk(app.send_win) if isinstance(w, ctk.CTkTextbox)
                          for ln in w.get("1.0", "end").splitlines() if ln.startswith(("✓", "✗"))])
    ok_n = sum(1 for r in results if r.startswith("✓"))
    bad = [r for r in results if r.startswith("✗")]
    expect_ok = sum(1 for i in range(len(names)) if plans[i % len(plans)] in ("ok",) or isinstance(plans[i % len(plans)], list) and plans[i % len(plans)][-1] == "ok")
    check("send: rate-limited (429) emotes are retried and added", ok_n >= expect_ok, f"{ok_n} added, expected ≥ {expect_ok}")
    ugly = [r for r in bad if any(x in r for x in ("Expecting value", "IncompleteRead", "Errno", "JSONDecodeError", "line 1 column"))]
    check("send: failures show a readable reason (no Python internals)", not ugly, "; ".join(ugly[:3]))
    check("send: every emote ends as added or failed", ok_n + len(bad) == len(names), f"{ok_n} ok + {len(bad)} failed of {len(names)}")

    # Stop during a long rate limit
    for nm in names:
        Backend.script[nm] = ["429long"]
    for it in payload["items"]:
        it["status"] = None
    wait_until(lambda: button(app.send_win, "Send") is not None and button(app.send_win, "Send").cget("state") == "normal", 10)
    retry = ui(lambda: button(app.send_win, "Send"))
    ui(lambda: retry.invoke() if retry is not None else None)
    wait_until(lambda: app._send_busy, 5, 0.05)
    time.sleep(2.5)
    stop = ui(lambda: button(app.send_win, "Stop"))
    t0 = time.monotonic()
    ui(lambda: stop.invoke() if stop is not None else None)
    stopped = wait_until(lambda: not app._send_busy, 15, 0.2)
    check("send: Stop during a 30 s rate limit stops within a few seconds", stop is not None and stopped,
          f"stop button {'found' if stop else 'missing'}, busy after {time.monotonic() - t0:.1f}s")
    ui(lambda: app.send_win.destroy())

    # --- Converter: mixed / broken files, Convert spammed
    d = Path(tempfile.mkdtemp())
    for i in range(40):
        kind = i % 8
        p = d / (f"conv_{i:02d}" + [".png", ".webp", ".gif", ".avif", ".png", ".gif", ".webp", ".png"][kind])
        if kind == 4:
            p.write_bytes(b"")                                # empty file
        elif kind == 5:
            p.write_bytes(chaos.body("gif")[:500])            # cut-off GIF
        elif kind == 6:
            p.write_bytes(os.urandom(3000))                   # not a picture
        else:
            p.write_bytes(chaos.body(p.suffix.lstrip(".")))
    ui(lambda: app.switch_tab("Converter"))
    ui(lambda: app.conv_add([str(d)]))
    wait_until(lambda: len(app.conv_items) >= 40, 30)
    (d / "conv_00.png").unlink()                              # a file deleted after it was added
    runs = {"n": 0}
    real_run = app.conv_run

    def counting_run():
        before = getattr(app, "_conv_running", False)
        real_run()
        if not before and getattr(app, "_conv_running", False):
            runs["n"] += 1
    ui(lambda: [counting_run() for _ in range(10)])
    check("converter: Convert clicked 10× starts one run", runs["n"] == 1, f"{runs['n']} runs")
    fin = wait_until(lambda: not getattr(app, "_conv_running", False), 240, 0.5)
    check("converter: 40 mixed / broken files finish", fin)
    sts = ui(lambda: [it.get("status") for it in app.conv_items])
    check("converter: every file ends as done / over / error", all(s in ("done", "over", "error") for s in sts),
          f"{[s for s in sts if s not in ('done', 'over', 'error')][:5]}")


def main():
    base = chaos.start()[1]
    ed.BACKEND_URL = start_backend()
    stalls = []
    real_main = ctk.CTk.mainloop

    def mainloop(self, *a, **k):
        app = self._emotes_app
        last = [None]

        def tick():
            now = time.monotonic()
            if last[0] is not None:
                stalls.append(now - last[0])
            last[0] = now
            self.after(20, tick)
        self.after(1500, tick)

        def runner():
            time.sleep(2)
            t0 = time.monotonic()
            rss0 = rss_mb()
            thr0 = threading.active_count()
            try:
                scenario(self, app, base)
            except Exception:  # noqa
                FAILS.append("scenario crashed")
                print("FAIL  the scenario itself crashed\n" + traceback.format_exc())
            time.sleep(1)
            worst = max(stalls) if stalls else 0
            over = sum(1 for s in stalls if s > 0.5)
            check("UI: the window never froze for more than 1.5 s", worst < 1.5, f"worst stall {worst:.2f}s, {over} stalls > 0.5 s")
            real = [(m, tb) for m, tb in ERRORS if not m.startswith(("Couldn't save stress_013", "Couldn't save stress_057",
                                                                   "Couldn't save stress_077", "Couldn't open stress_0",
                                                                   "Couldn't convert conv_", "Discord: couldn't add"))]
            check("errors: no unexpected errors / crashes in the app's log", not real,
                  "\n        ".join(f"{m}: {tb.strip().splitlines()[-1] if tb else ''}" for m, tb in real[:8]))
            print(f"      ({time.monotonic() - t0:.0f}s, RSS {rss0:.0f} → {rss_mb():.0f} MB, threads {thr0} → {threading.active_count()})")
            print(f"\n{len(FAILS)} FAILED" if FAILS else "\nALL PASSED")
            for f in FAILS:
                print("  -", f)
            ed.close_error_log()
            os._exit(min(len(FAILS), 100))
        threading.Thread(target=runner, daemon=True).start()
        real_main(self, *a, **k)
    ctk.CTk.mainloop = mainloop
    ed.run_gui()


if __name__ == "__main__":
    main()
