"""Backup tests against a fake OneDrive and a fake server console. No network, no root.

    cd "Server side code" && python3 -m unittest discover -s tests -v
"""
import gzip
import importlib.machinery
import importlib.util
import io
import json
import os
import shutil
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(HERE))
sys.dont_write_bytecode = True

loader = importlib.machinery.SourceFileLoader("mcw_test", str(HERE / "mc-world"))
spec = importlib.util.spec_from_loader("mcw_test", loader)
mcw = importlib.util.module_from_spec(spec)
sys.modules["mcw_test"] = mcw
loader.exec_module(mcw)
cloud, od = mcw.cloud, mcw.mc_onedrive

LOG = "[12:00:00] [Server thread/INFO]: "


# ---------------------------------------------------------------- fake OneDrive

class FakeDrive:
    """Just enough of Microsoft Graph, behaving like a personal account:
    every write to an existing file adds a version, the newest cannot be deleted."""

    def __init__(self):
        self.items = {"root": {"name": "", "parent": None, "folder": True}}
        self.sessions, self.seq = {}, 0
        self.deleted_items = 0          # must stay 0: deleting a file would use the recycle bin
        self.signed_in = False          # has the person entered the device code yet
        self.revoked = False
        self.at, self.rt, self.n_tokens = None, None, 0
        self.down = False               # every write fails with 503
        self.throttle = None            # (count, retry_after): the next writes get 429
        self.fail_delete = 0            # the next version deletes fail
        self.force_next = None          # make the next new version get this id
        self.puts = 0
        self.devicecode_calls = 0

    def new_id(self):
        self.seq += 1
        return f"id{self.seq}"

    def find(self, path):
        cur = "root"
        for part in [p for p in path.split("/") if p]:
            cur = next((k for k, v in self.items.items() if v["parent"] == cur and v["name"] == part), None)
            if cur is None:
                return None
        return cur

    def write(self, path, content):
        item = self.find(path)
        if not item:
            parent, _, name = path.rpartition("/")
            pid = self.find(parent)
            if pid is None:
                return None
            item = self.new_id()
            self.items[item] = {"name": name, "parent": pid, "versions": {}}
        versions = self.items[item]["versions"]
        if self.force_next is not None:
            vid, self.force_next = f"{self.force_next:.1f}", None
        else:
            vid = f"{max((float(v) for v in versions), default=0) + 1:.1f}"
        versions[vid] = content
        return item

    def newest(self, item):
        versions = self.items[item]["versions"]
        return max(versions, key=float)

    def read(self, path):
        item = self.find(path)
        return self.items[item]["versions"][self.newest(item)]

    def version_ids(self, path):
        return sorted(self.items[self.find(path)]["versions"], key=float)

    def describe(self, item):
        data = {"id": item, "name": self.items[item]["name"]}
        if "versions" in self.items[item]:
            data["size"] = len(self.items[item]["versions"][self.newest(item)])
            data["file"] = {}
        else:
            data["folder"] = {}
        return data


