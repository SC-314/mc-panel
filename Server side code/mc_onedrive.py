"""OneDrive through Microsoft Graph, standard library only (the VM cannot pip install after lockdown).

* Sign-in is the device code flow. The refresh token is kept in /var/lib/mc-backup/token.json
  (root only) and exchanged for a new access token whenever needed, so linking is a one-time step.
* Personal accounts have no permanent delete. Overwriting a file and then deleting its older
  versions removes the old content without touching the recycle bin. This module therefore has
  NO call that deletes a file or folder: the only delete it can make is one file version, and it
  can never delete the newest one.
"""
import fcntl
import hashlib
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CLIENT_ID = "bd113b8e-19f8-4a96-bba8-fd2750f817dd"      # public identifier, not a secret
SCOPES = "Files.ReadWrite offline_access"
AUTH = "https://login.microsoftonline.com/consumers/oauth2/v2.0"
GRAPH = "https://graph.microsoft.com/v1.0"
STATE_DIR = Path("/var/lib/mc-backup")
ROOT_FOLDER = "Minecraft Backups"                        # created in the root of the OneDrive
PLACEHOLDER = b"removed"                                 # what a deleted world's file is overwritten with
SIMPLE_MAX = 4_000_000                                   # Graph's limit for a plain PUT is 4 MB
CHUNK = 32 * 327680                                      # 10 MiB, a multiple of 320 KiB as Graph needs
ALLOW_HTTP = False                                       # tests only: allow http://127.0.0.1
clock = time.time
sleep = time.sleep


class GraphError(RuntimeError):
    def __init__(self, status, code, message, retry_after=0):
        super().__init__(message)
        self.status, self.code, self.retry_after = status, code, retry_after


class NotLinked(RuntimeError):
    pass


# ---------- HTTP ----------

class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None                      # we follow redirects ourselves, without the bearer token


_OPENER = urllib.request.build_opener(_NoRedirect)


def _check(url):
    if url.startswith("https://") or (ALLOW_HTTP and url.startswith("http://127.0.0.1")):
        return url
    raise GraphError(0, "insecure_url", "refusing a non-https address")


def http(method, url, data=None, headers=None, timeout=60):
    """(status, headers, body). Returns HTTP error statuses instead of raising them."""
    req = urllib.request.Request(_check(url), data=data, method=method, headers=headers or {})
    try:
        with _OPENER.open(req, timeout=timeout) as r:
            return r.status, r.headers, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()
    except (urllib.error.URLError, OSError) as e:
        raise GraphError(0, "network", f"cannot reach OneDrive: {e}")


def _json(body):
    try:
        data = json.loads(body or b"{}")
        return data if isinstance(data, dict) else {}
    except ValueError:
        return {}


def _error(status, headers, body):
    err = _json(body).get("error", {})
    if isinstance(err, str):                         # the sign-in server answers differently
        return GraphError(status, err, _json(body).get("error_description", err))
    try:
        wait = int(headers.get("Retry-After", 0))
    except (TypeError, ValueError):
        wait = 0
    code = err.get("code", "error")
    return GraphError(status, code, f"OneDrive said {status} {code}: {err.get('message', '')}".strip(),
                      wait)


def _form(**kw):
    return urllib.parse.urlencode(kw).encode()


FORM = {"Content-Type": "application/x-www-form-urlencoded"}


def _atomic_write(path, text):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    dfd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def _vkey(v):
    try:
        return float(v["id"])
    except (KeyError, TypeError, ValueError):
        return float("inf")              # an id like "current" counts as the newest


