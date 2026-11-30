"""GUI smoke test. Headless on Linux, or on a real Windows desktop (catches Windows-only window bugs):
    xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/gui_smoke.py ['<bad settings JSON>']
    py tests/gui_smoke.py ['<bad settings JSON>']
Opens Settings many times and clicks every page, resets settings, loads an animated wide GIF, switches tabs,
opens the tray panel twice. Prints RESULTS: b0/b1 = app-wide event handlers before/after (should only grow by
the one kept Settings window), sw = tab switch times (ms), fly = tray panel open times (ms), and errors."""
import os, shutil, sys, tempfile, time, traceback
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp()
import emotes_downloader as ed
from pathlib import Path
cfgp = Path(tempfile.mkdtemp()) / "cfg.json"
ed.CONFIG_PATH = cfgp
bad = sys.argv[1] if len(sys.argv) > 1 else None
if bad: cfgp.write_text(bad)
import customtkinter as ctk
errors = []
orig_log = ed.log_error
def le(msg, exc=None):
    errors.append(msg)
    tb = "".join(traceback.format_exception(*exc)) if isinstance(exc, tuple) else (
        "".join(traceback.format_exception(exc)) if isinstance(exc, BaseException) else "")
    print("ERROR:", msg, tb[-1200:])
    return orig_log(msg, exc)
ed.log_error = le
ed.check_for_update = lambda *a, **k: None
def walk(w):
    yield w
    for c in w.winfo_children():
        yield from walk(c)
def btn(win, text):
    for w in walk(win):
        if isinstance(w, ctk.CTkButton) and w.cget("text").strip() == text and w.winfo_ismapped():
            return w
    raise RuntimeError("no button " + text)
def nbinds(root):
    return sum(len([l for l in (root.bind_all(s) or "").splitlines() if l.strip()]) for s in ("<MouseWheel>", "<Button-4>", "<Button-1>", "<KeyPress-Shift_L>"))
orig_main = ctk.CTk.mainloop
def mainloop(self, *a, **k):
    app = self._emotes_app
    t = [800]
    def at(fn, d=350):
        t[0] += d
        def run():
            try: fn()
            except Exception: print("STEP FAIL"); traceback.print_exc()
        self.after(t[0], run)
    res = {}
    at(lambda: res.update(b0=nbinds(self)))
    for k in range(4):
        at(lambda: app.open_settings())
        at(lambda: None, 600)            # Windows shows a new window a few hundred ms later: wait for it
        for page in ["Saving", "Discord", "Updates", "About", "General", "Saving"]:
            at(lambda p=page: btn(app.settings_win, p).invoke(), 120)
        if k == 0:
            at(lambda: btn(app.settings_win, "About").invoke(), 150)
            at(lambda: [w for w in walk(app.settings_win)
                        if isinstance(w, ctk.CTkButton) and w.cget("text").strip() == "Show" and w.winfo_ismapped()][-1].invoke(), 150)
            at(lambda: None, 400)
            def check_log_from_settings():
                assert app.log_win.winfo_viewable() and app.log_win.state() != "withdrawn", f"log_win hidden: {app.log_win.state()}"
                app.log_win.destroy()
            at(check_log_from_settings, 150)
        at(lambda: btn(app.settings_win, "Done").invoke())
        at(lambda: app.show_log())
        at(lambda: None, 400)
        def check_log():
            assert app.log_win.winfo_viewable() and app.log_win.state() != "withdrawn", f"log_win hidden: {app.log_win.state()}"
            app.log_win.destroy()
        at(check_log, 150)
    at(lambda: res.update(b1=nbinds(self)))
    at(lambda: app.open_settings("About"))
    at(lambda: btn(app.settings_win, "Reset").invoke())
    at(lambda: None, 600)
    at(lambda: print("after reset discord dict ok:", app.discord.d is app.cfg.get("discord_public")))
    at(lambda: btn(app.settings_win, "Done").invoke())
    # Settings late callback after close
    at(lambda: app.open_settings("Updates"))
    at(lambda: btn(app.settings_win, "Check now").invoke(), 200)
    at(lambda: btn(app.settings_win, "Done").invoke(), 100)
    at(lambda: None, 1800)
    # load animated wide gif, measure tab switch
    at(lambda: app._load_file(make_gif()), 300)
    at(lambda: None, 2500)
    def sw(name):
        t0 = time.perf_counter(); app.switch_tab(name); self.update(); res.setdefault("sw", []).append((name, round((time.perf_counter()-t0)*1000)))
    for i in range(3):
        at(lambda: sw("Converter"), 600)
        at(lambda: sw("Emotes"), 600)
    at(lambda: self.update_idletasks(), 300)
    def snap(name):
        out = f"{tempfile.gettempdir()}/ed-{name}.png"
        if shutil.which("import"):                 # ImageMagick (Linux / xvfb)
            os.system(f"import -window root {out}")
        else:                                      # Windows / macOS
            try:
                from PIL import ImageGrab
                ImageGrab.grab().save(out)
            except Exception as e:  # noqa
                print("screenshot skipped:", e)
    at(lambda: snap("emotes"), 400)
    # minimize / restore
    at(lambda: (self.iconify(), res.update(iconic=self.state())), 400)
    at(lambda: res.update(anim_paused=not ed_showing(app)), 800)
    at(lambda: self.deiconify(), 400)
    # flyout
    def fly():
        t0=time.perf_counter(); app.toggle_flyout(300, 899); self.update(); res.setdefault("fly", []).append(round((time.perf_counter()-t0)*1000))
    at(fly, 600)
    at(lambda: snap("flyout"), 400)
    at(lambda: app.close_flyout(), 300)
    at(fly, 600)
    at(lambda: app.close_flyout(), 300)
    at(lambda: app.open_settings("General"), 400)
    at(lambda: snap("settings"), 800)
    at(lambda: (print("RESULTS", res, "errors:", len(errors)), ed.close_error_log(), os._exit(0)), 600)
    orig_main(self)
def ed_showing(app):
    try:
        return bool(app.canvas.winfo_viewable()) and app.root.state() not in ("iconic","withdrawn")
    except Exception: return False
def make_gif():
    from PIL import Image, ImageDraw
    frames = []
    for i in range(80):
        im = Image.new("RGBA", (384, 112), (0, 0, 0, 0))
        ImageDraw.Draw(im).ellipse((i * 4 % 384, 10, i * 4 % 384 + 90, 100), fill=(255, (i * 7) % 255, 80, 255))
        frames.append(im)
    p = os.path.join(tempfile.mkdtemp(), "wide.gif")
    frames[0].save(p, save_all=True, append_images=frames[1:], duration=30, loop=0, disposal=2)
    return p
ctk.CTk.mainloop = mainloop
ed.run_gui()