def handler(fake):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def reply(self, code, obj=None, raw=None, headers=()):
            body = raw if raw is not None else json.dumps(obj if obj is not None else {}).encode()
            self.send_response(code)
            for k, v in headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def err(self, code, name, msg="x", headers=()):
            self.reply(code, {"error": {"code": name, "message": msg}}, headers=headers)

        def handle_any(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            path = urllib.parse.unquote(urllib.parse.urlparse(self.path).path)
            query = urllib.parse.urlparse(self.path).query
            base = f"http://127.0.0.1:{self.server.server_port}"
            m = self.command
            if path == "/auth/devicecode":
                fake.devicecode_calls += 1
                return self.reply(200, {"device_code": "DC", "user_code": "ABCD1234", "expires_in": 900,
                                        "interval": 1, "verification_uri": "https://microsoft.com/link"})
            if path == "/auth/token":
                form = urllib.parse.parse_qs(body.decode())
                grant = form["grant_type"][0]
                if "device_code" in grant:
                    if not fake.signed_in:
                        return self.reply(400, {"error": "authorization_pending"})
                elif fake.revoked or form["refresh_token"][0] != fake.rt:
                    return self.reply(400, {"error": "invalid_grant", "error_description": "revoked"})
                fake.n_tokens += 1
                fake.at, fake.rt = f"AT{fake.n_tokens}", f"RT{fake.n_tokens}"
                return self.reply(200, {"access_token": fake.at, "refresh_token": fake.rt, "expires_in": 3600})
            if path.startswith("/blob/"):                   # pre-authenticated download: no bearer allowed
                assert not self.headers.get("Authorization"), "token sent to the download host"
                _, _, item, vid = path.split("/")
                return self.reply(200, raw=fake.items[item]["versions"][vid])
            if path.startswith("/upload/"):                 # upload session: no bearer allowed
                assert not self.headers.get("Authorization"), "token sent to the upload host"
                sid = path.split("/")[2]
                sess = fake.sessions[sid]
                if m == "DELETE":
                    fake.sessions.pop(sid)
                    return self.reply(204)
                fake.puts += 1
                if fake.down:
                    return self.err(503, "serviceNotAvailable")
                start, end, total = [int(x) for x in
                                     self.headers["Content-Range"].replace("bytes ", "").replace("-", "/").split("/")]
                assert start == len(sess["data"]), "chunk out of order"
                sess["data"] += body
                if end + 1 < total:
                    return self.reply(202, {})
                item = fake.write(sess["path"], bytes(sess["data"]))
                fake.sessions.pop(sid)
                return self.reply(201, fake.describe(item))
            if not path.startswith("/graph/"):
                return self.reply(404, {})
            if self.headers.get("Authorization") != f"Bearer {fake.at}":
                return self.err(401, "InvalidAuthenticationToken")
            g = path[len("/graph"):]
            writes = m in ("PUT", "POST", "DELETE")
            if writes and fake.throttle and fake.throttle[0] > 0:
                fake.throttle = (fake.throttle[0] - 1, fake.throttle[1])
                return self.err(429, "activityLimitReached", headers=[("Retry-After", str(fake.throttle[1]))])
            if m == "PUT" and fake.down:
                fake.puts += 1
                return self.err(503, "serviceNotAvailable")
            if g == "/me/drive":
                return self.reply(200, {"owner": {"user": {"displayName": "Test User"}}})
            if "/versions" in g:
                item = g.split("/items/")[1].split("/")[0]
                if item not in fake.items:
                    return self.err(404, "itemNotFound")
                versions = fake.items[item]["versions"]
                rest = g.split("/versions")[1]
                if rest == "":
                    return self.reply(200, {"value": [{"id": v, "size": len(c)} for v, c in versions.items()]})
                vid = rest.split("/")[1]
                if rest.endswith("/content"):
                    return self.reply(302, headers=[("Location", f"{base}/blob/{item}/{vid}")])
                if m == "DELETE":
                    if fake.fail_delete:
                        fake.fail_delete -= 1
                        return self.err(500, "generalException")
                    if vid not in versions:
                        return self.err(404, "itemNotFound")
                    if vid == max(versions, key=float):
                        return self.err(400, "invalidRequest", "the current version cannot be deleted")
                    del versions[vid]
                    return self.reply(204)
            if m == "DELETE" and "/items/" in g:
                fake.deleted_items += 1
                return self.reply(204)
            if g.startswith("/me/drive/root:/"):
                rest = g[len("/me/drive/root:/"):]
                if m == "GET":
                    item = fake.find(rest)
                    return self.reply(200, fake.describe(item)) if item else self.err(404, "itemNotFound")
                if rest.endswith(":/content") and m == "PUT":
                    fake.puts += 1
                    item = fake.write(rest[:-len(":/content")], body)
                    return self.reply(200, fake.describe(item)) if item else self.err(404, "itemNotFound")
                if rest.endswith(":/createUploadSession"):
                    sid = fake.new_id()
                    fake.sessions[sid] = {"path": rest[:-len(":/createUploadSession")], "data": bytearray()}
                    return self.reply(200, {"uploadUrl": f"{base}/upload/{sid}"})
                if rest.endswith(":/children") and m == "POST":
                    return self.make_folder(rest[:-len(":/children")], json.loads(body)["name"])
            if g == "/me/drive/root/children" and m == "POST":
                return self.make_folder("", json.loads(body)["name"])
            return self.err(400, "unhandled", f"{m} {g}")

        def make_folder(self, parent, name):
            pid = fake.find(parent)
            if pid is None:
                return self.err(404, "itemNotFound")
            if fake.find(f"{parent}/{name}"):
                return self.err(409, "nameAlreadyExists")
            item = fake.new_id()
            fake.items[item] = {"name": name, "parent": pid, "folder": True}
            return self.reply(201, fake.describe(item))

        do_GET = do_POST = do_PUT = do_DELETE = handle_any
    return H


# ---------------------------------------------------------------- fake Minecraft server

class FakeServer:
    """The console pipe, the journal and the process state of every world."""

    def __init__(self):
        self.active, self.inv, self.players = True, "inv1", 0
        self.autosave, self.log, self.writes = True, [], []
        self.hang_flush = False         # the server never says it saved
        self.no_console = False         # service file from before consoles existed
        self.fail_save_on = 0           # the next save-on writes fail
        self.bad_cursors = set()        # cursors the journal has forgotten

    def emit(self, text):
        self.log.append(LOG + text)

    def death(self, who="Steve"):
        self.emit(f"[{who}] Saving the world (mcpanel-death)")

    def chat(self, who, text):
        self.emit(f"<{who}> {text}")

    def console_send(self, name, command):
        self.writes.append(command)
        if self.no_console or not self.active:
            return False
        if command == "save-off":
            self.autosave = False
        elif command == "save-all flush":
            if not self.hang_flush:
                self.emit("Saved the game")
        elif command == "save-on":
            if self.fail_save_on:
                self.fail_save_on -= 1
                return False
            self.autosave = True
        return True

    def journal_tail(self):
        return str(len(self.log))

    def journal_read(self, name, cursor):
        if cursor in self.bad_cursors:
            return [], cursor, False
        n = int(cursor or 0)
        return list(self.log[n:]), str(len(self.log)), True


class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t

    def advance(self, seconds):
        self.t += seconds


# ---------------------------------------------------------------- the tests

class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.fake = FakeDrive()
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), handler(self.fake))
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{self.http.server_port}"
        self.srv, self.clk = FakeServer(), Clock()
        self.saved = {k: getattr(mcw, k) for k in
                      ("BASE", "LOCK_FILE", "is_running", "console_send", "players_online", "run")}
        self.saved_od = {k: getattr(od, k) for k in ("AUTH", "GRAPH", "STATE_DIR", "ALLOW_HTTP", "clock",
                                                     "sleep", "SIMPLE_MAX", "CHUNK")}
        self.saved_cloud = {k: getattr(cloud, k) for k in ("clock", "sleep", "unit_state", "journal_tail",
                                                           "journal_read")}
        mcw.BASE = self.tmp / "srv"
        mcw.LOCK_FILE = str(self.tmp / "gate.lock")
        mcw.is_running = lambda name: self.srv.active
        mcw.console_send = self.srv.console_send
        mcw.players_online = lambda port: self.srv.players if self.srv.active else None
        mcw.run = lambda *cmd: self.srv.writes.append(" ".join(cmd))
        od.AUTH, od.GRAPH, od.ALLOW_HTTP = base + "/auth", base + "/graph", True
        od.STATE_DIR = self.tmp / "state"
        od.clock = cloud.clock = self.clk
        od.sleep = cloud.sleep = lambda s: None
        cloud.unit_state = lambda name: (self.srv.active, self.srv.inv)
        cloud.journal_tail = self.srv.journal_tail
        cloud.journal_read = self.srv.journal_read
        mcw.BASE.mkdir(parents=True)
        self.link()

    def tearDown(self):
        self.http.shutdown()
        self.http.server_close()
        for k, v in self.saved.items():
            setattr(mcw, k, v)
        for k, v in self.saved_od.items():
            setattr(od, k, v)
        for k, v in self.saved_cloud.items():
            setattr(cloud, k, v)
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ----- helpers -----

    def link(self):
        self.fake.signed_in = True
        d = od.Drive()
        self.assertEqual(d.poll_login(d.start_login()), "done")
        d.ensure_folder(od.ROOT_FOLDER)

    def world(self, name="w", hardcore=False, **settings):
        wdir = mcw.BASE / name
        (wdir / "world" / "region").mkdir(parents=True)
        with gzip.open(wdir / "world" / "level.dat", "wb") as f:
            f.write(b"level data")
        (wdir / "world" / "region" / "r.0.0.mca").write_bytes(os.urandom(40_000))
        (wdir / "whitelist.json").write_text("[]")
        (wdir / "server.properties").write_text("a=b\n")
        s = {"backup_dest": "onedrive", "backup_hours": 1, "backup_versions": 2, "backup_on_death": True,
             "backup_on_leave": True, "backup_on_stop": True, **settings}
        (wdir / "rules.json").write_text(json.dumps({
            "name": name, "hardcore": hardcore, "allow_backups": True, "port": 25565, "settings": s}))
        cloud.prepare(name)
        return name

    def mark(self, name, text):
        (mcw.BASE / name / "world" / "marker.txt").write_text(text)

    def backup_and_upload(self, name, kind="manual"):
        cloud.take_copy(name, kind)
        cloud.upload_pending(name)
        cloud.trim(name)
        self.clk.advance(2)

    def remote_names(self, name):
        data = self.fake.read(cloud.remote_path(name))
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:
            return t.getnames()

    def remote_has_marker(self, name, text):
        data = self.fake.read(cloud.remote_path(name))
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:
            try:
                return t.extractfile("world/marker.txt").read().decode() == text
            except KeyError:
                return False

    def versions(self, name):
        return len(self.fake.version_ids(cloud.remote_path(name)))

    def assertNoItemDeleted(self):
        self.assertEqual(self.fake.deleted_items, 0, "a file was deleted: that goes to the recycle bin")


