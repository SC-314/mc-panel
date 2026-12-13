#!/usr/bin/python3
"""mc-api: HTTP API on 127.0.0.1 (Caddy fronts it). Runs unprivileged; everything
privileged goes through `sudo mc-gate`, which validates a fixed schema."""
import collections
import hmac
import json
import re
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

BIND = ("127.0.0.1", 8081)
KEY_FILE = "/etc/mc-api/key"
GATE = ["/usr/bin/sudo", "-n", "/opt/mc-launcher/mc-gate"]
MAX_BODY = 16 * 1024
MAX_JOBS = 50
MAX_PENDING = 5
RATE_PER_MIN = 300
FAIL_LIMIT, FAIL_WINDOW, BLOCK_SECS = 5, 600, 900

with open(KEY_FILE) as f:
    KEY = f.read().strip()
if len(KEY) < 40:
    sys.exit("api key missing or too short")

WORLD_RE = re.compile(r"^/v1/worlds/([a-z0-9-]{1,24})(?:/([a-z]+))?$")
JOB_RE = re.compile(r"^/v1/jobs/([0-9a-f]{32})$")
POST_ACTIONS = {"start", "stop", "restart", "update", "backup", "delete", "players", "access", "restore", "tune"}


class Limiter:
    def __init__(self):
        self.lock = threading.Lock()
        self.hits = collections.defaultdict(collections.deque)
        self.fails = collections.defaultdict(collections.deque)
        self.blocked = {}

    @staticmethod
    def _prune(dq, window, now):
        while dq and dq[0] < now - window:
            dq.popleft()

    def allow(self, ip):
        now = time.time()
        with self.lock:
            if self.blocked.get(ip, 0) > now:
                return False
            self.blocked.pop(ip, None)
            if len(self.hits) > 1000:
                for k in list(self.hits):
                    self._prune(self.hits[k], 60, now)
                    if not self.hits[k]:
                        del self.hits[k]
            dq = self.hits[ip]
            self._prune(dq, 60, now)
            if len(dq) >= RATE_PER_MIN:
                return False
            dq.append(now)
            return True

    def fail(self, ip):
        now = time.time()
        with self.lock:
            dq = self.fails[ip]
            self._prune(dq, FAIL_WINDOW, now)
            dq.append(now)
            if len(dq) >= FAIL_LIMIT:
                self.blocked[ip] = now + BLOCK_SECS
                dq.clear()


LIMITER = Limiter()
JOBS = collections.OrderedDict()
JOBS_LOCK = threading.Lock()   # guards JOBS
RUN_LOCK = threading.Lock()    # one mutation at a time


def gate(req, timeout):
    p = None
    try:
        p = subprocess.run(GATE, input=json.dumps(req), capture_output=True,
                           text=True, timeout=timeout)
        return json.loads(p.stdout)
    except (subprocess.TimeoutExpired, ValueError) as e:
        print(f"gate failure: {e!r} {getattr(p, 'stderr', '')}", file=sys.stderr)
        return {"ok": False, "error": "internal error", "code": 500}


def work(job, req):
    with RUN_LOCK:
        with JOBS_LOCK:
            job["status"] = "running"
        res = gate(req, 660)
    with JOBS_LOCK:
        job["finished"] = int(time.time())
        if res.get("ok"):
            job["status"], job["result"] = "done", res.get("data")
        else:
            job["status"], job["error"] = "failed", res.get("error", "failed")


def submit(req):
    with JOBS_LOCK:
        pending = sum(1 for j in JOBS.values() if j["status"] in ("queued", "running"))
        if pending >= MAX_PENDING:
            return None
        job = {"id": uuid.uuid4().hex, "action": req["action"],
               "name": req.get("name") if isinstance(req.get("name"), str) else None,
               "status": "queued", "created": int(time.time())}
        JOBS[job["id"]] = job
        while len(JOBS) > MAX_JOBS:
            JOBS.popitem(last=False)
    threading.Thread(target=work, args=(job, req), daemon=True).start()
    return job["id"]


