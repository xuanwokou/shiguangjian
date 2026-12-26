"""Temporary, passcode-protected Cloudflare access to the local calendar."""

import argparse
import http.client
import json
from pathlib import Path
import re
import secrets
import subprocess
import threading
from contextlib import closing
from http.cookies import SimpleCookie, CookieError
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs

import server


ASSETS = {"/", "/style.css", "/app.js", "/dates.js", "/icons.js", "/logo.svg",
          "/boat.png", "/landscape.png", "/holidays.json", "/terms.json", "/lunar.json"}
LOGIN = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>时光笺 · 临时访问</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;
background:#f4f6f3;color:#203a33;font:15px "Microsoft YaHei",sans-serif}
form{background:white;border:1px solid #e1ebe5;padding:32px;border-radius:18px;width:min(92%,390px);
box-shadow:0 8px 24px #163d3410}h1{margin:0 0 12px;font-size:26px;color:#136d59}
p{color:#536b64;line-height:1.6;margin:0 0 20px}input,button{width:100%;height:46px;font:inherit;
border:1px solid #c6dad1;border-radius:9px;padding:0 12px}button{cursor:pointer;color:white;
background:#136d59;border:none;margin-top:15px}strong{color:#b94d35;font-size:14px}
</style><form method="post" action="/unlock">
<h1>时光笺</h1><p>请输入临时访问码，打开你的日程。</p>
<input name="code" type="password" placeholder="临时访问码" aria-label="临时访问码"
autocomplete="off" required maxlength="64" autofocus>ERROR<button>打开备忘录</button></form></html>"""


class Gateway(ThreadingHTTPServer):
    allow_reuse_address = False

    def __init__(self):
        super().__init__(("127.0.0.1", 0), Relay)
        self.host = ""
        self.code = secrets.token_urlsafe(15)
        self.session = secrets.token_urlsafe(32)


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, status, body, content_type="application/json; charset=utf-8", unlock=False):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        # A no-referrer policy makes browsers send Origin: null on form POST.
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        if unlock:
            self.send_header("Set-Cookie", f"__Host-calendar={self.server.session}; Path=/; HttpOnly; Secure; SameSite=Lax")
            self.send_header("Location", "/")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def reject(self, status=403, reason="此操作只可在本机进行"):
        self.send(status, json.dumps({"error": reason}).encode())

    def authorized(self):
        try:
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            token = cookies.get("__Host-calendar")
            return token and secrets.compare_digest(token.value.encode(), self.server.session.encode())
        except CookieError:
            return False

    def login_page(self, failed=False):
        msg = "<strong>访问码不正确，请重试。</strong>" if failed else ""
        self.send(401 if failed else 200, LOGIN.replace("ERROR", msg).encode(), "text/html; charset=utf-8")

    def handle_gateway(self):
        host = self.server.host
        if not host or self.headers.get("Host") != host:
            return self.reject()
        if self.headers.get("X-Forwarded-Proto") != "https":
            self.send_response(303)
            self.send_header("Location", f"https://{host}/")
            self.end_headers()
            return
        read = self.command in ("GET", "HEAD")
        if not read and self.headers.get("Origin") != f"https://{host}":
            return self.reject()
        route = self.path.split("?", 1)[0]
        if self.command == "POST" and route == "/unlock":
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size < 512:
                return self.reject(400)
            guess = parse_qs(self.rfile.read(size).decode()).get("code", [""])[0].strip()
            if secrets.compare_digest(guess.encode(), self.server.code.encode()):
                return self.send(303, b"", unlock=True)
            return self.login_page(True)
        if not self.authorized():
            if read and route == "/":
                return self.login_page()
            return self.reject(401, "请先输入临时访问码")

        payload = None
        if read:
            if route not in ASSETS and route != "/api/state":
                return self.reject(404)
        else:
            if not (route == "/api/settings" and self.command == "PUT" or
                    route == "/api/events" and self.command == "POST" or
                    re.fullmatch(r"/api/events/[1-9]\d{0,17}", route) and self.command in ("PUT", "DELETE")):
                return self.reject()
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 32768 or self.headers.get_content_type() != "application/json":
                return self.reject(400)
            payload = self.rfile.read(size)
            if route == "/api/settings":
                settings = json.loads(payload.decode())
                if not isinstance(settings, dict) or set(settings) != {"email"}:
                    return self.reject()
        with closing(http.client.HTTPConnection("127.0.0.1", 8765, timeout=12)) as conn:
            conn.request("GET" if read else self.command, route, body=payload,
                         headers={"Origin": "http://127.0.0.1:8765", "Content-Type": "application/json"})
            response = conn.getresponse()
            data = response.read()
            if route.startswith("/api/") and response.status == 200:
                result = json.loads(data)
                result["mail"].update(remote=True, sender="")
                data = json.dumps(result, ensure_ascii=False).encode()
            self.send(response.status, data, response.getheader("Content-Type"))

    def do_GET(self):
        self.connection.settimeout(15)
        try:
            self.handle_gateway()
        except (ValueError, RecursionError):
            self.reject(400)
        except (http.client.HTTPException, OSError):
            self.reject(502, "本机备忘录服务暂不可用")

    do_HEAD = do_POST = do_PUT = do_DELETE = do_GET


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--client", default="cloudflared")
    cli.add_argument("--protocol", choices=["http2", "quic", "auto"], default="http2")
    cli.add_argument("--stop", action="store_true")
    args = cli.parse_args()
    signal = Path(__file__).resolve().parent / "data" / "stop-sharing"
    if args.stop:
        signal.touch()
        return
    if not server.existing_calendar(8765):
        raise SystemExit("请先启动本机备忘录。")
    signal.unlink(missing_ok=True)
    with Gateway() as gateway:
        url = f"http://127.0.0.1:{gateway.server_port}"
        command = [args.client, "tunnel", "--no-autoupdate", "--protocol", args.protocol, "--url", url]
        proc = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                encoding="utf8", errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        def monitor():
            while proc.poll() is None:
                if signal.exists() or not server.existing_calendar(8765):
                    proc.terminate()
                    break
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass
        threading.Thread(target=monitor, daemon=True).start()
        threading.Thread(target=gateway.serve_forever, daemon=True).start()
        try:
            for line in proc.stdout:
                match = re.search(r"https://([a-z0-9-]+\.trycloudflare\.com)\b", line)
                if match and not gateway.host:
                    gateway.host = match[1]
                    print("临时入口", match[0], "\n访问码", gateway.code, flush=True)
                if "Registered tunnel connection" in line:
                    print("隧道已连接", flush=True)
                elif "ERR " in line or "error" in line.lower():
                    print(line.strip()[:350], flush=True)
        except KeyboardInterrupt:
            pass
        finally:
            gateway.shutdown()
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)
            print("远程访问已关闭。", flush=True)


if __name__ == "__main__":
    main()
