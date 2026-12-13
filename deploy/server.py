#!/usr/bin/env python3
"""Cardfolio static server for franz2.

Serves the production build in ./dist (next to this file) on 127.0.0.1,
with an SPA fallback to index.html. Tailscale Serve fronts this port, so
it only ever binds to loopback.

Usage: python3 server.py [PORT] [DIST_DIR]
"""

import base64
import functools
import hashlib
import json
import http.server
import os
import socketserver
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 47740
HERE = os.path.dirname(os.path.abspath(__file__))
DIST = sys.argv[2] if len(sys.argv) > 2 else os.path.join(HERE, "dist")

# Card database proxied through franz2: the phone's own link to
# api.pokemontcg.io is slow/flaky (same reason /img exists), and every scan
# repeats the same handful of lookups. Responses are cached on disk.
API_BASE = "https://api.pokemontcg.io/v2"
API_PREFIX = "/api/v2"
API_TIMEOUT = 20
API_RETRIES = 6
API_CACHE_MAX_AGE = 7 * 86400
API_CACHE_DIR = os.environ.get(
    "CARDFOLIO_API_CACHE", os.path.join(HERE, "api-cache")
)
# Opt-in scan debug frames (Diagnostics toggle in the app): newest N kept.
DEBUG_DIR = os.environ.get(
    "CARDFOLIO_DEBUG_DIR", os.path.join(HERE, "debug-frames")
)
DEBUG_KEEP = 300
DEBUG_MAX_BYTES = 4 * 1024 * 1024


def _save_debug_frame(payload):
    os.makedirs(DEBUG_DIR, exist_ok=True)
    stem = time.strftime("%Y%m%d-%H%M%S") + f"-{int(time.time() * 1000) % 1000:03d}"
    meta = {k: payload.get(k) for k in ("at", "warped", "diag")}
    for key in ("raw", "located"):
        data = payload.get(key)
        if not isinstance(data, str) or not data.startswith("data:image/jpeg;base64,"):
            continue
        with open(os.path.join(DEBUG_DIR, f"{stem}-{key}.jpg"), "wb") as handle:
            handle.write(base64.b64decode(data.split(",", 1)[1]))
    with open(os.path.join(DEBUG_DIR, f"{stem}.json"), "w") as handle:
        json.dump(meta, handle)
    stems = sorted(
        {name.split(".")[0].rsplit("-", 1)[0] if name.endswith(".jpg") else name[:-5]
         for name in os.listdir(DEBUG_DIR)}
    )
    for old in stems[:-DEBUG_KEEP]:
        for suffix in (".json", "-raw.jpg", "-located.jpg"):
            try:
                os.remove(os.path.join(DEBUG_DIR, old + suffix))
            except OSError:
                pass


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
        if parsed.path.startswith(API_PREFIX + "/"):
            self.serve_api_proxy(parsed)
            return
        super().do_GET()

    def do_POST(self):
        if urllib.parse.urlparse(self.path).path != "/debug/frame":
            self.send_error(http.server.HTTPStatus.NOT_FOUND, "Not found")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > DEBUG_MAX_BYTES:
            self.send_error(http.server.HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
            return
        try:
            _save_debug_frame(json.loads(self.rfile.read(length)))
        except (ValueError, OSError, TypeError):
            self.send_error(http.server.HTTPStatus.BAD_REQUEST)
            return
        self.send_json(http.server.HTTPStatus.OK, b"{}")

    def serve_api_proxy(self, parsed):
        """GET /api/v2/<path>?<query> -> cached proxy of api.pokemontcg.io."""
        rest = parsed.path[len(API_PREFIX) :]
        query = parsed.query
        key = hashlib.sha1(f"{rest}?{query}".encode()).hexdigest()
        cache_path = os.path.join(API_CACHE_DIR, key + ".json")

        def cached_body():
            try:
                with open(cache_path, "rb") as handle:
                    return handle.read()
            except OSError:
                return None

        try:
            fresh = time.time() - os.path.getmtime(cache_path) < API_CACHE_MAX_AGE
        except OSError:
            fresh = False
        if fresh:
            body = cached_body()
            if body is not None:
                self.send_json(http.server.HTTPStatus.OK, body)
                return

        url = API_BASE + rest + (("?" + query) if query else "")
        headers = {"User-Agent": "cardfolio/1.0", "Accept": "application/json"}
        app_key = (self.headers.get("X-Api-Key") or "").strip()
        if app_key:
            headers["X-Api-Key"] = app_key

        # The upstream API (behind Cloudflare) fails roughly one request in
        # two right now - 500/502/503 that a plain retry usually fixes. Retry
        # here, once per client request, instead of making the phone repeat
        # the whole lookup (and instead of hammering it from a mobile link).
        status = http.server.HTTPStatus.OK
        body = b""
        stale = cached_body()
        for attempt in range(API_RETRIES):
            if attempt:
                time.sleep(0.25 * attempt)
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=API_TIMEOUT) as upstream:
                    status = upstream.status
                    body = upstream.read()
                if status < 500:
                    break
            except urllib.error.HTTPError as err:
                status = err.code
                body = err.read() or b'{"error": "upstream"}'
                if status < 500:
                    break
            except Exception:
                status = http.server.HTTPStatus.BAD_GATEWAY
                body = b'{"error": "upstream"}'

        if status >= 500:
            # Keep serving the last good answer rather than an outage page.
            if stale is not None:
                self.send_json(http.server.HTTPStatus.OK, stale)
                return

        if status == http.server.HTTPStatus.OK:
            try:
                os.makedirs(API_CACHE_DIR, exist_ok=True)
                tmp = cache_path + ".tmp"
                with open(tmp, "wb") as handle:
                    handle.write(body)
                os.replace(tmp, cache_path)
            except OSError:
                pass
        self.send_json(status, body)

    def send_json(self, status, body):
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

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
        # COOP only, NO COEP: credentialless broke scanning on the phone
        # (worker/upload paths hang under it on that Chrome), even with
        # same-origin images. WASM runs single-threaded without isolation
        # (runtime-detected), which works reliably everywhere.
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        super().end_headers()


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == "__main__":
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print(f"cardfolio serving {DIST} on http://127.0.0.1:{PORT}", flush=True)
        httpd.serve_forever()
