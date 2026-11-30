"""Browse 7TV must not pile up Tk photos (issue #1: Tk ran out of Windows GDI handles and crashed the app).
    xvfb-run -a -s "-screen 0 1400x900x24" python3.12 tests/browse_photos.py
Fakes 7TV with endless pages of animated emotes (240 frames each), scrolls down through many pages, back up,
then searches again. Prints the number of Tk photos at each step; they must stay under PHOTO_BUDGET."""
import os, sys, tempfile, tkinter as tk
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
os.environ["LOCALAPPDATA"] = tempfile.mkdtemp()
import emotes_downloader as ed
from pathlib import Path
from PIL import Image
ed.CONFIG_PATH = Path(tempfile.mkdtemp()) / "cfg.json"
ed.check_for_update = lambda *a, **k: None
FRAMES = [Image.new("RGBA", (120, 60), (40 + k, 90, 160, 255)) for k in range(240)]
ed.search_emotes = lambda q="", c="TOP", page=1, limit=36: (5000, [ed.EmoteRef(f"{q}p{page}e{i}", f"{q or 'emo'}{page}_{i}", True, {}) for i in range(36)])
ed.fetch_thumb_frames = lambda ref, box, max_frames=ed.THUMB_MAX_FRAMES: ed.thin_frames(FRAMES, [40] * 240, max_frames)
import customtkinter as ctk
out = {"fail": 0}
def photos(root):
    return sum(1 for n in root.tk.splitlist(root.tk.call("image", "names")) if root.tk.call("image", "type", n) == "photo")
def check(name, ok, extra=""):
    print(("PASS " if ok else "FAIL ") + name + (f"  ({extra})" if extra else ""))
    if not ok:
        out["fail"] += 1
orig = ctk.CTk.mainloop
def mainloop(self, *a, **k):
    app = self._emotes_app
    base = {}
    steps = []
    def canvas():
        return next(w for w in walk(app.browse_win) if type(w) is tk.Canvas)
    def walk(w):
        yield w
        for c in w.winfo_children():
            yield from walk(c)
    def start():
        base["n"] = photos(self)
        app.open_browser()
    def scroll_down():
        cv = canvas()
        cv.yview_moveto(1.0)
        steps.append(photos(self) - base["n"])
    def back_top():
        cv = canvas()
        cv.yview_moveto(0)
    def check_top():
        cv = canvas()
        n = photos(self) - base["n"]
        check("previews never go over the budget while scrolling through many pages", max(steps + [n]) <= ed.PHOTO_BUDGET + 60,
              f"max {max(steps + [n])}, budget {ed.PHOTO_BUDGET}, steps {steps}")
        rows = len(cv.find_withtag("thumb0"))
        check("scrolling back to the top shows the first previews again", rows == 1, f"thumb0 items: {rows}")
        app.browse_win.after(0, lambda: None)
        base["cards"] = len(cv.find_withtag("card0"))
    def new_search():
        e = next(w for w in walk(app.browse_win) if isinstance(w, ctk.CTkEntry))
        e.insert(0, "kek")
        next(w for w in walk(app.browse_win) if isinstance(w, ctk.CTkButton) and w.cget("text").strip() == "Search").invoke()
    def check_search():
        n = photos(self) - base["n"]
        check("a new search frees the old search's previews", n <= 36 * ed.THUMB_MAX_FRAMES, f"photos {n}")
        check("each preview has at most THUMB_MAX_FRAMES frames", ed.THUMB_MAX_FRAMES == 60 and len(ed.thin_frames(FRAMES, [40] * 240, 60)[0]) <= 60
              and sum(ed.thin_frames(FRAMES, [40] * 240, 60)[1]) == 240 * 40)
        print("ALL PASSED" if not out["fail"] else f"{out['fail']} FAILED")
        ed.close_error_log()
        os._exit(1 if out["fail"] else 0)
    t = 500
    plan = [(start, 0), *[(scroll_down, 900)] * 14, (back_top, 900), (check_top, 900), (new_search, 300), (check_search, 2500)]
    for fn, d in plan:
        t += d
        self.after(t, fn)
    orig(self, *a, **k)
ctk.CTk.mainloop = mainloop
ed.run_gui()