class Drive:
    def __init__(self):
        self.token_file = STATE_DIR / "token.json"

    # ----- tokens -----

    def _read(self):
        try:
            data = json.loads(self.token_file.read_text())
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def linked(self):
        t = self._read()
        return bool(t and t.get("refresh_token") and not t.get("broken"))

    def account(self):
        return (self._read() or {}).get("account", "")

    def access_token(self):
        t = self._read()
        if not t or not t.get("refresh_token") or t.get("broken"):
            raise NotLinked("OneDrive is not linked: sudo /opt/mc-launcher/mc-world onedrive-link")
        if t.get("access_token") and t.get("expires_at", 0) - clock() > 300:
            return t["access_token"]
        return self._refresh()["access_token"]

    def _refresh(self, force=False):
        STATE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
        with open(STATE_DIR / "token.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)           # two processes must not both spend the token
            t = self._read()
            if not t or not t.get("refresh_token") or t.get("broken"):
                raise NotLinked("OneDrive is not linked")
            if not force and t.get("access_token") and t.get("expires_at", 0) - clock() > 300:
                return t
            status, _, body = http("POST", AUTH + "/token", _form(
                client_id=CLIENT_ID, grant_type="refresh_token",
                refresh_token=t["refresh_token"], scope=SCOPES), FORM)
            data = _json(body)
            if status == 200 and data.get("access_token"):
                new = {**t, "access_token": data["access_token"],
                       "refresh_token": data.get("refresh_token") or t["refresh_token"],
                       "expires_at": clock() + int(data.get("expires_in", 3600))}
                _atomic_write(self.token_file, json.dumps(new))   # saved before it is used
                return new
            if data.get("error") == "invalid_grant":    # revoked, or unused for 90 days
                _atomic_write(self.token_file, json.dumps({**t, "broken": True}))
                raise NotLinked("the OneDrive sign-in was revoked or expired: link OneDrive again")
            raise GraphError(status, data.get("error", "token"),
                             f"could not renew the OneDrive sign-in ({status} {data.get('error', '')})")

    # ----- device code sign-in -----

    def start_login(self):
        status, _, body = http("POST", AUTH + "/devicecode", _form(client_id=CLIENT_ID, scope=SCOPES), FORM)
        data = _json(body)
        if status != 200 or "device_code" not in data:
            raise GraphError(status, data.get("error", "devicecode"),
                             "Microsoft refused to start a sign-in. In the Azure app registration, "
                             "Authentication > Allow public client flows must be Yes "
                             f"({data.get('error_description', status)})")
        return {"device_code": data["device_code"], "user_code": data["user_code"],
                "url": data.get("verification_uri") or "https://microsoft.com/link",
                "expires_at": clock() + int(data.get("expires_in", 900)),
                "interval": int(data.get("interval", 5))}

    def poll_login(self, login):
        """'pending', 'expired', 'declined' or 'done' (the token is then saved)."""
        if clock() >= login["expires_at"]:
            return "expired"
        status, _, body = http("POST", AUTH + "/token", _form(
            client_id=CLIENT_ID, grant_type="urn:ietf:params:oauth:grant-type:device_code",
            device_code=login["device_code"]), FORM)
        data = _json(body)
        if status == 200 and data.get("access_token") and data.get("refresh_token"):
            _atomic_write(self.token_file, json.dumps({
                "access_token": data["access_token"], "refresh_token": data["refresh_token"],
                "expires_at": clock() + int(data.get("expires_in", 3600)), "account": ""}))
            try:
                owner = self.graph("GET", "/me/drive")[2].get("owner", {}).get("user", {})
                t = self._read() or {}
                _atomic_write(self.token_file, json.dumps({**t, "account": owner.get("displayName", "")}))
            except (GraphError, NotLinked):
                pass
            return "done"
        err = data.get("error", "")
        if err in ("authorization_pending", "slow_down"):
            return "pending"
        if err in ("expired_token", "bad_verification_code"):
            return "expired"
        if err == "authorization_declined":
            return "declined"
        raise GraphError(status, err or "token", f"sign-in failed ({status} {err})")

    # ----- Graph -----

    def graph(self, method, path, body=None, raw=None, headers=None):
        url = path if path.startswith("http") else GRAPH + path
        if not url.startswith(GRAPH):
            raise GraphError(0, "bad_url", "refusing to send the OneDrive token elsewhere")
        for attempt in (1, 2):
            h = {"Authorization": "Bearer " + self.access_token(), **(headers or {})}
            data = raw
            if body is not None:
                data, h["Content-Type"] = json.dumps(body).encode(), "application/json"
            status, rh, rb = http(method, url, data, h)
            if status == 401 and attempt == 1:
                self._refresh(force=True)
                continue
            if status >= 400:
                raise _error(status, rh, rb)
            return status, rh, _json(rb)

    @staticmethod
    def _p(path):
        return "/me/drive/root:/" + urllib.parse.quote(path.strip("/"), safe="/")

    def find(self, path):
        try:
            return self.graph("GET", self._p(path))[2]
        except GraphError as e:
            if e.status == 404:
                return None
            raise

    def ensure_folder(self, path):
        """Create each missing folder of path (they may already exist)."""
        cur = ""
        for part in path.strip("/").split("/"):
            nxt = f"{cur}/{part}" if cur else part
            if not self.find(nxt):
                parent = (self._p(cur) + ":") if cur else "/me/drive/root"
                try:
                    self.graph("POST", parent + "/children", {
                        "name": part, "folder": {}, "@microsoft.graph.conflictBehavior": "fail"})
                except GraphError as e:
                    if e.status != 409:
                        raise
            cur = nxt

    def put_bytes(self, path, data):
        return self.graph("PUT", self._p(path) + ":/content?@microsoft.graph.conflictBehavior=replace",
                          raw=data, headers={"Content-Type": "application/octet-stream"})[2]

    def upload(self, path, file, size):
        """Replace the file at path with the contents of file. Returns the Graph item."""
        if size <= SIMPLE_MAX:
            return self.put_bytes(path, Path(file).read_bytes())
        session = self.graph("POST", self._p(path) + ":/createUploadSession", {
            "item": {"@microsoft.graph.conflictBehavior": "replace"}})[2]
        url, item, pos = session["uploadUrl"], None, 0
        try:
            with open(file, "rb") as f:
                while pos < size:
                    chunk = f.read(CHUNK)
                    rng = f"bytes {pos}-{pos + len(chunk) - 1}/{size}"
                    for attempt in range(4):
                        status, rh, rb = http("PUT", url, chunk, {"Content-Range": rng}, timeout=120)
                        if status in (200, 201, 202):
                            break
                        if status < 500 and status != 429 or attempt == 3:
                            raise _error(status, rh, rb)
                        sleep(2 ** attempt)
                    pos += len(chunk)
                    if status in (200, 201):
                        item = _json(rb)
        except BaseException:
            try:
                http("DELETE", url)                      # cancel the half-finished session
            except GraphError:
                pass
            raise
        if not item:
            raise GraphError(0, "upload", "OneDrive did not confirm the upload")
        return item

    def versions(self, item_id):
        """All versions, NEWEST FIRST."""
        url, out = f"/me/drive/items/{item_id}/versions", []
        while url:
            data = self.graph("GET", url)[2]
            out += data.get("value", [])
            url = data.get("@odata.nextLink")
        return sorted(out, key=_vkey, reverse=True)

    def delete_version(self, item_id, version_id):
        try:
            self.graph("DELETE", f"/me/drive/items/{item_id}/versions/{urllib.parse.quote(str(version_id))}")
        except GraphError as e:
            if e.status != 404:                          # already gone is fine
                raise

    def trim(self, item_id, keep):
        """Delete every version except the newest `keep`. Never the newest. Returns what is left."""
        if keep < 1:
            raise ValueError("keep at least the newest version")
        for v in self.versions(item_id)[keep:]:
            self.delete_version(item_id, v["id"])
        left = self.versions(item_id)
        if len(left) > keep:
            raise GraphError(0, "trim", f"{len(left)} versions remain, wanted {keep}")
        return left

    def wipe(self, path):
        """Overwrite the file with a placeholder and drop all older versions. The placeholder
        stays: deleting a file would put it in the recycle bin."""
        item = self.find(path)
        if not item:
            return False
        item = self.put_bytes(path, PLACEHOLDER)
        self.trim(item["id"], 1)
        return True

    def download(self, item_id, version_id, dest):
        """Save one version to dest. Returns (sha256, size)."""
        url = f"{GRAPH}/me/drive/items/{item_id}/versions/{urllib.parse.quote(str(version_id))}/content"
        for attempt in (1, 2):
            req = urllib.request.Request(_check(url), headers={"Authorization": "Bearer " + self.access_token()})
            try:
                resp = _OPENER.open(req, timeout=60)
            except urllib.error.HTTPError as e:
                if e.code in (301, 302, 303, 307, 308) and e.headers.get("Location"):
                    resp = _OPENER.open(urllib.request.Request(_check(e.headers["Location"])), timeout=60)
                elif e.code == 401 and attempt == 1:
                    self._refresh(force=True)
                    continue
                else:
                    raise _error(e.code, e.headers, e.read())
            except (urllib.error.URLError, OSError) as e:
                raise GraphError(0, "network", f"cannot reach OneDrive: {e}")
            break
        h, n = hashlib.sha256(), 0
        try:
            with resp, open(dest, "wb") as f:
                while chunk := resp.read(1 << 20):
                    h.update(chunk)
                    n += len(chunk)
                    f.write(chunk)
        except (urllib.error.URLError, OSError) as e:
            raise GraphError(0, "network", f"download interrupted: {e}")
        return h.hexdigest(), n


def link_interactive(drive):
    """Terminal sign-in: print a code, wait for it to be entered."""
    login = drive.start_login()
    print(f"Open {login['url']} and enter the code: {login['user_code']}")
    print("Waiting for you to sign in (Ctrl-C to cancel)...")
    while True:
        sleep(max(2, login["interval"]))
        result = drive.poll_login(login)
        if result == "done":
            print(f"OneDrive linked{' to ' + drive.account() if drive.account() else ''}.")
            return
        if result in ("expired", "declined"):
            raise RuntimeError(f"sign-in {result}: run the command again")
