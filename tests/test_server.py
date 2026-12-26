"""Tests of server.py: python3 -m unittest discover -s tests"""

import http.client
import ipaddress
import json
import stat
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / "tests")]

import mock_vdr  # noqa: E402
import server  # noqa: E402


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.vdr = mock_vdr.serve()
        self.addCleanup(self.stop, self.vdr)
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.config = Path(self.folder.name) / "sub" / "config.json"
        self.start(server.Settings(self.config))

    @staticmethod
    def stop(running):
        running.shutdown()
        running.server_close()

    def start(self, settings, networks=("127.0.0.0/8",)):
        handler = type("TestHandler", (server.Handler,), {
            "settings": settings, "networks": [ipaddress.ip_network(n) for n in networks], "host_names": {"tv.example.com"}})
        running = server.Server(("127.0.0.1", 0), handler)
        threading.Thread(target=running.serve_forever, args=(0.05,), daemon=True).start()
        self.addCleanup(self.stop, running)
        self.port = running.server_port
        self.host = f"127.0.0.1:{self.port}"

    def ask(self, method, path, body=None, **headers):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {name.replace("_", "-"): value for name, value in headers.items()}
        connection.request(method, path, json.dumps(body) if body is not None else None, headers)
        reply = connection.getresponse()
        data = reply.read()
        connection.close()
        self.headers = reply.headers
        try:
            return reply.status, json.loads(data)
        except ValueError:
            return reply.status, data

    def code(self, *args, **headers):
        status, reply = self.ask(*args, **headers)
        return status, reply.get("error") if isinstance(reply, dict) else None

    def configure(self, **changes):
        return self.ask("POST", "/_web/config", {"host": "127.0.0.1", "port": self.vdr.server_port, "https": False, **changes})

    # Static files

    def test_static_files(self):
        status, page = self.ask("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"VDR Pilot", page)
        self.assertIn("frame-ancestors 'none'", self.headers["Content-Security-Policy"])
        tag = self.headers["ETag"]
        self.assertEqual(self.ask("GET", "/", If_None_Match=tag)[0], 304)
        self.assertEqual(self.ask("GET", "/js/app.js")[0], 200)
        self.assertIn("javascript", self.headers["Content-Type"])

    def test_no_files_outside(self):
        for path in ("/../server.py", "/..%2fserver.py", "/%2e%2e/server.py", "/js/..%2f..%2fserver.py", "/%2fetc%2fpasswd", "/js", "/a%00b"):
            self.assertEqual(self.ask("GET", path)[0], 404, path)
        self.assertEqual(self.code("POST", "/"), (405, "method"))

    # Requests to the plugin

    def test_picture_position(self):
        self.configure()
        self.assertEqual(self.ask("GET", "/recording/1/picture.jpg?width=640")[0], 200)
        self.assertEqual(self.headers["X-Position"], "1800000")

    def test_change_timer(self):
        self.configure()
        timer = self.ask("GET", "/api/timers")[1]["timers"][1]
        change = f"/api/timers/2?start={timer['start']}&title=Neuer%20Ordner~A%2BB&newStart={timer['start']}&newStop={timer['stop'] + 60}"
        self.assertEqual(self.ask("POST", change)[0], 200)
        changed = self.ask("GET", "/api/timers")[1]["timers"][1]
        self.assertEqual((changed["title"], changed["stop"]), ("Neuer Ordner~A+B", timer["stop"] + 60))

    def test_pass_on(self):
        self.assertEqual(self.code("GET", "/api/info"), (503, "not_configured"))
        self.configure()
        status, info = self.ask("GET", "/api/info")
        self.assertEqual((status, info["name"]), (200, "test"))
        # The plugin rejects any Origin, so it must not get ours.
        self.assertEqual(self.ask("POST", "/api/key/Channel%2B", Origin=f"http://{self.host}")[0], 200)
        self.assertIn("POST /api/key/Channel%2B", self.vdr.RequestHandlerClass.vdr.log)
        self.assertEqual(self.code("DELETE", "/api/timers/7?start=1", Origin=f"http://{self.host}"), (404, "unknown_timer"))
        self.assertEqual(self.ask("GET", "/grab.jpg")[1][:2], b"\xff\xd8")
        self.assertEqual(self.ask("GET", "/_log")[0], 404)

    def test_foreign_pages(self):
        self.configure()
        for headers in ({"Origin": "https://evil.example"}, {"Origin": "null"}, {"Origin": f"http://127.0.0.1:{self.port + 1}"},
                        {"Sec_Fetch_Site": "cross-site", "Sec_Fetch_Mode": "no-cors"}, {"X_Forwarded_Host": "tv.example.com", "Origin": "http://b.example"}):
            self.assertEqual(self.code("POST", "/api/key/Power", **headers), (403, "foreign_page"), headers)
        self.assertEqual(self.code("GET", "/stop", Sec_Fetch_Site="cross-site", Sec_Fetch_Mode="no-cors"), (403, "foreign_page"))
        self.assertFalse([line for line in self.vdr.RequestHandlerClass.vdr.log if "Power" in line or "stop" in line])

    def test_host_names(self):
        for host, status in (("vdr", 200), ("vdr:8080", 200), ("vdr.fritz.box", 200), ("tv.example.com", 200),
                             ("192.168.1.2:8080", 200), ("[::1]:8080", 200), ("evil.example", 403), ("local.evil.example:80", 403)):
            self.assertEqual(self.ask("GET", "/", Host=host)[0], status, host)
        # Behind a reverse proxy on the same machine
        proxy = {"X_Forwarded_Host": "tv.example.com", "Origin": "https://tv.example.com"}
        self.assertEqual(self.ask("GET", "/", **proxy)[0], 200)
        self.assertEqual(self.ask("GET", "/", Host="tv.example.com", **proxy)[0], 200)
        # A page that made its own name point to this server
        for forwarded in ("evil.example", "localhost", "tv.example.com"):
            self.assertEqual(self.code("GET", "/", Host="evil.example", X_Forwarded_Host=forwarded), (403, "unknown_host"))
        self.assertEqual(self.code("GET", "/", X_Forwarded_Host="evil.example"), (403, "unknown_host"))

    def test_networks(self):
        self.start(server.Settings(None), networks=("192.0.2.0/24",))
        self.assertEqual(self.code("GET", "/"), (403, "not_allowed"))

    def test_long_requests(self):
        self.assertEqual(self.code("POST", "/_web/config", {"host": "a" * 9000}), (413, "too_long"))
        self.assertEqual(self.ask("GET", "/", Content_Length="-1")[0], 413)

    # Settings

    def test_settings(self):
        self.assertEqual(self.ask("GET", "/_web/config")[1]["host"], "")
        status, reply = self.configure(https=True, usesLogin=True, user="vdr", password="secret")
        self.assertEqual((status, reply["hasPassword"]), (200, True))
        self.assertNotIn("password", reply)
        self.assertNotIn("secret", json.dumps(self.ask("GET", "/_web/config")[1]))
        self.assertEqual(stat.S_IMODE(self.config.stat().st_mode), 0o600)
        self.assertEqual(json.loads(self.config.read_text())["password"], "secret")
        # The stored password is kept for the same server only.
        self.assertEqual(self.configure(https=True, usesLogin=True, user="vdr")[0], 200)
        self.assertEqual(json.loads(self.config.read_text())["password"], "secret")
        self.assertEqual(self.configure(https=True, usesLogin=True, user="vdr", host="evil.example")[1]["error"], "password_required")
        self.assertEqual(self.configure(https=True, usesLogin=True, user="vdr", port=444)[1]["error"], "password_required")
        # Without a login no password remains.
        self.configure()
        self.assertEqual(json.loads(self.config.read_text())["password"], "")
        self.assertEqual(server.Settings(self.config).get()["host"], "127.0.0.1")

    def test_bad_settings(self):
        for changes in ({"host": ""}, {"host": "a/b"}, {"host": "a b"}, {"host": "a\r\nb"}, {"host": None}, {"host": "u@h"}, {"port": 0},
                        {"port": 70000}, {"port": "80"}, {"port": True}, {"https": True, "usesLogin": True},
                        {"https": True, "usesLogin": True, "user": "a:b", "password": ""}, {"https": True, "usesLogin": True, "user": "a", "password": 1}):
            self.assertEqual(self.configure(**changes)[0], 400, changes)
        self.assertEqual(self.ask("POST", "/_web/config", [1])[0], 400)
        self.assertEqual(self.ask("POST", "/_web/config", {}, Origin="https://evil.example")[0], 403)

    def test_fixed(self):
        fixed = server.parse_vdr(f"http://127.0.0.1:{self.vdr.server_port}")
        self.start(server.Settings(None, fixed))
        self.assertEqual(self.ask("GET", "/api/info")[0], 200)
        self.assertEqual(self.ask("GET", "/_web/config")[1], {"host": "127.0.0.1", "fixed": True, "version": server.VERSION})
        self.assertEqual(self.configure()[0], 403)
        self.assertEqual(self.ask("GET", "/_web/discover")[0], 403)

    def test_login(self):
        proxy = mock_vdr.serve(login="vdr:püss")
        self.addCleanup(self.stop, proxy)
        settings = server.Settings(None)
        self.start(settings)
        settings.values.update(host="127.0.0.1", port=proxy.server_port)
        self.assertEqual(self.code("GET", "/api/info"), (502, "login_required"))
        self.assertNotIn("WWW-Authenticate", self.headers)  # the browser must not ask for a password
        settings.values.update(usesLogin=True, user="vdr", password="wrong")
        self.assertEqual(self.code("GET", "/api/info"), (502, "wrong_login"))
        settings.values.update(password="püss")
        self.assertEqual(self.ask("GET", "/api/info")[0], 200)

    def test_connection_problems(self):
        self.configure(port=1)
        self.assertEqual(self.code("GET", "/api/info"), (502, "unreachable"))
        self.configure(https=True)  # the mock only speaks HTTP
        self.assertEqual(self.code("GET", "/api/info"), (502, "tls"))

    # Search

    def test_discover(self):
        found = server.probe("127.0.0.1", self.vdr.server_port)
        self.assertEqual((found["name"], found["version"]), ("test", "2.6.0"))
        self.assertIsNone(server.probe("127.0.0.1", self.port))  # another web server
        self.assertIsNone(server.probe("127.0.0.1", 1))
        original, server.candidates = server.candidates, lambda client: ["127.0.0.1"]
        self.addCleanup(setattr, server, "candidates", original)
        status, reply = self.ask("GET", f"/_web/discover?port={self.vdr.server_port}")
        self.assertEqual((status, reply["name"]), (200, "test"))
        self.assertEqual(self.ask("GET", "/_web/discover?port=x")[0], 400)

    def test_vdr_option(self):
        self.assertEqual(server.parse_vdr("vdr")["port"], 3080)
        self.assertEqual(server.parse_vdr("https://a:b%40c@vdr.example.com"), {
            "host": "vdr.example.com", "port": 443, "https": True, "usesLogin": True, "user": "a", "password": "b@c"})
        for text in ("http://a:b@vdr", "ftp://vdr", "http://vdr/path"):
            with self.assertRaises(Exception, msg=text):
                server.parse_vdr(text)

    # Texts

    def test_translations(self):
        texts = {file.stem: json.loads(file.read_text("utf-8")) for file in (ROOT / "public" / "locales").glob("*.json")}
        self.assertEqual(set(texts), {"en", "es", "fr", "it"})
        for language, translated in texts.items():
            self.assertEqual(set(translated), set(texts["en"]), language)
            for key, text in translated.items():
                self.assertEqual(key.count("%@"), text.count("%@"), (language, key))


if __name__ == "__main__":
    unittest.main()
