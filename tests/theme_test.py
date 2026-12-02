"""Theme test: System / Light / Dark / OLED and custom accent colours.
    xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/theme_test.py [shots_dir]
1. Contrast: for every mode and extreme accents (#FFFF00, #00FFCC, #1A1A2E, white, black) the text on accent
   buttons, the focus ring and accent-coloured text stay readable, and accent buttons stay visible.
2. Live switching: opens the app, Settings → Appearance, the Converter and Send to Discord, the tray panel, then
   switches mode / accent many times. After each switch it scans every widget and canvas item for colours
   that belong only to the previous theme (something that didn't repaint), and times the switch.
3. Startup: a second process starts with the saved theme and checks the very first frame already has it
   (no flash), and that mode + accent were saved.
Prints RESULTS and exits 1 on any failure."""
import json, os, subprocess, sys, tempfile, time, traceback
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp()
import emotes_downloader as ed
from pathlib import Path

fails = []


def check(ok, msg):
    if not ok:
        fails.append(msg)
        print("FAIL:", msg)


# ---------------------------------------------------------------- 1. contrast
EXTREMES = ["#7C5CFF", "#FFFF00", "#00FFCC", "#1A1A2E", "#FFFFFF", "#000000", "#FF0000", "#808080"]
for name, pal in ed.PALETTES.items():
    for a in EXTREMES:
        t = ed.accent_tokens(a, pal)
        on = min(ed.contrast(t["on_accent"], t[k]) for k in ("accent", "accent_hover", "accent_active"))
        check(on >= 4.3, f"{name} {a}: button text contrast {on:.2f}")
        for bg in ("bg", "card", "field"):
            check(ed.contrast(t["focus"], pal[bg]) >= 3, f"{name} {a}: focus ring vs {bg} {ed.contrast(t['focus'], pal[bg]):.2f}")
            check(ed.contrast(t["accent_text"], pal[bg]) >= 4.5, f"{name} {a}: accent text vs {bg}")
        check(ed.contrast(t["accent"], pal["card"]) >= 1.28, f"{name} {a}: accent button invisible on cards")
    for k in ("text", "muted"):
        check(ed.contrast(pal[k], pal["card"]) >= 4.5, f"{name}: {k} on card")
        check(ed.contrast(pal[k], pal["bg"]) >= 4.5, f"{name}: {k} on bg")
check(ed.normalize_hex("abc") == "#AABBCC" and ed.normalize_hex("#7c5cff") == "#7C5CFF"
      and ed.normalize_hex("zzz") is None and ed.normalize_hex("#12345") is None, "normalize_hex")
c = ed._clean_config(dict(ed.DEFAULTS, theme_mode="purple", accent_color="nope"))
check(c["theme_mode"] == "dark" and c["accent_color"] == "#7C5CFF", "bad theme settings are cleaned")

# ---------------------------------------------------------------- 3. startup child
if len(sys.argv) > 1 and sys.argv[1] == "--child":
    cfgp = Path(sys.argv[2])
    ed.CONFIG_PATH = cfgp
    import customtkinter as ctk
    want = ed.PALETTES[sys.argv[3]]["bg"]

    def mainloop(self, *a, **k):
        first = self.cget("bg")          # before any event: what the first painted frame uses
        self.update()
        print("CHILD", json.dumps({"first": first, "want": want, "after": self.cget("bg")}))
        sys.stdout.flush()
        ed.close_error_log()
        os._exit(0)
    ctk.CTk.mainloop = mainloop
    ed.check_for_update = lambda *a, **k: None
    ed.run_gui()
    sys.exit(0)

# ---------------------------------------------------------------- 2. live switching
shots = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if shots:
    shots.mkdir(parents=True, exist_ok=True)
cfgp = Path(tempfile.mkdtemp()) / "cfg.json"
ed.CONFIG_PATH = cfgp
import customtkinter as ctk
import tkinter as tk
errors = []
orig_log = ed.log_error


def le(msg, exc=None):
    errors.append(msg)
    print("ERROR:", msg, "".join(traceback.format_exception(exc))[-1500:] if isinstance(exc, BaseException) else "")
    return orig_log(msg, exc)


ed.log_error = le
ed.check_for_update = lambda *a, **k: None


def walk(w):
    yield w
    for ch in w.winfo_children():
        yield from walk(ch)


