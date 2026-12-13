#!/usr/bin/env python3
"""Cardfolio static server for franz2.

Serves the production build in ./dist (next to this file) on 127.0.0.1,
with an SPA fallback to index.html. Tailscale Serve fronts this port, so
it only ever binds to loopback.

Usage: python3 server.py [PORT] [DIST_DIR]
"""

import functools
import http.server
import os
import socketserver
import sys
import urllib.parse
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 47740
HERE = os.path.dirname(os.path.abspath(__file__))
DIST = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "dist")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIST, **kwargs)

    def do_GET(self):
        # Same-origin card-image proxy: the phone sometimes cannot reach
        # images.pokemontcg.io directly, but franz2 always can.
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/img":
            self.serve_image_proxy(parsed)
            return
        super().do_GET()

    def serve_image_proxy(self, parsed):
        params = urllib.parse.parse_qs(parsed.query)
        target = (params.get("u") or [""])[0]
        try:
            url = urllib.parse.urlparse(target)
        except ValueError:
            url = None
        if not url or url.hostname != "images.pokemontcg.io" or url.scheme != "https":
            self.send_error(http.server.HTTPStatus.NOT_FOUND, "Not found")
            return
        try:
            req = urllib.request.Request(
                target, headers={"User-Agent": "cardfolio/1.0"}
            )
            with urllib.request.urlopen(req, timeout=20) as upstream:
                body = upstream.read()
                content_type = upstream.headers.get_content_type() or "image/png"
        except Exception:
            self.send_error(http.server.HTTPStatus.BAD_GATEWAY, "Upstream error")
            return
        self.send_response(http.server.HTTPStatus.OK)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "public, max-age=86400, immutable")
        self.end_headers()
        self.wfile.write(body)

    def send_head(self):
        # SPA fallback: unknown paths (no file extension) get the app shell.
        path = self.translate_path(self.path.split("?")[0].split("#")[0])
        if not os.path.exists(path):
            if os.path.splitext(path)[1]:
                self.send_error(http.server.HTTPStatus.NOT_FOUND, "File not found")
                return None
            saved = self.path
            self.path = "/index.html"
            try:
                return super().send_head()
            finally:
                self.path = saved
        return super().send_head()

    def end_headers(self):
        path = self.path.split("?")[0]
        # index.html must never be stale-cached (hashed assets are immutable enough).
        if path.endswith(("/", "index.html")):
            self.send_header("Cache-Control", "no-cache")
        elif path.startswith("/models/"):
            # Vision model + index never change between deploys that ship them.
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        # Cross-origin isolation unlocks SharedArrayBuffer -> multi-threaded
        # WASM. Safe to enable again: card images now load same-origin via
        # the /img proxy, and every remaining cross-origin load is CORS-mode
        # (fonts, jsdelivr, pokemontcg API) which COEP permits.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        super().end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print(f"cardfolio serving {DIST} on http://127.0.0.1:{PORT}", flush=True)
        httpd.serve_forever()
