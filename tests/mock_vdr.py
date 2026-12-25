#!/usr/bin/env python3
"""Imitates the VDR plugin vdrpilot with sample data, to try the web app without a VDR.

    python3 tests/mock_vdr.py --port 3999
    python3 server.py --vdr http://127.0.0.1:3999

Streams need a directory with one second long MPEG-TS segments named v-000001.ts and
so on (--media). Like the plugin it rejects requests that contain an "Origin" header.
"""

import argparse
import base64
import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

NAMES = ["Das Erste HD", "ZDF HD", "WDR HD Köln", "arte HD", "3sat HD", "KiKA HD", "Bayern 1", "ONE HD", "tagesschau24 HD",
         "phoenix HD", "NDR FS HH HD", "SWR BW HD", "Kein EPG TV", "Verschlüsselt TV"]
TITLES = ["Tagesschau", "heute-journal <b>&amp;", "Lokalzeit aus Köln", "Mit offenen Karten ♥", "Kulturzeit",
          "Die Sendung mit der Maus und noch ein sehr langer Titel, der niemals in drei Zeilen passen wird",
          "Bayern 1 am Abend", "Sturm der Liebe", "tagesschau24", "phoenix vor ort", "Hamburg Journal", "Landesschau"]
# 1 x 1 pixel, grey
JPEG = base64.b64decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw"
                        "8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=")