class SignIn(Base):
    def setUp(self):
        super().setUp()
        shutil.rmtree(od.STATE_DIR)               # start unlinked
        self.fake.signed_in = False
        self.fake.at = self.fake.rt = None
        self.fake.devicecode_calls = 0

    def test_device_login_then_silent_renewal(self):
        st = cloud.begin_login()
        self.assertFalse(st["linked"])
        self.assertEqual(st["login"]["code"], "ABCD1234")
        self.assertEqual(cloud.begin_login()["login"]["code"], "ABCD1234")
        self.assertEqual(self.fake.devicecode_calls, 1, "a second request must reuse the pending code")
        cloud.poll_login()
        self.assertFalse(cloud.status()["linked"], "not signed in yet")
        self.fake.signed_in = True
        self.clk.advance(10)
        cloud.poll_login()
        st = cloud.status()
        self.assertTrue(st["linked"])
        self.assertEqual((st["account"], st["folder"], st["login"]), ("Test User", od.ROOT_FOLDER, None))
        self.assertIsNotNone(self.fake.find(od.ROOT_FOLDER), "the folder is created in the drive root")
        self.assertEqual((od.STATE_DIR / "token.json").stat().st_mode & 0o777, 0o600)
        first = json.loads((od.STATE_DIR / "token.json").read_text())["refresh_token"]
        self.clk.advance(4000)                     # access token expired
        token = od.Drive().access_token()          # a new process: everything comes from the file
        saved = json.loads((od.STATE_DIR / "token.json").read_text())
        self.assertEqual(token, self.fake.at)
        self.assertNotEqual(saved["refresh_token"], first, "the rotated refresh token must be saved")
        self.assertEqual(cloud.begin_login()["login"], None)
        self.assertEqual(self.fake.devicecode_calls, 1, "linked: no new sign-in is started")

    def test_revoked_sign_in_reports_unlinked_without_hammering(self):
        cloud.begin_login()
        self.fake.signed_in = True
        self.clk.advance(10)
        cloud.poll_login()
        self.fake.revoked = True
        self.clk.advance(4000)
        with self.assertRaises(od.NotLinked):
            od.Drive().access_token()
        self.assertFalse(cloud.status()["linked"])
        calls = self.fake.n_tokens
        with self.assertRaises(od.NotLinked):
            od.Drive().access_token()
        self.assertEqual(self.fake.n_tokens, calls)

    def test_cannot_make_a_world_before_linking(self):
        (od.STATE_DIR / "token.json").unlink(missing_ok=True)
        with self.assertRaises(RuntimeError):
            cloud.prepare("w")


