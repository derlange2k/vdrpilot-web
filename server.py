#!/usr/bin/env python3
"""VDR Pilot Web: serves the web app and passes its requests on to the VDR plugin vdrpilot.

The plugin rejects requests from web pages on purpose, because any page on the
Internet could otherwise control a VDR in the local network. This server makes sure
that a request comes from its own page before passing it on.

Needs Python 3.9 or later and nothing else. See README.md for the options.
"""

import argparse
import base64
import http.client
import ipaddress
import json
import mimetypes
import os
import queue
import re
import socket
import ssl
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

VERSION = "1.1.0"
PUBLIC = Path(__file__).resolve().parent / "public"
PLUGIN_PORT = 3080

# Only these addresses of the plugin are passed on.
PLUGIN_PATHS = {"api", "live", "recording", "s", "grab.jpg", "stop", "status"}
PRIVATE_NETWORKS = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16",
                    "::1/128", "fc00::/7", "fe80::/10"]
# Names that can't be registered on the Internet, the same as in the plugin.
LOCAL_SUFFIXES = (".local", ".lan", ".home", ".internal", ".intranet", ".localdomain", ".home.arpa", ".fritz.box",
                  ".localhost")
HOST_PATTERN = re.compile(r"[A-Za-z0-9]([A-Za-z0-9._-]{0,252})")

SECURITY_HEADERS = {
    "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; "
                               "worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; "
                               "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}


class Problem(Exception):
    """An error in the same form as those of the plugin."""

    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# --- Settings ----------------------------------------------------------------


class Settings:
    """Address of the VDR, kept in a file only the user of this server can read."""

    DEFAULTS = {"host": "", "port": PLUGIN_PORT, "https": False, "usesLogin": False, "user": "", "password": ""}

    def __init__(self, path, fixed=None):
        self.path, self.fixed, self.lock = path, fixed is not None, threading.Lock()
        self.values = dict(self.DEFAULTS)
        if fixed:
            self.values.update(fixed)
        elif path and path.exists():
            stored = json.loads(path.read_text("utf-8"))
            self.values.update({k: stored[k] for k in self.DEFAULTS if k in stored})

    def get(self):
        with self.lock:
            return dict(self.values)

    def public(self):
        """What a browser may know. The password never leaves this server."""
        values = self.get()
        values["hasPassword"] = bool(values.pop("password"))
        if self.fixed:
            values = {"host": values["host"]}
        return {**values, "fixed": self.fixed, "version": VERSION}

    def change(self, new):
        if self.fixed:
            raise Problem(403, "fixed", "the VDR is set on the command line")
        host, port = new.get("host"), new.get("port")
        if not isinstance(host, str) or not HOST_PATTERN.fullmatch(host):
            raise Problem(400, "bad_host", "this is not a host name or IP address")
        if type(port) is not int or not 0 < port < 65536:
            raise Problem(400, "bad_port", "the port must be between 1 and 65535")
        https = new.get("https") is True
        login = https and new.get("usesLogin") is True
        user = new.get("user") if login else ""
        password = new.get("password") if login else ""
        if login and (not isinstance(user, str) or not user or ":" in user):
            raise Problem(400, "bad_user", "a user is required")
        with self.lock:
            old = self.values
            if login and password is None:
                # Never send a stored password to a different server.
                if (old["host"].lower(), old["port"], old["https"], old["user"]) != (host.lower(), port, True, user):
                    raise Problem(400, "password_required", "enter the password again for this server")
                password = old["password"]
            if not isinstance(password, str):
                raise Problem(400, "bad_password", "the password must be a text")
            values = {"host": host, "port": port, "https": https, "usesLogin": login,
                      "user": user, "password": password}
            self.save(values)
            self.values = values

    def save(self, values):
        if not self.path:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            # mkstemp() creates the file with mode 600.
            handle, name = tempfile.mkstemp(dir=self.path.parent, prefix=".vdrpilot-web-")
            try:
                with os.fdopen(handle, "w", encoding="utf-8") as file:
                    json.dump(values, file, indent=2)
                os.replace(name, self.path)
            except BaseException:
                os.unlink(name)
                raise
        except OSError as error:
            raise Problem(500, "cant_save", f"can't write {self.path}: {error.strerror}") from error


# --- Search for a VDR ----------------------------------------------------------


def own_addresses(client):
    """Addresses whose networks are searched: this server's and the browser's."""
    found = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("192.0.2.1", 9))  # sends nothing, only selects the interface
            found.append(s.getsockname()[0])
    except OSError:
        pass
    found.append(client)
    result = []
    for text in found:
        try:
            address = ipaddress.ip_address(text)
        except ValueError:
            continue
        if address.version == 4 and address.is_private and not address.is_loopback and not address.is_link_local:
            result.append(address)
    return result


