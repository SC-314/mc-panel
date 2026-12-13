"""OneDrive backups for mc-world. Imported by mc-world (as `cloud`); `mc-world backupd` runs daemon().

How a world is backed up
------------------------
* ONE file per world on OneDrive: "Minecraft Backups/<world>/<world>.tar.gz". Every backup
  overwrites it, which makes OneDrive keep the old content as a *version*. After each upload the
  versions beyond the newest (backup_versions + 1) are deleted. Version deletion skips the
  recycle bin, so with backup_versions = 0 (always, in hardcore) exactly one copy exists.
* A copy is taken while the world keeps running: save-off, save-all flush, wait for the server to
  say it has saved, tar the world, save-on. The tar is staged on local disk (root only) and the
  daemon uploads it. The staged copy is only deleted after the upload is confirmed.
* Triggers: a timer (backup_hours, only if someone played since the last copy), a death (the world's
  datapack writes "mcpanel-death" to the log), the last player leaving, and the world stopping.
* A ledger on this server remembers the sha256 of every version it uploaded. A restore only
  accepts a download that matches, so a file swapped on OneDrive is refused.
* Restore is refused while a newer copy is still waiting to upload, and for hardcore worlds
  unless the world's own files are damaged. Nobody can roll back a death.
"""
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import tarfile
import time
from datetime import datetime, timezone
from pathlib import Path

import mc_onedrive as od

POLL = 5                    # seconds between daemon passes
FLUSH_TIMEOUT = 120         # how long to wait for the server to finish saving
DEATH_GAP = 10              # seconds between death backups of one world (a burst is merged)
MAX_BACKOFF = 3600
# What the world's datapack makes the server print on a death. Chat lines start with "<name>", so a
# player cannot fake it by typing it.
DEATH = re.compile(r"\]: \[[A-Za-z0-9_]{1,16}\] Saving the world \(mcpanel-death\)\s*$")
PRIORITY = {"auto": 1, "stop": 2, "leave": 2, "manual": 2, "safety": 2, "death": 3}
sleep = time.sleep
clock = time.time
_host = None


class Nothing(RuntimeError):
    """The world has no files to back up yet. Not an error worth retrying."""


class _Host:
    """Late-bound view of the mc-world module (mc-world imports this file, not the reverse)."""
    def __init__(self, namespace):
        self._ns = namespace

    def __getattr__(self, key):
        try:
            return self._ns[key]
        except KeyError:
            raise AttributeError(key)


def bind(namespace):
    global _host
    _host = _Host(namespace)


def W():
    return _host


def drive():
    return od.Drive()


# ---------- small helpers ----------

def remote_path(name):
    return f"{od.ROOT_FOLDER}/{name}/{name}.tar.gz"


def settings(name):
    return W().read_rules(name).get("settings", {})


def uses_onedrive(name):
    r = W().read_rules(name)
    return bool(r.get("allow_backups") and r.get("settings", {}).get("backup_dest") == "onedrive")


def hardcore(name):
    return bool(W().read_rules(name).get("hardcore"))


def keep_count(name):
    """Versions kept, including the newest. Hardcore always keeps exactly one."""
    if hardcore(name):
        return 1
    return int(settings(name).get("backup_versions", 0)) + 1


def stage_dir(name):
    return od.STATE_DIR / "stage" / name


def backoff(fails, floor=0):
    return max(floor, min(MAX_BACKOFF, 30 * 2 ** max(0, fails - 1)))