def btn(win, text):
    for w in walk(win):
        if isinstance(w, ctk.CTkButton) and w.cget("text").strip() == text and w.winfo_ismapped():
            return w
    raise RuntimeError("no button " + text)


def norm(col, w):
    if not col or not isinstance(col, str):
        return None
    try:
        r, g, b = w.winfo_rgb(col)
        return "#%02X%02X%02X" % (r // 257, g // 257, b // 257)
    except Exception:
        return None


def palette_colors(mode, accent):
    """All colours of one theme (without touching the live theme). System = light + dark."""
    names = {"light": ["light"], "dark": ["dark"], "oled": ["oled"], "system": ["light", "dark"]}[mode]
    out = set()
    for n in names:
        pal = ed.PALETTES[n]
        out |= {v.upper() for v in pal.values()}
        out |= {v.upper() for v in ed.accent_tokens(accent, pal).values()}
    return out


def used_colors(root):
    """Every colour on screen: tk options of every widget and fill/outline of every canvas item."""
    seen = {}

    def static(w):        # colour swatches show their own colour on purpose
        while w is not None:
            if getattr(w, "_ed_static", False):
                return True
            w = getattr(w, "master", None)
        return False
    for top in [root] + [w for w in walk(root) if isinstance(w, tk.Toplevel)]:
        for w in walk(top):
            if static(w):
                continue
            opts = ["bg", "selectbackground"]
            if w.winfo_class() in ("Listbox", "Entry", "Text") or (w.winfo_class() == "Label" and w.cget("text")):
                opts.append("fg")
            for opt in opts:
                try:
                    v = norm(w.cget(opt), w)
                except Exception:
                    continue
                if v:
                    seen.setdefault(v, str(w))
            if isinstance(w, tk.Canvas):
                for item in w.find_all():
                    for opt in ("fill", "outline"):
                        if opt == "outline":
                            try:
                                if float(w.itemcget(item, "width") or 1) == 0:
                                    continue
                            except Exception:
                                pass
                        try:
                            v = norm(w.itemcget(item, opt), w)
                        except Exception:
                            continue
                        if v:
                            seen.setdefault(v, f"{w} item {w.type(item)} {opt}")
    return seen


res = {"switch_ms": [], "stale": []}
orig_main = ctk.CTk.mainloop


def mainloop(self, *a, **k):
    app = self._emotes_app
    t = [700]

    def at(fn, d=300):
        t[0] += d

        def run():
            try:
                fn()
            except Exception:
                fails.append("step failed: " + traceback.format_exc()[-600:])
                traceback.print_exc()
        self.after(t[0], run)

    def shot(name):
        if shots:
            self.update()
            subprocess.run(["import", "-window", "root", str(shots / f"{name}.png")])

    # some of everything on screen: Settings → Appearance, the Converter list with a file, Send to Discord
    at(lambda: app.open_settings("Appearance"), 400)
    at(lambda: None, 700)
    state = {"prev": None, "hooks": None}

    def switch(mode, accent, label):
        def go():
            before = palette_colors(*state["prev"]) if state["prev"] else set()
            t0 = time.perf_counter()
            app.set_theme(mode=mode, accent=accent)
            self.update_idletasks()
            res["switch_ms"].append((label, round((time.perf_counter() - t0) * 1000)))
            self.update()
            now = palette_colors(mode, accent)
            only_old = before - now - {"#FFFFFF", "#111111"}   # text colours used on purpose in every theme
            seen = used_colors(self)
            stale = {c: where for c, where in seen.items() if c in only_old}
            if stale:
                res["stale"].append((label, list(stale.items())[:8]))
                check(False, f"{label}: colours left from the previous theme: {list(stale.items())[:5]}")
            check(norm(self.cget("bg"), self) in now, f"{label}: window background not from the theme")
            state["prev"] = (mode, accent)
            saved = json.loads(cfgp.read_text())
            check(saved.get("theme_mode") == mode and saved.get("accent_color") == (ed.normalize_hex(accent)),
                  f"{label}: not saved ({saved.get('theme_mode')}, {saved.get('accent_color')})")
        at(go, 500)
        at(lambda: shot(label), 300)

    state["prev"] = ("dark", "#7C5CFF")
    for mode, accent, label in [("light", "#7C5CFF", "light"), ("oled", "#7C5CFF", "oled"),
                                ("dark", "#7C5CFF", "dark"), ("light", "#FFFF00", "light_yellow"),
                                ("oled", "#00FFCC", "oled_cyan"), ("dark", "#1A1A2E", "dark_navy"),
                                ("light", "#1A1A2E", "light_navy"), ("oled", "#FFFF00", "oled_yellow"),
                                ("system", "#3D8BFF", "system_blue"), ("dark", "#7C5CFF", "back_default")]:
        switch(mode, accent, label)

    def main_shots():
        btn(app.settings_win, "Done").invoke()
    at(main_shots, 300)
    for mode, accent in [("light", "#7C5CFF"), ("oled", "#7C5CFF"), ("light", "#FFFF00"), ("dark", "#7C5CFF")]:
        at(lambda m=mode, a=accent: app.set_theme(mode=m, accent=a), 400)
        at(lambda m=mode, a=accent: shot(f"main_{m}_{a[1:]}"), 500)
    at(lambda: app.switch_tab("Converter"), 300)
    for mode in ("light", "oled", "dark"):
        at(lambda m=mode: app.set_theme(mode=m), 400)
        at(lambda m=mode: shot(f"converter_{m}"), 500)
    at(lambda: app.switch_tab("Emotes"), 300)

    # tray panel, then switch theme while it's open: it must be rebuilt in the new colours
    def fly():
        app.open_flyout(700, 500, animate=False)
    at(fly, 300)
    at(lambda: app.set_theme(mode="light"), 400)
    at(lambda: shot("flyout_light"), 400)
    at(lambda: check(app.flyout is not None and app.flyout.winfo_exists()
                     and norm(app.flyout.cget("bg"), self) == ed.V["border_hi"], "tray panel not in the new theme"), 100)
    at(lambda: app.set_theme(mode="oled"), 400)
    at(lambda: shot("flyout_oled"), 400)
    at(lambda: app.close_flyout(), 200)

    # many switches in a row: hooks must not pile up, nothing may leak
    def spam():
        times = []
        for i in range(12):
            m = ("light", "dark", "oled")[i % 3]
            t0 = time.perf_counter()
            app.set_theme(mode=m, accent=("#7C5CFF", "#22C55E", "#F97316")[i % 3])
            self.update_idletasks()
            times.append(round((time.perf_counter() - t0) * 1000))
        res["spam_ms"] = times
    at(spam, 400)
    at(lambda: app.open_settings("Appearance"), 400)
    at(lambda: None, 700)
    at(lambda: [w for w in walk(app.settings_win) if isinstance(w, ctk.CTkButton)
                and w.cget("text").strip() == "Reset"][0].invoke(), 300)       # accent Reset to default
    at(lambda: check(app.cfg["accent_color"] == ed.DEFAULT_ACCENT, "accent Reset to default"), 300)
    at(lambda: app.set_theme(mode="oled", accent="#00FFCC"), 300)

    def done():
        res["errors"] = errors
        check(not errors, f"errors logged: {errors}")
        print("RESULTS", json.dumps(res))
        print("GUI FAILS", len(fails))
        for f in fails[:40]:
            print(" -", f)
        ed.close_error_log()
        sys.stdout.flush()
        os._exit(1 if fails else 0)
    at(done, 800)
    return orig_main(self, *a, **k)


if __name__ == "__main__":
    ctk.CTk.mainloop = mainloop
    pid = os.fork()
    if pid == 0:
        ed.run_gui()
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    saved = json.loads(cfgp.read_text())
    check(saved.get("theme_mode") == "oled" and saved.get("accent_color") == "#00FFCC", f"final theme saved: {saved}")
    # restart with the saved theme: the first frame must already be OLED black
    out = subprocess.run([sys.executable, os.path.abspath(__file__), "--child", str(cfgp), "oled"],
                         capture_output=True, text=True, timeout=120)
    line = [ln for ln in out.stdout.splitlines() if ln.startswith("CHILD")]
    check(bool(line), "startup child ran: " + out.stderr[-800:])
    if line:
        d = json.loads(line[0][6:])
        check(d["first"].upper() == d["want"] and d["after"].upper() == d["want"], f"startup flash: {d}")
        print("STARTUP", d)
    print("FAILS", len(fails))
    for f in fails[:40]:
        print(" -", f)
    sys.exit(1 if fails or status else 0)
