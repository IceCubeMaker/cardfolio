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

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 47740
HERE = os.path.dirname(os.path.abspath(__file__))
DIST = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "dist")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIST, **kwargs)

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
        # index.html must never be stale-cached (hashed assets are immutable enough).
        if self.path.split("?")[0].endswith(("/", "index.html")):
            self.send_header("Cache-Control", "no-cache")
        # Cross-origin isolation unlocks SharedArrayBuffer -> multi-threaded
        # WASM (ONNX Runtime + Tesseract run several times faster).
        # "credentialless" (not require-corp) so plain <img> card art from
        # pokemontcg.io keeps loading without CORP headers.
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