class Backups(Base):
    def test_one_file_per_world_in_its_own_folder(self):
        name = self.world("alpha", backup_versions=2)
        self.assertIsNotNone(self.fake.find(f"{od.ROOT_FOLDER}/alpha"), "world folder made by prepare")
        meta = cloud.take_copy(name, "manual")
        self.assertTrue(mcw.BACKUP_RE.fullmatch(meta["file"]))
        cloud.tick()
        self.assertEqual(cloud.remote_path(name), f"{od.ROOT_FOLDER}/alpha/alpha.tar.gz")
        self.assertIn("world/level.dat", self.remote_names(name))
        self.assertIsNone(load(name)["pending"])
        self.assertEqual([b["kind"] for b in cloud.listing(name)], ["manual"])
        self.assertEqual(list(cloud.stage_dir(name).glob("*.tar.gz")), [], "staged copy is removed")
        self.assertNoItemDeleted()

    def test_version_history_is_trimmed_to_the_setting(self):
        name = self.world(backup_versions=2)
        for i in range(6):
            self.mark(name, str(i))
            self.backup_and_upload(name)
        self.assertEqual(self.versions(name), 3, "newest plus 2 older")
        self.assertEqual(len(cloud.listing(name)), 3)
        self.assertEqual(cloud.info(name)["versions"], 2)
        self.assertNoItemDeleted()

    def test_zero_versions_means_one_copy_no_history(self):
        name = self.world(backup_versions=0)
        for i in range(4):
            self.mark(name, str(i))
            self.backup_and_upload(name)
        self.assertEqual(self.versions(name), 1)
        self.assertTrue(self.remote_has_marker(name, "3"))
        self.assertNoItemDeleted()

    def test_hardcore_always_keeps_a_single_copy_even_if_rules_say_otherwise(self):
        name = self.world(hardcore=True, backup_versions=5)
        for i in range(3):
            self.mark(name, str(i))
            self.backup_and_upload(name)
        self.assertEqual(self.versions(name), 1)
        self.assertEqual(cloud.info(name)["versions"], 0)

    def test_failed_trim_is_retried_and_old_content_goes(self):
        name = self.world(backup_versions=0)
        self.mark(name, "old")
        self.backup_and_upload(name)
        self.mark(name, "new")
        cloud.take_copy(name, "manual")
        self.fake.fail_delete = 1
        cloud.tick()                               # uploads, trim fails
        self.assertEqual(self.versions(name), 2)
        self.assertTrue(load(name)["trim_due"])
        self.assertTrue(cloud.info(name)["error"])
        self.clk.advance(60)
        cloud.tick()
        self.assertEqual(self.versions(name), 1)
        self.assertFalse(load(name)["trim_due"])

    def test_large_file_goes_through_an_upload_session(self):
        od.SIMPLE_MAX, od.CHUNK = 100, 20_000
        name = self.world()
        meta = cloud.take_copy(name, "manual")
        cloud.tick()
        self.assertGreater(meta["size"], 20_000)
        self.assertEqual(len(self.fake.read(cloud.remote_path(name))), meta["size"])
        self.assertEqual(self.fake.sessions, {}, "session is finished")

    def test_not_linked_shows_an_error_and_keeps_the_copy(self):
        name = self.world()
        cloud.take_copy(name, "manual")
        (od.STATE_DIR / "token.json").write_text(json.dumps({"refresh_token": "x", "broken": True}))
        cloud.tick()
        self.assertTrue(load(name)["pending"], "the staged copy must survive")
        self.assertIn("link", cloud.info(name)["error"].lower())

    def test_cmd_backup_stages_a_copy(self):
        name = self.world()
        mcw.cmd_backup(name)
        self.assertTrue(load(name)["pending"])
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1)