@contextlib.contextmanager
def _flock(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with open(path, "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


@contextlib.contextmanager
def global_lock():
    """The same lock mc-gate holds for every panel action: no copy while a restore is swapping files."""
    with open(W().LOCK_FILE, "a") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


# ---------- per-world state ----------

DEFAULT = {"cursor": None, "dirty": False, "online": 0, "active": False, "inv": "", "ledger": {},
           "pending": None, "error": None, "fails": 0, "retry_at": 0, "trim_due": False,
           "item_id": None, "last_copy": None, "last_ok": None, "want": None, "want_at": 0,
           "copy_fails": 0, "saveoff": False, "internal_stop": 0}


def _sp(name):
    return od.STATE_DIR / "worlds" / f"{name}.json"


def _fresh():
    return json.loads(json.dumps(DEFAULT))          # a deep copy: the ledger must not be shared


def load(name):
    try:
        data = json.loads(_sp(name).read_text())
        if isinstance(data, dict):
            return {**_fresh(), **data}
    except (OSError, ValueError):
        pass
    return _fresh()


def mutate(name, fn):
    with _flock(od.STATE_DIR / "state.lock"):
        st = load(name)
        before = json.dumps(st, sort_keys=True)
        fn(st)
        if json.dumps(st, sort_keys=True) != before or not _sp(name).exists():
            od._atomic_write(_sp(name), json.dumps(st))      # skip the disk write if nothing changed
    return st


def update(name, **fields):
    return mutate(name, lambda st: st.update(fields))


def forget(name):
    """The world is gone: drop its state and any staged copy."""
    with _flock(od.STATE_DIR / "state.lock"):
        _sp(name).unlink(missing_ok=True)
    shutil.rmtree(stage_dir(name), ignore_errors=True)


# ---------- the server's console and log ----------

def _console(name, command):
    """Type a command into a RUNNING world. Writing to the pipe of a stopped world would start it
    (the socket unit activates the service), so the state is checked right before every write."""
    if not W().is_running(name):
        return False
    return W().console_send(name, command)


def journal_tail():
    """Cursor of the newest journal entry, or None if the journal is empty."""
    r = subprocess.run(["journalctl", "-n", "1", "-o", "json", "--no-pager", "-q"],
                       capture_output=True, text=True)
    for line in r.stdout.splitlines():
        try:
            return json.loads(line).get("__CURSOR")
        except ValueError:
            pass
    return None


def journal_read(name, cursor):
    """(messages, newest cursor, ok) for entries after the cursor. ok is False when the journal
    no longer knows the cursor (rotated away, or the machine restarted with a volatile journal)."""
    cmd = ["journalctl", "-u", W().unit_name(name), "-o", "json", "--no-pager", "-q"]
    cmd += ["--after-cursor", cursor] if cursor else ["-n", "200"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        return [], cursor, False
    msgs, last = [], cursor
    for line in r.stdout.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        m = e.get("MESSAGE", "")
        if isinstance(m, list):
            m = bytes(m).decode("utf-8", "replace")
        msgs.append(str(m))
        last = e.get("__CURSOR", last)
    return msgs, last, True


def _wait_saved(name, cursor):
    deadline = clock() + FLUSH_TIMEOUT
    while clock() < deadline:
        msgs, cursor, ok = journal_read(name, cursor)
        if not ok:
            raise RuntimeError("the server log cannot be read, so a finished save cannot be seen")
        if any("Saved the game" in m for m in msgs):
            return
        if not W().is_running(name):
            raise RuntimeError("the world stopped while it was being saved")
        sleep(0.5)
    raise RuntimeError("the world did not finish saving in time")


def _save_on(name):
    """Always called after a copy. If the world cannot be told now, the marker stays and the
    daemon keeps trying: autosave must never stay off."""
    if not W().is_running(name) or _console(name, "save-on"):
        update(name, saveoff=False)
        return True
    return False


def heal(name):
    """Called by the daemon: if a copy died half way, turn autosave back on."""
    if not load(name)["saveoff"]:
        return
    with open(W().LOCK_FILE, "a") as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return                                  # a copy is running right now
        _save_on(name)


@contextlib.contextmanager
def _frozen(name):
    """Hold the world still. Yields "stopped" or "live"."""
    w = W()
    if not w.is_running(name):
        yield "stopped"
        return
    update(name, saveoff=True)                      # marker first: a crash must not leave autosave off
    if _console(name, "save-off"):
        try:
            cursor = journal_tail()
            if not _console(name, "save-all flush"):
                raise RuntimeError("could not reach the world's console")
            _wait_saved(name, cursor)
            yield "live"
        finally:
            _save_on(name)
        return
    update(name, saveoff=False)
    # no console yet (service file from before this feature): stop it for the copy, as local backups do
    update(name, internal_stop=clock() + 900)
    w.run("systemctl", "stop", w.unit_name(name))
    try:
        yield "stopped"
    finally:
        w.run("systemctl", "start", w.unit_name(name))
        update(name, internal_stop=0)


# ---------- taking a copy ----------

def damaged(name):
    """True if the world folder cannot be loaded: no readable level.dat."""
    import gzip
    path = W().world_dir(name) / "world" / "level.dat"
    try:
        with gzip.open(path, "rb") as f:
            return not f.read(1)
    except (OSError, EOFError):
        return True


def take_copy(name, kind):
    """Stage a verified tar.gz of the world. The upload is the daemon's job. Returns its metadata."""
    w = W()
    wdir = w.world_dir(name)
    if not (wdir / "world" / "level.dat").is_file():
        raise Nothing("nothing to back up yet: the world has not been generated")
    sdir = stage_dir(name)
    sdir.mkdir(mode=0o700, parents=True, exist_ok=True)
    size = sum(f.lstat().st_size for f in (wdir / "world").rglob("*"))
    if shutil.disk_usage(sdir).free < size + (1 << 30):
        raise RuntimeError("not enough free disk space for a backup copy")
    t = int(clock())
    while True:                                     # two copies in one second must not share a name
        stamp = datetime.fromtimestamp(t, timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        final = sdir / f"{name}-{stamp}-{kind}.tar.gz"
        if not list(sdir.glob(f"{name}-{stamp}-*.tar.gz")):
            break
        t += 1
    tmp = sdir / f".{stamp}.tmp"

    def as_root(ti):
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = "root"
        return ti

    try:
        with _frozen(name):
            with tarfile.open(tmp, "w:gz", compresslevel=3) as tar:
                for item in ("world", "whitelist.json", "rules.json", "server.properties"):
                    if (wdir / item).exists():
                        tar.add(wdir / item, arcname=item, filter=as_root)
        w.verify_backup(tmp)
        h = hashlib.sha256()
        with open(tmp, "rb") as f:
            while chunk := f.read(1 << 20):
                h.update(chunk)
        os.chmod(tmp, 0o600)
        os.replace(tmp, final)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
    meta = {"file": final.name, "stamp": stamp, "kind": kind, "size": final.stat().st_size,
            "sha256": h.hexdigest()}
    replaced = []

    def put(st):
        if st["pending"] and st["pending"]["file"] != meta["file"]:
            replaced.append(st["pending"]["file"])  # superseded: the new copy has everything it had
        st.update(pending=meta, last_copy=clock(), dirty=False, retry_at=0, fails=0)

    mutate(name, put)
    for old in replaced:
        (sdir / old).unlink(missing_ok=True)
    return meta


backup_now = take_copy
stage = take_copy


# ---------- uploading ----------

def upload_pending(name):
    st = load(name)
    p = st["pending"]
    if not p:
        return
    f = stage_dir(name) / p["file"]
    if not f.is_file():
        update(name, pending=None)
        return
    d = drive()
    item = d.upload(remote_path(name), f, p["size"])
    sha1 = (item.get("file", {}).get("hashes", {}) or {}).get("sha1Hash")
    if item.get("size") is not None and item["size"] != p["size"]:
        raise od.GraphError(0, "size", "OneDrive stored a different size than was uploaded")
    if sha1:
        h = hashlib.sha1()
        with open(f, "rb") as fh:
            while chunk := fh.read(1 << 20):
                h.update(chunk)
        if h.hexdigest().lower() != sha1.lower():
            raise od.GraphError(0, "hash", "OneDrive stored different content than was uploaded")
    versions = d.versions(item["id"])
    if not versions:
        raise od.GraphError(0, "versions", "OneDrive reported no versions of the uploaded file")
    newest = versions[0]
    if newest.get("size") is not None and newest["size"] != p["size"]:
        raise od.GraphError(0, "version", "the newest OneDrive version is not the one just uploaded")
    entry = {k: p[k] for k in ("file", "stamp", "kind", "size", "sha256")}

    def done(s):
        s["ledger"][newest["id"]] = entry            # overwrites an id OneDrive handed out again
        s["item_id"] = item["id"]
        s["last_ok"] = p["stamp"]
        s["trim_due"] = True
        s["error"], s["fails"], s["retry_at"] = None, 0, 0
        if s["pending"] and s["pending"]["file"] == p["file"]:
            s["pending"] = None                      # a newer copy staged meanwhile stays queued

    mutate(name, done)
    f.unlink(missing_ok=True)


def trim(name):
    """Delete versions beyond the newest keep_count. Old content must not outlive its welcome."""
    st = load(name)
    d = drive()
    item_id = st["item_id"] or (d.find(remote_path(name)) or {}).get("id")
    if not item_id:
        update(name, trim_due=False)
        return
    left = {v["id"] for v in d.trim(item_id, keep_count(name))}

    def prune(s):
        s["ledger"] = {k: v for k, v in s["ledger"].items() if k in left}
        s["trim_due"] = False
        s["item_id"] = item_id

    mutate(name, prune)


# ---------- listing, restore, status ----------

def listing(name):
    """Versions this server uploaded and OneDrive still holds, newest first."""
    out = [{"file": v["file"], "stamp": v["stamp"], "kind": v["kind"], "size": v["size"]}
           for v in load(name)["ledger"].values()]
    return sorted(out, key=lambda b: (b["stamp"], b["file"]), reverse=True)


def restore_blocked(name):
    """Why restoring is off right now, or None."""
    if not drive().linked():
        return "OneDrive is not linked"
    if load(name)["pending"]:
        return "a newer copy is still uploading"
    if hardcore(name) and not damaged(name):
        return "a hardcore world can only be restored when its files are damaged"
    return None


def fetch(name, backup, dest):
    """Download one backup to dest, refusing anything this server did not upload."""
    reason = restore_blocked(name)
    if reason:
        raise RuntimeError(f"restore is off: {reason}")
    st = load(name)
    vid, entry = next(((k, v) for k, v in st["ledger"].items() if v["file"] == backup), (None, None))
    if not entry:
        raise RuntimeError("no such backup")
    d = drive()
    item = d.find(remote_path(name))
    if not item or vid not in {v["id"] for v in d.versions(item["id"])}:
        raise RuntimeError("OneDrive no longer holds that version")
    sha, n = d.download(item["id"], vid, dest)
    if sha != entry["sha256"] or n != entry["size"]:
        Path(dest).unlink(missing_ok=True)
        raise RuntimeError("the file on OneDrive is not the one this server uploaded, so it was "
                           "not restored")


def info(name):
    """What the panel shows for a world. Local reads only: it runs for every list request."""
    if not uses_onedrive(name):
        return None
    st = load(name)
    err = st["error"] or (None if drive().linked() else "OneDrive is not linked")
    return {"versions": keep_count(name) - 1, "pending": bool(st["pending"]),
            "error": err, "restore_blocked": restore_blocked(name)}


# ---------- creating, deleting ----------

def _wipes():
    try:
        data = json.loads((od.STATE_DIR / "wipe.json").read_text())
        return [n for n in data if isinstance(n, str)]
    except (OSError, ValueError):
        return []


def _set_wipes(fn):
    with _flock(od.STATE_DIR / "wipe.lock"):
        names = fn(_wipes())
        od._atomic_write(od.STATE_DIR / "wipe.json", json.dumps(sorted(set(names))))


def queue_wipe(name):
    """The world was deleted: overwrite its file and remove the old versions (daemon does it)."""
    _set_wipes(lambda names: names + [name])


def prepare(name):
    """Before a world is created: OneDrive must be linked, and its folder must exist."""
    d = drive()
    if not d.linked():
        raise RuntimeError("OneDrive is not linked: link it on the main page first")
    if name in _wipes():                            # a deleted world of this name is still being cleared
        d.wipe(remote_path(name))
        _set_wipes(lambda names: [n for n in names if n != name])
    d.ensure_folder(f"{od.ROOT_FOLDER}/{name}")
    update(name, cursor=journal_tail())


def process_wipes():
    for name in _wipes():
        if W().world_dir(name).exists():             # the name was reused: never wipe a live world
            _set_wipes(lambda names, n=name: [x for x in names if x != n])
            continue
        if not drive().linked():
            return
        try:
            drive().wipe(remote_path(name))
        except (od.GraphError, od.NotLinked) as e:
            print(f"wipe of {name} failed, will retry: {e}")
            continue
        _set_wipes(lambda names, n=name: [x for x in names if x != n])


# ---------- signing in ----------

def _login_file():
    return od.STATE_DIR / "login.json"


def _pending_login():
    try:
        data = json.loads(_login_file().read_text())
        if isinstance(data, dict) and data.get("expires_at", 0) > clock():
            return data
    except (OSError, ValueError):
        pass
    return None


def status():
    d = drive()
    login = None if d.linked() else _pending_login()
    return {"linked": d.linked(), "account": d.account(), "folder": od.ROOT_FOLDER,
            "login": {"code": login["user_code"], "url": login["url"]} if login else None}


def begin_login():
    d = drive()
    if d.linked():
        return status()
    if not _pending_login():
        od._atomic_write(_login_file(), json.dumps({**d.start_login(), "next_poll": 0}))
    return status()


def poll_login():
    """Daemon: finish a sign-in the moment the code is entered."""
    login = _pending_login()
    if not login:
        _login_file().unlink(missing_ok=True)
        return
    if clock() < login.get("next_poll", 0):
        return
    d = drive()
    result = d.poll_login(login)
    if result == "pending":
        od._atomic_write(_login_file(), json.dumps({**login, "next_poll": clock() + max(5, login["interval"])}))
        return
    _login_file().unlink(missing_ok=True)
    if result == "done":
        d.ensure_folder(od.ROOT_FOLDER)


# ---------- the daemon ----------

def unit_state(name):
    r = subprocess.run(["systemctl", "show", W().unit_name(name), "-p", "ActiveState", "-p", "InvocationID"],
                       capture_output=True, text=True)
    p = dict(line.split("=", 1) for line in r.stdout.splitlines() if "=" in line)
    return p.get("ActiveState") in ("active", "activating"), p.get("InvocationID", "")


def _want(st_want, kind):
    return kind if not st_want or PRIORITY.get(kind, 0) > PRIORITY.get(st_want, 0) else st_want


def world_tick(name):
    w = W()
    rules = w.read_rules(name)
    s = rules.get("settings", {})
    now = clock()
    active, inv = unit_state(name)
    st = load(name)
    if st["saveoff"]:
        heal(name)
    want = st["want"]

    # the world stopped, or was restarted (a new invocation)
    if st["active"] and (not active or inv != st["inv"]):
        if s.get("backup_on_stop") and st["dirty"] and now >= st["internal_stop"]:
            want = _want(want, "stop")
        update(name, online=0)
        st["online"] = 0
    update(name, active=active, inv=inv)

    # deaths, read from the server log
    if s.get("backup_on_death"):
        if not st["cursor"]:
            update(name, cursor=journal_tail())
        else:
            msgs, cursor, ok = journal_read(name, st["cursor"])
            if not ok:                               # lost our place in the log: assume the worst
                update(name, cursor=journal_tail())
                want = _want(want, "death")
            else:
                if cursor != st["cursor"]:
                    update(name, cursor=cursor)
                if any(DEATH.search(m) for m in msgs):
                    want = _want(want, "death")

    # players
    if active:
        n = w.players_online(rules.get("port"))
        if n is not None:
            if n > 0:
                update(name, dirty=True)
                st["dirty"] = True
            if st["online"] > 0 and n == 0 and s.get("backup_on_leave"):
                want = _want(want, "leave")
            update(name, online=n)
        hours = s.get("backup_hours", 0)
        if hours and st["dirty"] and (st["last_copy"] is None or now - st["last_copy"] >= hours * 3600):
            want = _want(want, "auto")

    # take the copy
    if want and now >= st["want_at"]:
        if want == "death" and st["last_copy"] and now - st["last_copy"] < DEATH_GAP:
            update(name, want=want)                  # merge a burst of deaths into one copy
        else:
            try:
                with global_lock():
                    take_copy(name, want)
                update(name, want=None, want_at=0, copy_fails=0)
            except Nothing:
                update(name, want=None)
            except (RuntimeError, OSError, subprocess.SubprocessError, tarfile.TarError) as e:
                fails = load(name)["copy_fails"] + 1
                update(name, want=want, want_at=now + backoff(fails), copy_fails=fails,
                       error=f"backup copy failed: {e}")
    elif want != st["want"]:
        update(name, want=want)

    # upload, then trim
    st = load(name)
    if now >= st["retry_at"] and (st["pending"] or st["trim_due"]):
        try:
            if st["pending"]:
                upload_pending(name)
            if load(name)["trim_due"] and not load(name)["pending"]:
                trim(name)
        except od.NotLinked as e:
            update(name, error=str(e), retry_at=now + 60)
        except (od.GraphError, OSError) as e:
            fails = st["fails"] + 1
            update(name, error=str(e), fails=fails,
                   retry_at=now + backoff(fails, getattr(e, "retry_after", 0)))


def tick():
    try:
        poll_login()
    except (od.GraphError, od.NotLinked, OSError) as e:
        print(f"sign-in check failed: {e}")
    w = W()
    for name in w.world_names():
        if not uses_onedrive(name):
            continue
        try:
            world_tick(name)
        except Exception as e:                       # one bad world must not stop the rest
            print(f"backup service: {name}: {e!r}")
    try:
        process_wipes()
        if drive().linked():
            drive().access_token()                   # keeps the refresh token in use
    except (od.GraphError, od.NotLinked, OSError) as e:
        print(f"backup service: {e}")


def daemon():
    print("mc-backupd started", flush=True)
    while True:
        tick()
        sleep(POLL)
