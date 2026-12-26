import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import share


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.conn = self.enterContext(patch("share.http.client.HTTPConnection")).return_value
        self.gateway = SimpleNamespace(host="example.trycloudflare.com", code="sample-code", session="sample-session")

    def call(self, method="GET", path="/", data="", logged_in=False, **extra):
        headers = {"Host": self.gateway.host, "X-Forwarded-Proto": "https",
                   "Origin": "https://" + self.gateway.host, "Content-Length": str(len(data)),
                   "Content-Type": "application/json"}
        if logged_in:
            headers["Cookie"] = "__Host-calendar=" + self.gateway.session
        headers.update(extra)
        header_lines = "".join(f"{k}: {v}\r\n" for k, v in headers.items())
        request = MagicMock()
        request.makefile.return_value = io.BytesIO(
            f"{method} {path} HTTP/1.1\r\n{header_lines}\r\n{data}".encode())
        share.Relay(request, ("127.0.0.1", 1234), self.gateway)
        response = b"".join(c.args[0] for c in request.sendall.call_args_list)
        head, body = response.split(b"\r\n\r\n")
        return int(head.split()[1]), head, body

    def test_login_and_unauthenticated_denial(self):
        _, headers, page = self.call()
        self.assertIn("临时访问码", page.decode())
        self.assertIn(b"Referrer-Policy: same-origin", headers)
        self.assertEqual(self.call(path="/api/state")[0], 401)
        self.assertEqual(self.call("POST", "/unlock", "code=invalid")[0], 401)
        code, head, _ = self.call("POST", "/unlock", "code=sample-code")
        self.assertEqual(code, 303)
        self.assertIn(b"HttpOnly; Secure; SameSite=Lax", head)
        self.conn.request.assert_not_called()

    def test_forbidden_settings_and_cross_origin(self):
        for path, data, extra in (
            ("/api/settings", '{"smtp":null,"email":""}', {}),
            ("/api/events/7", '{}', {"Origin": "https://other.example"}),
            ("/api/events/7", '{}', {"Host": "other.example"}),
            ("/data/calendar.sqlite3", '{}', {}),
        ):
            self.assertEqual(self.call("PUT", path, data, True, **extra)[0], 403)
        self.conn.request.assert_not_called()

    def test_authenticated_edit(self):
        result = self.conn.getresponse.return_value
        result.status = 200
        result.getheader.return_value = "application/json"
        result.read.return_value = b'{"events":[],"mail":{"sender":"private@example.org"}}'
        status, _, body = self.call("DELETE", "/api/events/7", '{"revision":1}', True)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["mail"], {"sender": "", "remote": True})
        self.conn.request.assert_called_once_with("DELETE", "/api/events/7", body=b'{"revision":1}',
            headers={"Origin": "http://127.0.0.1:8765", "Content-Type": "application/json"})