class Cheating(Base):
    def test_death_in_hardcore_is_backed_up_at_once_and_leaves_one_copy(self):
        name = self.world(hardcore=True, backup_hours=0)
        self.mark(name, "alive")
        self.backup_and_upload(name)
        self.mark(name, "dead")
        self.clk.advance(30)
        self.srv.death("Steve")
        cloud.tick()                                # copy, upload and trim in one pass
        self.assertTrue(self.remote_has_marker(name, "dead"), "the death must be in the newest copy")
        self.assertEqual(self.versions(name), 1, "the alive world must not survive anywhere")
        self.assertEqual(cloud.listing(name)[0]["kind"], "death")
        self.assertTrue(self.srv.autosave)
        self.assertNoItemDeleted()

    def test_hardcore_cannot_restore_while_its_files_are_fine(self):
        name = self.world(hardcore=True)
        self.backup_and_upload(name)
        entry = cloud.listing(name)[0]
        self.assertIn("hardcore", cloud.info(name)["restore_blocked"])
        with self.assertRaises(RuntimeError) as ctx:
            cloud.fetch(name, entry["file"], self.tmp / "x.tar.gz")
        self.assertIn("restore is off", str(ctx.exception))

    def test_hardcore_restore_works_when_the_world_is_damaged(self):
        name = self.world(hardcore=True)
        self.backup_and_upload(name)
        (mcw.BASE / name / "world" / "level.dat").write_bytes(b"garbage")
        self.assertTrue(cloud.damaged(name))
        self.assertIsNone(cloud.info(name)["restore_blocked"])
        dest = self.tmp / "x.tar.gz"
        cloud.fetch(name, cloud.listing(name)[0]["file"], dest)
        mcw.verify_backup(dest)

    def test_chat_cannot_trigger_a_death_backup(self):
        name = self.world(backup_hours=0)
        cloud.tick()
        self.srv.chat("Steve", "mcpanel-death")
        self.srv.chat("Alex", "hello mcpanel-death")
        cloud.tick()
        self.assertEqual(cloud.listing(name), [])
        self.assertIsNone(load(name)["pending"])

    def test_burst_of_deaths_makes_one_copy(self):
        name = self.world(backup_hours=0)
        cloud.tick()
        self.srv.death("A")
        self.srv.death("B")
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1)

    def test_restore_is_off_while_a_newer_copy_has_not_uploaded(self):
        name = self.world(hardcore=False)
        self.backup_and_upload(name)
        self.fake.down = True
        self.mark(name, "newer")
        cloud.take_copy(name, "death")
        cloud.tick()                                # upload fails
        info = cloud.info(name)
        self.assertTrue(info["pending"])
        self.assertIn("uploading", info["restore_blocked"])
        self.assertTrue(info["error"])
        with self.assertRaises(RuntimeError):
            cloud.fetch(name, cloud.listing(name)[0]["file"], self.tmp / "x.tar.gz")
        self.fake.down = False
        self.clk.advance(4000)
        cloud.tick()
        self.assertFalse(cloud.info(name)["pending"])
        self.assertTrue(self.remote_has_marker(name, "newer"))

    def test_a_file_swapped_on_onedrive_is_refused(self):
        name = self.world()
        self.backup_and_upload(name)
        entry = cloud.listing(name)[0]
        item = self.fake.find(cloud.remote_path(name))
        vid = self.fake.newest(item)
        self.fake.items[item]["versions"][vid] = b"an older world, swapped in by hand"
        dest = self.tmp / "x.tar.gz"
        with self.assertRaises(RuntimeError) as ctx:
            cloud.fetch(name, entry["file"], dest)
        self.assertIn("not the one this server uploaded", str(ctx.exception))
        self.assertFalse(dest.exists())

    def test_a_backup_the_server_never_made_is_refused(self):
        name = self.world()
        self.backup_and_upload(name)
        with self.assertRaises(RuntimeError):
            cloud.fetch(name, "w-20200101T000000Z-manual.tar.gz", self.tmp / "x.tar.gz")

    def test_version_id_handed_out_again_cannot_mislead_the_ledger(self):
        name = self.world(backup_versions=0)
        self.mark(name, "one")
        self.backup_and_upload(name)
        vid = self.fake.version_ids(cloud.remote_path(name))[0]
        self.assertIn(vid, load(name)["ledger"])
        self.fake.force_next = float(vid) + 1     # normal next id, but delete + reuse follows
        self.mark(name, "two")
        self.backup_and_upload(name)
        self.fake.force_next = float(self.fake.version_ids(cloud.remote_path(name))[0]) + 1
        self.mark(name, "three")
        self.backup_and_upload(name)
        ledger = load(name)["ledger"]
        self.assertEqual(len(ledger), 1)
        entry = cloud.listing(name)[0]
        dest = self.tmp / "x.tar.gz"
        cloud.fetch(name, entry["file"], dest)    # hash matches the newest content only
        with tarfile.open(dest) as t:
            self.assertEqual(t.extractfile("world/marker.txt").read(), b"three")

    def test_deleting_a_world_wipes_its_content_but_never_deletes_the_file(self):
        name = self.world(backup_versions=3)
        for i in range(3):
            self.mark(name, f"secret{i}")
            self.backup_and_upload(name)
        shutil.rmtree(mcw.BASE / name)
        cloud.forget(name)
        cloud.queue_wipe(name)
        cloud.tick()
        self.assertEqual(self.fake.read(cloud.remote_path(name)), od.PLACEHOLDER)
        self.assertEqual(self.versions(name), 1)
        self.assertEqual(cloud._wipes(), [])
        self.assertNoItemDeleted()

    def test_a_reused_world_name_is_never_wiped(self):
        name = self.world(backup_versions=1)
        self.mark(name, "keep me")
        self.backup_and_upload(name)
        cloud.queue_wipe(name)                    # queued, then the name is used again
        cloud.tick()
        self.assertTrue(self.remote_has_marker(name, "keep me"))
        self.assertEqual(cloud._wipes(), [])

    def test_creating_over_a_pending_wipe_clears_the_old_world_first(self):
        name = self.world(backup_versions=1)
        self.mark(name, "old world")
        self.backup_and_upload(name)
        shutil.rmtree(mcw.BASE / name)
        cloud.forget(name)
        cloud.queue_wipe(name)
        cloud.prepare(name)                       # a new world of the same name is being made
        self.assertEqual(self.fake.read(cloud.remote_path(name)), od.PLACEHOLDER)
        self.assertEqual(cloud._wipes(), [])


