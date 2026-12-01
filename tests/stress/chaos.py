"""A local HTTP server that misbehaves on purpose, for the stress tests.

Every path is /<mode>/<anything>. Modes (a number after a mode = how many times it misbehaves before it
answers normally, counted per full path):
  ok                     the file, 200
  r429-N                 429 with Retry-After: 1, N times, then 200
  r503-N                 503, N times, then 200
  reset-N                drops the connection in the middle of the body, N times, then 200
  trunc-N                promises more bytes (Content-Length) than it sends, then closes, N times
  stall-N                sends headers + a few bytes, then stalls for 6 s, N times
  slowhead-N             waits 6 s before answering at all, N times
  garbage                200 with random bytes (not an image), always
  empty                  200 with 0 bytes, always
  dead                   404, always
  json                   the 7TV JSON in /json/<id>.<anim|still|wide>
The body for a file is chosen by the extension: .png → a still PNG, .webp → an animated WebP (big),
.gif → an animated GIF. Use stats() to see how many requests each path got.
"""
import io
import json
import os
import random
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image, ImageDraw

_lock = threading.Lock()
_hits = {}
_bodies = {}


def _frames(w, h, n, seed):
    rnd = random.Random(seed)
    out = []
    for i in range(n):
        im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        for _ in range(12):
            x, y = rnd.randrange(w), rnd.randrange(h)
            d.ellipse((x - 18 + i, y - 18, x + 18 + i, y + 18), fill=(rnd.randrange(256), rnd.randrange(256), 90, 255))
        out.append(im)
    return out


def body(ext, wide=False):
    key = (ext, wide)
    with _lock:
        if key in _bodies:
            return _bodies[key]
    w, h = (384, 112) if wide else (128, 128)
    buf = io.BytesIO()
    if ext == "png":
        _frames(w, h, 1, 1)[0].save(buf, "PNG")
    elif ext == "webp":
        fr = _frames(w, h, 90, 2)          # big animated WebP, like a long 7TV emote
        fr[0].save(buf, "WEBP", save_all=True, append_images=fr[1:], duration=40, loop=0, quality=90)
    elif ext == "gif":
        fr = _frames(w, h, 50, 3)
        fr[0].save(buf, "GIF", save_all=True, append_images=fr[1:], duration=40, loop=0, disposal=2)
    elif ext == "avif":
        _frames(w, h, 1, 4)[0].save(buf, "AVIF")
    else:
        buf.write(b"?")
    data = buf.getvalue()
    with _lock:
        _bodies[key] = data
    return data


def emote_json(eid, kind, base):
    anim = kind in ("anim", "animwide")
    wide = kind.endswith("wide")
    w, h = (384, 112) if wide else (128, 128)
    files = [{"name": f"4x.{e}", "format": e.upper(), "width": w, "height": h} for e in (["webp", "gif"] if anim else ["png", "webp"])]
    return {"id": eid, "name": f"emo_{eid[-6:]}", "animated": anim, "host": {"url": base, "files": files}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _count(self):
        with _lock:
            _hits[self.path] = _hits.get(self.path, 0) + 1
            return _hits[self.path]

    def do_GET(self):  # noqa: C901
        n = self._count()
        parts = self.path.lstrip("/").split("/")
        mode = parts[0]
        times = 0
        if "-" in mode:
            mode, t = mode.rsplit("-", 1)
            times = int(t)
        name = parts[-1]
        ext = name.rsplit(".", 1)[-1].lower() if "." in name else "png"
        wide = "wide" in self.path
        bad = n <= times
        try:
            if mode == "dead":
                return self._send(404, b'{"error":"not found"}', "application/json")
            if mode == "json":
                eid, kind = name.split(".")
                base = f"http://127.0.0.1:{self.server.server_address[1]}/ok/{eid}{'-wide' if kind.endswith('wide') else ''}"
                return self._send(200, json.dumps(emote_json(eid, kind, base)).encode(), "application/json")
            if mode == "garbage":
                return self._send(200, os.urandom(4000), "image/png")
            if mode == "empty":
                return self._send(200, b"", "image/png")
            data = body(ext, wide)
            if bad and mode == "r429":
                self.send_response(429)
                self.send_header("Retry-After", "1")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if bad and mode == "r503":
                return self._send(503, b"busy", "text/plain")
            if bad and mode == "slowhead":
                time.sleep(6)
                return self._send(200, data, "image/" + ext)
            if bad and mode in ("reset", "trunc", "stall"):
                self.send_response(200)
                self.send_header("Content-Type", "image/" + ext)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data[: max(1, len(data) // 3)])
                self.wfile.flush()
                if mode == "stall":
                    time.sleep(6)
                    return
                if mode == "reset":
                    s = self.connection
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, b"\x01\x00\x00\x00\x00\x00\x00\x00")
                self.close_connection = True
                return
            return self._send(200, data, "image/" + ext)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send(self, code, data, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start(port=0):
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


def stats():
    with _lock:
        return dict(_hits)


def reset_stats():
    with _lock:
        _hits.clear()
