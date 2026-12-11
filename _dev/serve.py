#!/usr/bin/env python3
"""Dev server for Podcast Studio Lite: serves the app folder on http://localhost:8790 with caching off.
Optional: PSL_MEDIA=/some/folder also serves that folder under /_media/ (for testing with real files)."""
import http.server, os, socketserver, sys, functools

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MEDIA = os.environ.get("PSL_MEDIA")
PORT = int(os.environ.get("PORT", "8790"))

class H(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".js": "text/javascript", ".mjs": "text/javascript", ".srt": "text/plain", ".md": "text/markdown"}
    def translate_path(self, path):
        if MEDIA and path.startswith("/_media/"):
            from urllib.parse import unquote
            rel = unquote(path[len("/_media/"):].split("?")[0])
            return os.path.join(MEDIA, rel)
        return super().translate_path(path)
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()
    def log_message(self, *a): pass

socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(("127.0.0.1", PORT), functools.partial(H, directory=ROOT)) as s:
    print(f"Podcast Studio Lite: http://localhost:{PORT}", flush=True)
    s.serve_forever()