class Events(Base):
    def test_timer_needs_play_and_the_hour(self):
        name = self.world(backup_hours=1, backup_on_leave=False)
        self.srv.players = 0
        for _ in range(5):
            self.clk.advance(1800)
            cloud.tick()
        self.assertEqual(cloud.listing(name), [], "nobody played: nothing to back up")
        self.srv.players = 2
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1)
        self.assertEqual(cloud.listing(name)[0]["kind"], "auto")
        self.clk.advance(1800)
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1, "half an hour is not enough")
        self.clk.advance(1900)
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 2)

    def test_last_player_leaving_triggers_a_backup(self):
        name = self.world(backup_hours=0)
        self.srv.players = 2
        cloud.tick()
        self.assertEqual(cloud.listing(name), [])
        self.srv.players = 1
        cloud.tick()
        self.assertEqual(cloud.listing(name), [])
        self.srv.players = 0
        cloud.tick()
        self.assertEqual([b["kind"] for b in cloud.listing(name)], ["leave"])

    def test_leave_backup_can_be_switched_off(self):
        name = self.world(backup_hours=0, backup_on_leave=False)
        self.srv.players = 1
        cloud.tick()
        self.srv.players = 0
        cloud.tick()
        self.assertEqual(cloud.listing(name), [])

    def test_stopping_triggers_a_backup_after_play(self):
        name = self.world(backup_hours=0, backup_on_leave=False)
        self.srv.players = 1
        cloud.tick()
        self.srv.active = False
        cloud.tick()
        self.assertEqual([b["kind"] for b in cloud.listing(name)], ["stop"])

    def test_a_start_and_stop_with_nobody_on_makes_no_backup(self):
        name = self.world(backup_hours=0)
        cloud.tick()
        self.srv.active = False
        cloud.tick()
        self.assertEqual(cloud.listing(name), [], "it must not push older versions out")

    def test_restart_is_seen_as_a_stop(self):
        name = self.world(backup_hours=0, backup_on_leave=False)
        self.srv.players = 1
        cloud.tick()
        self.srv.inv = "inv2"
        self.srv.players = 0
        cloud.tick()
        self.assertEqual([b["kind"] for b in cloud.listing(name)], ["stop"])

    def test_lost_log_position_is_treated_as_a_possible_death(self):
        name = self.world(hardcore=True, backup_hours=0)
        cloud.tick()
        self.srv.emit("something happened")
        self.srv.bad_cursors.add(load(name)["cursor"])
        cloud.tick()
        self.assertEqual([b["kind"] for b in cloud.listing(name)], ["death"])
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1, "and only once")


