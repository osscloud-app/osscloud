"""Thumbnails for the notetaker's meetings home.

POST /frame {"url": "<signed URL of a recording on the storage container>"} answers
with one JPEG frame (480 px wide, from ~20% in, at most 60 s) and the
recording's length in the X-Duration header (seconds). Only the gateway
calls it, on the notetaker network; only the storage container's URLs are
accepted. Runs in the Attendee image, which has ffmpeg. Standard library only.
"""
import json
import subprocess
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse


def probe(url):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", url],
        capture_output=True, text=True, timeout=60,
    )
    try:
        return float(out.stdout.strip())
    except ValueError:
        return 0.0


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/frame":
            return self.answer(404, b"not found")
        try:
            body = json.loads(self.rfile.read(min(int(self.headers.get("Content-Length", "0")), 8192)))
            url = str(body.get("url", ""))
        except (ValueError, TypeError):
            return self.answer(400, b"bad json")
        u = urlparse(url)
        if u.scheme != "http" or u.hostname != "storage":
            return self.answer(400, b"not our storage")
        duration = probe(url)
        at = min(60.0, duration * 0.2) if duration > 0 else 0.0
        img = subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", f"{at:.1f}", "-i", url, "-frames:v", "1", "-vf", "scale=480:-2",
             "-q:v", "5", "-f", "image2pipe", "-vcodec", "mjpeg", "-"],
            capture_output=True, timeout=120,
        )
        if img.returncode != 0 or not img.stdout:
            return self.answer(502, b"no frame")
        self.answer(200, img.stdout, {"Content-Type": "image/jpeg", "X-Duration": f"{duration:.1f}"})

    def answer(self, code, data, headers=None):
        self.send_response(code)
        for k, v in (headers or {"Content-Type": "text/plain"}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    # One request at a time.
    HTTPServer(("0.0.0.0", 8090), Handler).serve_forever()
