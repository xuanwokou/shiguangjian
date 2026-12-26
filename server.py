"""Local, single-user calendar. Run with python server.py --open."""

import argparse
import http.client
import json
import mimetypes
import os
import re
import sqlite3
import threading
import webbrowser
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import reminders

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / "public"
BEIJING = timezone(timedelta(hours=8))
EMAIL = re.compile(r"[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@"
                   r"(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}")


class Problem(Exception):
    def __init__(self, message, code=400):
        self.message, self.code = message, code


def initialize(path):
    with closing(sqlite3.connect(path)) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS events(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                start_at INTEGER NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                email TEXT NOT NULL DEFAULT '',
                sent_at INTEGER,
                attempts INTEGER NOT NULL DEFAULT 0,
                retry_at INTEGER NOT NULL DEFAULT 0,
                revision INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX IF NOT EXISTS by_date ON events(start_at);
            CREATE TABLE IF NOT EXISTS preferences(
                name TEXT PRIMARY KEY, value TEXT NOT NULL
            );
        """)


def field(data, name, length):
    value = data.get(name, "")
    if not isinstance(value, str) or len(value) > length or "\0" in value:
        raise Problem("请检查输入内容及长度")
    try:
        value.encode()
    except UnicodeError:
        raise Problem("输入内容包含无效字符") from None
    return value.strip()


def recipient(data):
    email = field(data, "email", 254)
    if email and (not EMAIL.fullmatch(email) or len(email.split("@")[0]) > 64):
        raise Problem("请填写一个有效的收件邮箱")
    return email


def parse_event(data):
    title = field(data, "title", 100)
    if not title or len(title.splitlines()) != 1:
        raise Problem("请输入日程标题")
    try:
        raw = field(data, "start", 16)
        start = datetime.strptime(raw, "%Y-%m-%dT%H:%M")
        if not 1901 <= start.year <= 2100 or start.isoformat(timespec="minutes") != raw:
            raise ValueError
    except ValueError:
        raise Problem("请选择 1901 至 2100 年间的有效日期和时间") from None
    return title, int(start.replace(tzinfo=BEIJING).timestamp()), field(data, "note", 2000), recipient(data)


def snapshot(db):
    rows = db.execute("""SELECT id, title, start_at, note, email, sent_at, attempts, revision
                        FROM events ORDER BY start_at, id""")
    default = db.execute("SELECT value FROM preferences WHERE name = 'recipient'").fetchone()
    return {"events": [dict(e) for e in rows], "email": default[0] if default else "",
            "mail": reminders.mail_info()}


def change_event(db, method, event_id, data):
    if method == "POST" and event_id is None:
        db.execute("INSERT INTO events(title, start_at, note, email) VALUES(?, ?, ?, ?)", parse_event(data))
        return
    if not event_id or method not in ("DELETE", "PUT"):
        raise Problem("不支持的操作", 405)
    event = db.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
    if not event:
        raise Problem("这条日程已被删除，请刷新页面", 404)
    if type(data.get("revision")) is not int or event["revision"] != data["revision"]:
        raise Problem("其他页面已修改此日程，请刷新后再试", 409)
    if method == "DELETE":
        db.execute("DELETE FROM events WHERE id = ?", (event_id,))
        return
    values = parse_event(data)
    if (event["start_at"], event["email"]) != (values[1], values[3]):
        db.execute("UPDATE events SET sent_at = NULL, attempts = 0, retry_at = 0 WHERE id = ?", (event_id,))
    db.execute("""UPDATE events SET title = ?, start_at = ?, note = ?, email = ?,
                  revision = revision + 1 WHERE id = ?""", (*values, event_id))


class CalendarServer(ThreadingHTTPServer):
    # On Windows SO_REUSEADDR allows two live servers to share one port.
    allow_reuse_address = os.name != "nt"

    def __init__(self, port, storage):
        super().__init__(("127.0.0.1", port), Handler)
        self.db = str(storage / "calendar.sqlite3")
        self.mail_path = str(storage / "smtp.dat")
        self.wake = threading.Event()
        self.settings_lock = threading.Lock()
        storage.mkdir(exist_ok=True, parents=True, mode=0o700)
        initialize(self.db)
        reminders.load_settings(self.mail_path)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, result, mime=None):
        if mime is None:
            result = json.dumps(result, ensure_ascii=False).encode()
            mime = "application/json; charset=utf-8"
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(result)))
        self.send_header("Cache-Control", "private, max-age=86400" if mime.startswith("image/") else "no-store")
        self.send_header("Content-Security-Policy", "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        self.wfile.write(result)

    def body(self):
        if self.headers.get_content_type() != "application/json":
            raise Problem("需要 JSON 数据", 415)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 32768:
                raise Problem("请求大小无效", 413)
            data = json.loads(self.rfile.read(size).decode())
            if not isinstance(data, dict):
                raise ValueError
            return data
        except (ValueError, RecursionError):
            raise Problem("请求内容有误") from None

    def handle_request(self):
        host = self.headers.get("Host")
        if host not in (f"127.0.0.1:{self.server.server_port}", f"localhost:{self.server.server_port}"):
            raise Problem("仅限本机访问", 403)
        if self.headers.get("Origin", f"http://{host}") != f"http://{host}":
            raise Problem("拒绝跨站请求", 403)
        route = urlsplit(self.path).path
        if self.command == "GET" and not route.startswith("/api/"):
            filename = "index.html" if route == "/" else route[1:]
            if not re.fullmatch(r"[a-z0-9_-]+\.(?:html|css|js|svg|png|json)", filename) or not (PUBLIC / filename).is_file():
                raise Problem("文件不存在", 404)
            mime = {".js": "text/javascript", ".css": "text/css"}.get(Path(filename).suffix)
            self.reply(200, (PUBLIC / filename).read_bytes(), mime or mimetypes.guess_type(filename)[0])
            return

        with closing(sqlite3.connect(self.server.db, timeout=6)) as db, db:
            db.row_factory = sqlite3.Row
            if self.command == "GET":
                if route != "/api/state":
                    raise Problem("接口不存在", 404)
                self.reply(200, snapshot(db))
                return
            data = self.body()
            if route == "/api/settings" and self.command == "PUT":
                email = recipient(data)
                with self.server.settings_lock:
                    if "smtp" in data:
                        if data["smtp"] is not None and not isinstance(data["smtp"], dict):
                            raise Problem("发件配置有误")
                        try:
                            reminders.save_settings(self.server.mail_path, data["smtp"])
                        except ValueError as exc:
                            raise Problem(str(exc)) from None
                        db.execute("UPDATE events SET retry_at = 0 WHERE attempts > 0 AND sent_at IS NULL")
                    db.execute("INSERT OR REPLACE INTO preferences VALUES ('recipient', ?)", (email,))
                    db.commit()
            elif match := re.fullmatch(r"/api/events(?:/([1-9]\d{0,17}))?", route):
                db.execute("BEGIN IMMEDIATE")
                change_event(db, self.command, match[1], data)
                db.commit()
            else:
                raise Problem("接口不存在", 404)
            self.server.wake.set()
            self.reply(200, snapshot(db))

    def do_GET(self):
        try:
            self.handle_request()
        except Problem as exc:
            self.reply(exc.code, {"error": exc.message})
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except (OSError, sqlite3.Error):
            self.reply(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "无法读写本地数据，请检查存储空间和权限"})

    do_POST = do_PUT = do_DELETE = do_GET


def existing_calendar(port):
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as connection:
        try:
            connection.request("GET", "/")
            response = connection.getresponse()
            return response.status == 200 and "<title>时光笺".encode() in response.read(2048)
        except (OSError, http.client.HTTPException):
            return False


def main():
    cli = argparse.ArgumentParser(description="时光笺 · 日程备忘录")
    cli.add_argument("--port", type=int, default=8765)
    cli.add_argument("--open", action="store_true", help="打开浏览器")
    cli.add_argument("--data-dir", type=Path, default=ROOT / "data")
    args = cli.parse_args()
    url = f"http://127.0.0.1:{args.port}/"
    try:
        server = CalendarServer(args.port, args.data_dir)
    except OSError as exc:
        if args.open and exc.errno in (48, 98, 10048, 10013, 13) and existing_calendar(args.port):
            webbrowser.open(url)
            return
        raise
    stop = threading.Event()
    worker = threading.Thread(target=reminders.run_worker, args=(server.db, stop, server.wake), daemon=True)
    worker.start()
    print(f"时光笺  {url}\n邮件提醒需要此服务持续运行。按 Ctrl+C 停止。", flush=True)
    with server:
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            stop.set()
            server.wake.set()
            worker.join(2)


if __name__ == "__main__":
    main()