class Datapack(unittest.TestCase):
    def test_the_line_the_datapack_prints_is_the_line_the_watcher_looks_for(self):
        s = mcw.validate_settings({"backup_dest": "onedrive"}, True)
        files = mcw.datapack_files(s)
        tick = files["data/locked/function/death_tick.mcfunction"]
        say = tick.splitlines()[0].split(" run say ")[1]
        self.assertRegex(LOG + f"[Steve] {say}", cloud.DEATH)
        self.assertNotRegex(LOG + f"<Steve> {say}", cloud.DEATH)
        self.assertIn("locked:death_setup", files["data/minecraft/tags/function/load.json"])
        self.assertEqual(json.loads(files["data/minecraft/tags/function/tick.json"]),
                         {"values": ["locked:death_tick"]})

    def test_no_death_watch_for_local_backups(self):
        files = mcw.datapack_files(mcw.validate_settings({}, False))
        self.assertNotIn("data/minecraft/tags/function/tick.json", files)


class Safety(Base):
    def test_autosave_is_back_on_after_a_flush_that_never_finishes(self):
        name = self.world()
        self.srv.hang_flush = True
        cloud.FLUSH_TIMEOUT = 0.01
        self.addCleanup(setattr, cloud, "FLUSH_TIMEOUT", 120)
        cloud.sleep = lambda s: self.clk.advance(1)
        with self.assertRaises(RuntimeError):
            cloud.take_copy(name, "manual")
        self.assertTrue(self.srv.autosave)
        self.assertFalse(load(name)["saveoff"])

    def test_autosave_is_retried_until_it_works(self):
        name = self.world()
        self.srv.fail_save_on = 1
        cloud.take_copy(name, "manual")
        self.assertFalse(self.srv.autosave)
        self.assertTrue(load(name)["saveoff"], "the marker must survive")
        cloud.heal(name)
        self.assertTrue(self.srv.autosave)
        self.assertFalse(load(name)["saveoff"])

    def test_a_stopped_world_is_never_written_to(self):
        name = self.world()
        self.srv.active = False
        cloud.take_copy(name, "manual")
        self.assertEqual([w for w in self.srv.writes if w.startswith("save")], [],
                         "writing to the pipe of a stopped world would start it")

    def test_world_without_a_console_is_stopped_for_the_copy(self):
        name = self.world()
        self.srv.no_console = True
        cloud.take_copy(name, "manual")
        stops = [w for w in self.srv.writes if w.startswith("systemctl")]
        self.assertEqual([s.split()[1] for s in stops], ["stop", "start"])
        self.assertEqual(load(name)["internal_stop"], 0)

    def test_nothing_to_back_up_before_the_world_exists(self):
        name = self.world()
        (mcw.BASE / name / "world" / "level.dat").unlink()
        with self.assertRaises(cloud.Nothing):
            cloud.take_copy(name, "manual")
        self.srv.players = 1
        cloud.tick()                                # the timer must not loop or crash
        self.assertIsNone(load(name)["want"])

    def test_failures_back_off_instead_of_hammering(self):
        name = self.world()
        self.fake.down = True
        cloud.take_copy(name, "manual")
        for _ in range(10):
            cloud.tick()
        self.assertEqual(self.fake.puts, 1, "ten passes, one attempt")
        self.clk.advance(31)
        cloud.tick()
        self.assertEqual(self.fake.puts, 2)
        self.clk.advance(61)
        cloud.tick()
        self.assertEqual(self.fake.puts, 3, "the wait doubles each time")
        self.assertGreaterEqual(load(name)["retry_at"] - self.clk(), 100 - 1)

    def test_throttling_waits_as_long_as_onedrive_asks(self):
        name = self.world()
        self.fake.throttle = (1, 600)
        cloud.take_copy(name, "manual")
        cloud.tick()
        self.assertGreaterEqual(load(name)["retry_at"] - self.clk(), 600)
        self.clk.advance(100)
        cloud.tick()
        self.assertEqual(self.fake.puts, 0, "still inside the wait")
        self.clk.advance(600)
        cloud.tick()
        self.assertEqual(len(cloud.listing(name)), 1)

    def test_a_dead_world_leaves_no_state_behind(self):
        name = self.world()
        cloud.take_copy(name, "manual")
        cloud.forget(name)
        self.assertFalse(cloud._sp(name).exists())
        self.assertFalse(cloud.stage_dir(name).exists())


def load(name):
    return cloud.load(name)


if __name__ == "__main__":
    unittest.main()