class Vdr:
    """The state of the pretended VDR."""

    def __init__(self, media=None, picture=None, login=None):
        now = int(time.time())
        self.media, self.login = media, login
        self.picture = picture.read_bytes() if picture else JPEG
        self.lock = threading.Lock()
        self.channels = [{"number": n + 1, "id": f"S19.2E-1-1019-{10301 + n}", "name": name, "provider": "ARD",
                          "source": "S19.2E", **({"radio": True} if name == "Bayern 1" else {})}
                         for n, name in enumerate(NAMES)]
        self.current = self.channels[0]
        self.base = now - now % 1800
        self.timers = {}
        evening = now - now % 86400 - 3600 * 5
        self.recordings = {r["id"]: r for r in [
            {"id": 1, "name": "Tatort~Das Wunder von Wolbeck", "start": evening, "duration": 5400, "new": True, "width": 1280, "height": 720},
            {"id": 2, "name": "Dokumentationen~%Die Story im Ersten", "start": evening - 90000, "duration": 2700, "width": 3840, "height": 2160},
            {"id": 3, "name": "Tagesschau", "start": evening - 180000, "duration": 24, "errors": True, "width": 720, "height": 576},
            {"id": 4, "name": "@Äpfel und Birnen~%Folge 10", "start": evening - 40000000, "duration": 1500, "new": True, "errors": True, "width": 1920, "height": 1080},
            {"id": 5, "name": "Radionacht", "start": evening - 270000, "duration": 7200},
        ]}
        self.scans = 1
        self.sessions = {}
        self.log = []

    def events(self, channel, descriptions=False):
        if channel["name"] == "Kein EPG TV":
            return []
        n = channel["number"] - 1
        result, start = [], self.base - 600 * (n % 3)
        for i in range(60):
            duration = 1800 + 900 * ((i + n) % 4)
            event = {"id": 1000 * (n + 1) + i, "start": start, "duration": duration, "title": TITLES[(n + i) % len(TITLES)]}
            if i % 2 == 0:
                event["shortText"] = f"Folge {i + 1}"
            if descriptions:
                event["description"] = "Ein rätselhafter Fall.\n" * 5
            result.append(event)
            start += duration
        return result

    def at(self, when):
        return [{"channel": c["id"], "event": e} for c in self.channels for e in self.events(c)
                if e["start"] <= when < e["start"] + e["duration"]]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    vdr = None

    def log_message(self, *args):
        pass

    def version_string(self):
        return "vdrpilot"

    def send(self, value, status=200, kind="application/json"):
        data = value if isinstance(value, bytes) else (value if isinstance(value, str) else json.dumps(value)).encode()
        self.send_response(status)
        for name, text in {"Content-Type": kind, "Content-Length": str(len(data)), "Cache-Control": "no-store"}.items():
            self.send_header(name, text)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def error(self, status, code, message="message"):
        self.send({"error": code, "message": message}, status)

    def do_GET(self):
        url = urlsplit(self.path)
        path = [unquote(p) for p in url.path.split("/") if p]
        args = {k: v[0] for k, v in parse_qs(url.query).items()}
        vdr = self.vdr
        with vdr.lock:
            vdr.log.append(f"{self.command} {self.path}")
        if "Origin" in self.headers:
            return self.error(403, "web_page", "web pages must not control VDR")
        if vdr.login and self.headers.get("Authorization") != "Basic " + base64.b64encode(vdr.login.encode()).decode():
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="VDR"')
            self.send_header("Content-Length", "0")
            return self.end_headers()
        if path == ["_log"]:
            return self.send(vdr.log)
        if path[:1] == ["api"]:
            return self.api(path[1:], args)
        if path == ["grab.jpg"] or (path[:1] == ["recording"] and path[2:] == ["picture.jpg"]):
            return self.send(vdr.picture, kind="image/jpeg")
        if path == ["stop"]:
            vdr.sessions = {k: s for k, s in vdr.sessions.items() if s["client"] != args.get("client")}
            return self.send({})
        if path == ["status"]:
            return self.send({"sessions": len(vdr.sessions)})
        if len(path) == 3 and path[0] in ("live", "recording") and path[2] == "index.m3u8":
            return self.open(path, args)
        if path[:1] == ["s"]:
            return self.stream(path)
        self.error(404, "not_found")

    do_HEAD = do_POST = do_DELETE = do_GET

    # MARK: /api

    def api(self, path, args):
        vdr, get, post, delete = self.vdr, self.command == "GET", self.command == "POST", self.command == "DELETE"
        channel = next((c for c in vdr.channels if path[1:2] == [c["id"]]), None)
        number = int(path[1]) if len(path) > 1 and path[1].isdigit() else 0
        if get and path == ["info"]:
            return self.send({"api": 1, "plugin": "0.8.0", "vdr": "2.6.0", "name": "test", "channel": vdr.current})
        if get and path == ["channels"]:
            return self.send({"channels": vdr.channels})
        if get and path == ["epg", "now"]:
            return self.send({"events": vdr.at(time.time())})
        if get and path[:2] == ["epg", "at"]:
            return self.send({"events": vdr.at(int(path[2]))})
        if get and path[:1] == ["epg"]:
            return self.send({"events": vdr.events(channel, True)}) if channel else self.error(404, "unknown_channel")
        if path == ["timers"] and get:
            return self.send({"timers": list(vdr.timers.values())})
        if path == ["timers"] and post:
            if args["title"] == "Sturm der Liebe":
                return self.error(400, "bad_timer", "VDR doesn't accept this timer")
            new = max(vdr.timers, default=0) + 1
            vdr.timers[new] = {"id": new, "channel": args["channel"], "title": args["title"], "active": True,
                               "start": int(args["start"]), "stop": int(args["stop"])}
            return self.send({"id": new})
        if path[:1] == ["timers"] and delete:
            if number not in vdr.timers:
                return self.error(404, "unknown_timer")
            if str(vdr.timers[number]["start"]) != args.get("start"):
                return self.error(409, "changed")
            del vdr.timers[number]
            return self.send({})
        if path == ["recordings"] and get:
            vdr.scans -= 1
            return self.send({"recordings": list(vdr.recordings.values()), **({"scanning": True} if vdr.scans >= 0 else {})})
        if path[:1] == ["recordings"]:
            recording = vdr.recordings.get(number)
            if not recording:
                return self.error(404, "unknown_recording")
            if get:
                return self.send({**recording, "channelName": "Das Erste HD", "title": "Titel", "shortText": "Kurztext",
                                  "description": "Kommissar Thiel ermittelt.\nEin Fall, der Münster in Atem hält."})
            if str(recording["start"]) != args.get("start"):
                return self.error(409, "changed")
            if post and path[2:] == ["play"]:
                return self.send({})
            if delete:
                if number == 5:
                    return self.error(409, "in_use_replay")
                del vdr.recordings[number]
                return self.send({})
        if path[:1] == ["key"] and post:
            return self.send({})
        if path[:1] == ["channel"] and post and channel:
            vdr.current = channel
            return self.send(channel)
        self.error(404, "not_found")

    # MARK: Streams

    def open(self, path, args):
        vdr = self.vdr
        if path[0] == "live" and path[1] == vdr.channels[-1]["id"]:
            time.sleep(1)
            return self.error(504, "no_signal", "the channel is encrypted")
        if not vdr.media:
            return self.error(503, "no_tuner", "no free tuner")
        client = args.get("client")
        vdr.sessions = {k: s for k, s in vdr.sessions.items() if s["client"] != client}
        name = f"{len(vdr.log):032x}"
        vdr.sessions[name] = {"client": client, "start": time.time(), "recording": path[0] == "recording"}
        self.master(f"../../s/{name}/")

    def master(self, prefix):
        self.send("#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n"
                  f'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES,AUTOSELECT=YES,CHANNELS="2",URI="{prefix}a0.m3u8"\n'
                  f'#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Audiodeskription",LANGUAGE="de",DEFAULT=NO,AUTOSELECT=YES,CHANNELS="2",URI="{prefix}a1.m3u8"\n'
                  '#EXT-X-STREAM-INF:BANDWIDTH=1700000,CODECS="avc1.4d401e,mp4a.40.2",RESOLUTION=640x360,FRAME-RATE=25,AUDIO="audio"\n'
                  f"{prefix}v0.m3u8\n", kind="application/vnd.apple.mpegurl")

    def stream(self, path):
        session = self.vdr.sessions.get(path[1])
        if not session:
            return self.error(404, "session_ended", "this stream has ended, open the channel again")
        if path[2:] == ["index.m3u8"]:
            return self.master("")
        files = sorted(self.vdr.media.glob("v-*.ts"))
        if len(path) == 4 and (match := re.fullmatch(r"(\d+)\.ts", path[3])):
            return self.send(files[int(match[1]) % len(files)].read_bytes(), kind="video/mp2t")
        name = path[2].removesuffix(".m3u8")
        text = "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-TARGETDURATION:1\n"
        if session["recording"]:
            numbers, end = range(len(files)), "#EXT-X-ENDLIST\n"
            text += "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n"
        else:
            last = int(time.time() - session["start"]) + 6
            first = max(0, last - 10)
            numbers, end = range(first, last), ""
            text += f"#EXT-X-MEDIA-SEQUENCE:{first}\n#EXT-X-DISCONTINUITY-SEQUENCE:{max(0, first - 1) // len(files)}\n"
        for n in numbers:
            text += ("#EXT-X-DISCONTINUITY\n" if n and n % len(files) == 0 else "") + f"#EXTINF:1.0,\n{name}/{n}.ts\n"
        self.send(text + end, kind="application/vnd.apple.mpegurl")


def serve(port=0, **options):
    """Starts the server in the background and returns it."""
    handler = type("MockHandler", (Handler,), {"vdr": Vdr(**options)})
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True).start()
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--port", type=int, default=3999)
    parser.add_argument("--media", type=Path)
    parser.add_argument("--picture", type=Path)
    parser.add_argument("--login", help="require user:password, like a reverse proxy")
    options = parser.parse_args()
    serve(options.port, media=options.media, picture=options.picture, login=options.login)
    print(f"http://127.0.0.1:{options.port}/", flush=True)
    threading.Event().wait()