def candidates(client):
    hosts = ["127.0.0.1"]
    for address in own_addresses(client):
        network = ipaddress.ip_network(f"{address}/24", strict=False)
        hosts += [str(host) for host in network.hosts() if str(host) not in hosts]
    return hosts


def probe(host, port, timeout=1.5):
    """Asks the plugin for the name and version of the VDR. Other servers are ignored."""
    connection = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        connection.request("GET", "/api/info", headers={"Connection": "close"})
        response = connection.getresponse()
        if response.getheader("Server") != "vdrpilot":
            return None
        found = {"host": host, "port": port}
        if response.status == 403:
            return {**found, "accessDenied": True}
        try:
            info = json.loads(response.read(65536))
            return {**found, "name": info.get("name"), "version": info["vdr"]}
        except (ValueError, KeyError, AttributeError, TypeError):
            return {**found, "needsUpdate": True}
    except (OSError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def discover(client, port):
    """Yields every VDR as soon as it replies."""
    pending, results = queue.Queue(), queue.Queue()
    hosts = candidates(client)
    for host in hosts:
        pending.put(host)
    stop = threading.Event()

    def work():
        while not stop.is_set():
            try:
                host = pending.get_nowait()
            except queue.Empty:
                return
            results.put(probe(host, port))

    for _ in range(min(48, len(hosts))):
        threading.Thread(target=work, daemon=True).start()
    try:
        for _ in hosts:
            if found := results.get():
                yield found
    finally:
        stop.set()


# --- HTTP ----------------------------------------------------------------------


def host_name(value):
    """The name in a Host header, without the port."""
    value = value.strip().lower()
    if value.startswith("["):
        return value[1:].split("]")[0]
    return value.rsplit(":", 1)[0].rstrip(".") if value.count(":") == 1 else value.rstrip(".")


def is_address(name):
    try:
        ipaddress.ip_address(name)
        return True
    except ValueError:
        return False


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version, sys_version = "vdrpilot-web", ""
    timeout = 60  # for idle connections
    scan_lock = threading.Lock()
    # Set by main():
    settings = None
    networks = []
    host_names = set()
    verbose = False

    def log_message(self, format, *args):
        if self.verbose:
            sys.stderr.write(f"{self.client_address[0]} {format % args}\n")

    # MARK: Checks

    def client_ip(self):
        address = ipaddress.ip_address(self.client_address[0].split("%")[0])
        return getattr(address, "ipv4_mapped", None) or address

    def requested_host(self):
        """The host as seen by the browser. Only a proxy on this machine may state it."""
        forwarded = self.headers.get("X-Forwarded-Host")
        if forwarded and self.client_ip().is_loopback:
            return forwarded.split(",")[0].strip().lower()
        return (self.headers.get("Host") or "").strip().lower()

    def check(self, path):
        address = self.client_ip()
        if not any(address in network for network in self.networks):
            raise Problem(403, "not_allowed", "this address is not allowed, see the option --allow")
        # A web page can make its own name point to this server ("DNS rebinding"):
        # Such a page can also send X-Forwarded-Host, so both names have to be known.
        host = self.requested_host()
        for name in (host_name((self.headers.get("Host") or "").strip().lower()), host_name(host)):
            if not (not name or "." not in name or is_address(name)
                    or name.endswith(LOCAL_SUFFIXES) or name in self.host_names):
                raise Problem(403, "unknown_host", f"start the server with --host {name} to use this name")
        # Requests from other web pages. Playing streams is harmless and needed for AirPlay.
        origin = self.headers.get("Origin")
        if origin is not None and urlsplit(origin).netloc.lower() != host:
            raise Problem(403, "foreign_page", "other web pages must not control VDR")
        if (self.headers.get("Sec-Fetch-Site") in ("cross-site", "same-site")
                and self.headers.get("Sec-Fetch-Mode") != "navigate" and path[:1] != ["s"]):
            raise Problem(403, "foreign_page", "other web pages must not control VDR")

    # MARK: Requests

    def do_GET(self):
        self.handle_request()

    do_HEAD = do_POST = do_DELETE = do_GET

    def handle_request(self):
        self.started = False
        try:
            target = urlsplit(self.path)
            path = [part for part in target.path.split("/") if part]
            body = self.read_body()
            self.check(path)
            if path[:1] == ["_web"]:
                self.own_api(path[1:], target.query, body)
            elif path and path[0] in PLUGIN_PATHS:
                self.pass_on(path, target.query)
            elif self.command in ("GET", "HEAD"):
                self.static(path)
            else:
                raise Problem(405, "method", "this method is not supported")
        except Problem as problem:
            if self.started:
                self.close_connection = True
            else:
                self.reply_json(problem.status, {"error": problem.code, "message": problem.message})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True

    def read_body(self):
        if "Transfer-Encoding" in self.headers:
            self.close_connection = True
            raise Problem(411, "length", "a Content-Length is required")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if not 0 <= length <= 8192:
            self.close_connection = True
            raise Problem(413, "too_long", "the request is too long")
        return self.rfile.read(length) if length else b""

    def begin(self, status, headers):
        self.started = True
        self.send_response(status)
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()

    def reply(self, status, data, headers):
        self.begin(status, {**headers, "Content-Length": str(len(data))})
        if self.command != "HEAD":
            self.wfile.write(data)

    def reply_json(self, status, value):
        self.reply(status, json.dumps(value).encode(),
                   {"Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"})

    # MARK: Own functions

    def own_api(self, path, query, body):
        if path == ["config"] and self.command in ("GET", "HEAD"):
            return self.reply_json(200, self.settings.public())
        if path == ["config"] and self.command == "POST":
            try:
                value = json.loads(body)
            except ValueError:
                value = None
            if not isinstance(value, dict):
                raise Problem(400, "bad_json", "a JSON object is required")
            self.settings.change(value)
            return self.reply_json(200, self.settings.public())
        if path == ["discover"] and self.command == "GET":
            return self.search(query)
        raise Problem(404, "not_found", "there is nothing at this address")

    def search(self, query):
        if self.settings.fixed:
            raise Problem(403, "fixed", "the VDR is set on the command line")
        text = parse_qs(query).get("port", [str(PLUGIN_PORT)])[0]
        if not (text.isascii() and text.isdigit() and 0 < int(text) < 65536):
            raise Problem(400, "bad_port", "the port must be between 1 and 65535")
        if not self.scan_lock.acquire(blocking=False):
            raise Problem(503, "busy", "a search is already running")
        try:
            # One line per VDR. The end of the connection is the end of the list.
            self.close_connection = True
            self.begin(200, {"Content-Type": "application/x-ndjson", "Cache-Control": "no-store",
                             "Connection": "close", "X-Accel-Buffering": "no"})
            for found in discover(str(self.client_ip()), int(text)):
                self.wfile.write(json.dumps(found).encode() + b"\n")
                self.wfile.flush()
        finally:
            self.scan_lock.release()

    def static(self, path):
        file = (PUBLIC / Path(*[unquote(part) for part in path])) if path else PUBLIC / "index.html"
        try:
            file = file.resolve(strict=True)
            if PUBLIC not in file.parents or not file.is_file():
                raise FileNotFoundError
            data, tag = file.read_bytes(), f'"{file.stat().st_mtime_ns:x}-{file.stat().st_size:x}"'
        except (OSError, ValueError):
            raise Problem(404, "not_found", "there is nothing at this address") from None
        headers = {**SECURITY_HEADERS, "Cache-Control": "no-cache", "ETag": tag}
        if self.headers.get("If-None-Match") == tag:
            return self.begin(304, headers)
        kind = mimetypes.guess_type(file.name)[0] or "application/octet-stream"
        if kind.startswith("text/") or kind in ("application/json", "application/manifest+json"):
            kind += "; charset=utf-8"
        self.reply(200, data, {**headers, "Content-Type": kind})

    # MARK: Plugin

    def pass_on(self, path, query):
        vdr = self.settings.get()
        if not vdr["host"]:
            raise Problem(503, "not_configured", "no VDR has been set up")
        target = "/" + "/".join(path) + (f"?{query}" if query else "")
        if not target.isascii() or not target.isprintable():
            raise Problem(400, "bad_address", "this address is not valid")
        # Encrypted channels may take up to a minute to start.
        timeout = 100 if path[0] in ("live", "recording", "s") else 30
        if vdr["https"]:
            connection = http.client.HTTPSConnection(vdr["host"], vdr["port"], timeout=timeout,
                                                     context=ssl.create_default_context())
        else:
            connection = http.client.HTTPConnection(vdr["host"], vdr["port"], timeout=timeout)
        headers = {"Accept-Encoding": "identity", "Connection": "close", "User-Agent": "vdrpilot-web"}
        if vdr["usesLogin"]:
            login = f"{vdr['user']}:{vdr['password']}".encode()
            headers["Authorization"] = "Basic " + base64.b64encode(login).decode()
        try:
            try:
                connection.request(self.command, target, headers=headers)
                response = connection.getresponse()
            except ssl.SSLError as error:
                raise Problem(502, "tls", str(error)) from error
            except TimeoutError as error:
                raise Problem(504, "timeout", "VDR doesn't reply") from error
            except (OSError, http.client.HTTPException) as error:
                raise Problem(502, "unreachable", str(error) or "VDR can't be reached") from error
            if response.status == 401:  # not to be passed on, or the browser would ask for a password
                raise Problem(502, "wrong_login" if vdr["usesLogin"] else "login_required",
                              "the reverse proxy requires a valid login")
            self.copy(response)
        finally:
            connection.close()

    def copy(self, response):
        headers = {"X-Content-Type-Options": "nosniff"}
        for name in ("Content-Type", "Cache-Control", "Content-Length", "X-Position"):
            if value := response.getheader(name):
                headers[name] = value
        if "Content-Length" not in headers:
            headers["Connection"] = "close"
            self.close_connection = True
        self.begin(response.status, headers)
        if self.command == "HEAD":
            return
        try:
            while data := response.read(65536):
                self.wfile.write(data)
        except http.client.HTTPException:
            self.close_connection = True


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            super().handle_error(request, client_address)


# --- Start -----------------------------------------------------------------------


def parse_vdr(text):
    """http://vdr:3080 or https://user:password@vdr.example.com"""
    url = urlsplit(text if "://" in text else "http://" + text)
    if url.scheme not in ("http", "https") or not url.hostname or url.path not in ("", "/"):
        raise argparse.ArgumentTypeError("use an address like http://vdr:3080")
    https = url.scheme == "https"
    if url.username and not https:
        raise argparse.ArgumentTypeError("a login is only possible with https")
    return {"host": url.hostname, "port": url.port or (443 if https else PLUGIN_PORT), "https": https,
            "usesLogin": bool(url.username), "user": unquote(url.username or ""), "password": unquote(url.password or "")}


def default_config():
    if state := os.environ.get("STATE_DIRECTORY"):  # set by systemd
        return Path(state) / "config.json"
    base = os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config"
    return Path(base) / "vdrpilot-web" / "config.json"


def main():
    parser = argparse.ArgumentParser(description="Web app for the VDR plugin vdrpilot")
    parser.add_argument("--bind", default="0.0.0.0", help="address to listen on (default: all IPv4 addresses)")
    parser.add_argument("--port", type=int, default=8080, help="port to listen on (default: 8080)")
    parser.add_argument("--vdr", type=parse_vdr, default=os.environ.get("VDRPILOT_VDR"), metavar="URL",
                        help="address of the plugin, e.g. http://vdr:3080; can't be changed in the app then")
    parser.add_argument("--config", type=Path, default=None, help="file for the settings made in the app")
    parser.add_argument("--allow", action="append", metavar="NETWORK", type=ipaddress.ip_network,
                        help="who may use this server, e.g. 192.168.1.0/24 (default: private networks)")
    parser.add_argument("--host", action="append", default=[], metavar="NAME",
                        help="additional host name this server is reached by")
    parser.add_argument("--verbose", action="store_true", help="log every request")
    options = parser.parse_args()

    try:
        Handler.settings = Settings(options.config or default_config(), options.vdr)
    except (OSError, ValueError) as error:
        parser.error(f"can't read the settings: {error}")
    Handler.networks = options.allow or [ipaddress.ip_network(n) for n in PRIVATE_NETWORKS]
    Handler.host_names = {name.lower() for name in options.host}
    Handler.verbose = options.verbose
    mimetypes.add_type("text/javascript", ".js")
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    Server.address_family = socket.AF_INET6 if ":" in options.bind else socket.AF_INET
    with Server((options.bind, options.port), Handler) as server:
        print(f"VDR Pilot Web {VERSION}: http://{socket.gethostname()}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