class Handler(BaseHTTPRequestHandler):
    server_version = "mc-api"
    sys_version = ""
    timeout = 30

    def log_message(self, fmt, *args):
        print(f"{self.client_ip()} {fmt % args}", file=sys.stderr, flush=True)

    def client_ip(self):
        xff = self.headers.get("X-Forwarded-For", "")
        return xff.split(",")[-1].strip() or self.client_address[0]

    def send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def authorized(self):
        h = self.headers.get("Authorization", "")
        return h.startswith("Bearer ") and hmac.compare_digest(h[7:].encode(), KEY.encode())

    def gatekeep(self):
        ip = self.client_ip()
        if not LIMITER.allow(ip):
            self.send(429, {"error": "rate limited"})
            return False
        if not self.authorized():
            LIMITER.fail(ip)
            self.send(401, {"error": "unauthorized"})
            return False
        return True

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY:
            self.send(413, {"error": "bad or oversized body"})
            return None
        if length == 0:
            return {}
        try:
            body = json.loads(self.rfile.read(length))
        except ValueError:
            body = None
        if not isinstance(body, dict):
            self.send(400, {"error": "body must be a JSON object"})
            return None
        return body

    def relay(self, req):
        res = gate(req, 30)
        if res.get("ok"):
            self.send(200, {"data": res.get("data")})
        else:
            self.send(res.get("code", 400), {"error": res.get("error", "failed")})

    def do_GET(self):
        if not self.gatekeep():
            return
        u = urlparse(self.path)
        if u.path == "/v1/health":
            return self.send(200, {"ok": True})
        if u.path == "/v1/worlds":
            return self.relay({"action": "list"})
        if u.path == "/v1/onedrive":
            return self.relay({"action": "onedrive_status"})
        m = JOB_RE.match(u.path)
        if m:
            with JOBS_LOCK:
                job = dict(JOBS.get(m.group(1)) or {})
            return self.send(200, {"job": job}) if job else self.send(404, {"error": "no such job"})
        m = WORLD_RE.match(u.path)
        if m:
            name, sub = m.groups()
            if sub is None:
                return self.relay({"action": "info", "name": name})
            if sub == "report":
                return self.relay({"action": "report", "name": name})
            if sub == "logs":
                try:
                    lines = int(parse_qs(u.query).get("lines", ["100"])[0])
                except ValueError:
                    return self.send(400, {"error": "bad lines"})
                return self.relay({"action": "logs", "name": name, "lines": lines})
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if not self.gatekeep():
            return
        path = urlparse(self.path).path
        body = self.read_json()
        if body is None:
            return
        req = None
        if path == "/v1/onedrive/login":
            return self.relay({"action": "onedrive_login"})
        if path == "/v1/mode":
            req = {"action": "mode", "mode": body.get("mode"), "name": body.get("name"),
                   "maximize": body.get("maximize", True)}
        elif path == "/v1/worlds":
            req = {"action": "create", "name": body.get("name"), "rules": body.get("rules")}
        else:
            m = WORLD_RE.match(path)
            if m and m.group(2) in POST_ACTIONS:
                name, action = m.groups()
                if action == "delete" and body.get("confirm") != name:
                    return self.send(400, {"error": "confirm must equal the world name"})
                req = {"action": action, "name": name}
                if action == "players":
                    req["players"] = body.get("players")
                if action == "access":
                    req["open"] = body.get("open")
                if action == "restore":
                    req["backup"] = body.get("backup")
                if action == "tune":
                    req["changes"] = body.get("changes")
        if req is None:
            return self.send(404, {"error": "not found"})
        job_id = submit(req)
        if job_id is None:
            return self.send(429, {"error": "too many pending jobs"})
        self.send(202, {"job": job_id})


if __name__ == "__main__":
    ThreadingHTTPServer(BIND, Handler).serve_forever()
