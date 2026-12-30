"""Run python3 test/media.py from the repo root. Add --chrome for Chrome."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile
import threading

files = {"/": "test/media.html", **{
    "/public/"+name: "public/"+name for name in ("main.js", "media.js", "pool.js", "admin.js", "katex.min.js")
}}
# 40 by 30 pixels. No external services or real user data needed.
png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAACgAAAAeCAIAAADRv8uKAAAAGklEQVR4nO3BMQEAAADCoPVP7W8GoAAAAOANDi4AAWSBPj4AAAAASUVORK5CYII=")
done = threading.Event()
events = []


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path in files:
            data = Path(files[self.path]).read_bytes()
            if self.path == "/":
                data = data.replace(b"<!-- styles -->", b"<style>"+Path("public/main.css").read_bytes()+b"</style>")
                main = Path("views/main.ejs").read_bytes()
                start = main.index(b'<div id="image-settings-note">')
                inbox = main[main.index(b'<div id="inbox-panel"'):main.index(b'<div id="settings-panel"')]
                writer = main[main.index(b'<div id="write-panel"'):main.index(b'<div id="posts-panel"')]
                data = data.replace(b'<!-- writer -->', writer)
                data = data.replace(b'<!-- inbox -->', inbox)
                data = data.replace(b'<!-- settings -->', main[start:main.index(b'</div>',start)+6])
            mime = "text/html" if self.path == "/" else "text/javascript"
        else:
            events.append((self.path, self.headers.get("Referer")))
            data, mime = png, "image/png"
            if self.path == "/webpage":
                data, mime = b"<html>not an image</html>", "text/html"
            if self.path == "/missing.png" or (self.path == "/retry.png" and events.count(("/retry.png",None)) == 1):
                self.send_error(404)
                return
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length",0)))
        events.append((self.path, data))
        self.send_response(204)
        self.end_headers()
        if self.path == "/result":
            done.set()


with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, tempfile.TemporaryDirectory() as profile:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    command = ["firefox", "--headless", "-no-remote", "-profile", profile]
    if "--chrome" in sys.argv:
        chrome = shutil.which("google-chrome") or shutil.which("chromium")
        command = [chrome] if chrome else ["flatpak", "run", "com.google.Chrome"]
        command += ["--headless", "--no-first-run", "--disable-background-networking", "--user-data-dir="+profile]
    browser = subprocess.Popen(command + ["http://127.0.0.1:"+str(server.server_port)])
    try:
        assert done.wait(20), events
        assert ("/result", b"passed") in events, events
        assert events.index(("/click", b"")) < events.index(("/map.png", None)), events
        assert ("/probe.png", None) in events, events
        assert not any(path in ("/link", "/image", "/image-discrepancy", "/code.png", "/manual.png", "/disallowed.png", "/hidden-note.png") for path, _ in events), events
        print("Passed media checks")
    finally:
        browser.terminate()
        browser.wait()
