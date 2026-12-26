"""Run the calendar API on a temporary loopback port without a mail worker."""

import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import server


EVENT = {
    "title": "项目会",
    "start": "2035-03-01T08:00",
    "note": "带上笔记本",
    "email": "reader+calendar@example.org",
}


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.mail = self.enterContext(patch("server.reminders"))
        self.mail.mail_info.return_value = {"configured": False, "external": False, "sender": ""}
        storage = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.http = self.enterContext(server.CalendarServer(0, storage))
        thread = threading.Thread(target=self.http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.http.shutdown)

    def request(self, method="GET", route="/api/state", data=None, expected=200, **headers):
        body = None if data is None else json.dumps(data, ensure_ascii=False).encode()
        with closing(HTTPConnection(*self.http.server_address, timeout=5)) as connection:
            connection.request(method, route, body, {"Content-Type": "application/json", **headers})
            response = connection.getresponse()
            payload = json.loads(response.read())
        if expected is None:
            return response.status
        self.assertEqual(response.status, expected, payload)
        if expected >= 400:
            self.assertTrue(payload["error"])
        return payload

    def test_create_edit_history_and_delete(self):
        self.assertEqual(self.request()["events"], [])
        self.request("POST", "/api/events", EVENT)
        self.assertTrue(self.http.wake.is_set())
        past = dict(EVENT, title="往期会议", start="2020-02-29T00:15", email="")
        self.request("POST", "/api/events", past)
        first, second = self.request()["events"]
        self.assertEqual(first["title"], past["title"])
        self.assertEqual(first["start_at"], datetime(2020, 2, 28, 16, 15, tzinfo=timezone.utc).timestamp())
        self.assertEqual(second["email"], EVENT["email"])
        self.assertEqual(second["start_at"], datetime(2035, 3, 1, tzinfo=timezone.utc).timestamp())
        route = f"/api/events/{first['id']}"
        self.request("DELETE", route, {"revision": True}, 409)
        updated = dict(past, revision=first["revision"], title="  工作回顾  ", note="第一行\n第二行")
        entry = self.request("PUT", route, updated)["events"][0]
        self.assertEqual(entry["title"], "工作回顾")
        self.assertEqual(entry["note"], updated["note"])
        self.assertEqual(entry["revision"], first["revision"] + 1)
        self.request("DELETE", route, {"revision": first["revision"]}, 409)
        self.request("DELETE", route, {"revision": entry["revision"]})
        self.request("PUT", route, updated, 404)
        self.assertEqual(self.request()["events"], [second])

    def test_only_one_concurrent_edit_commits(self):
        event, = self.request("POST", "/api/events", EVENT)["events"]
        barrier = threading.Barrier(2, timeout=5)

        def edit(title):
            update = dict(EVENT, title=title, revision=event["revision"])
            barrier.wait()
            return self.request("PUT", f"/api/events/{event['id']}", update, expected=None)

        titles = ["上午会议", "下午会议"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(edit, titles))
        self.assertCountEqual(statuses, [200, 409])
        result, = self.request()["events"]
        self.assertEqual(result["title"], titles[statuses.index(200)])
        self.assertEqual(result["revision"], event["revision"] + 1)

    def test_invalid_input_leaves_no_data(self):
        invalid = {
            "title": [" ", "a\nb", "会" * 101, None],
            "note": ["\0", "a" * 2001],
            "start": ["1900-12-31T23:59", "2101-01-01T00:00", "2025-02-29T12:00",
                      "2026-01-31T24:00", "2026-02-01T08:60", "2026-01-01", "2026-1-1T9:0"],
            "email": ["a@b", "a..b@example.org", "a@example.org,b@example.org",
                      "a@example.org\r\nCc:b@example.org", "x" * 65 + "@example.org"],
        }
        for field, values in invalid.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    self.request("POST", "/api/events", {**EVENT, field: value}, 400)
        self.request("POST", "/api/events", [], 400)
        self.request("POST", "/api/events", EVENT, 415, **{"Content-Type": "text/plain"})
        self.assertEqual(self.request()["events"], [])
        self.assertFalse(self.http.wake.is_set())

    def test_reminder_status_follows_time_and_recipient(self):
        event, = self.request("POST", "/api/events", EVENT)["events"]
        route = f"/api/events/{event['id']}"
        data = EVENT.copy()
        with closing(sqlite3.connect(self.http.db, isolation_level=None)) as db:
            for changes, reset in [
                ({"title": "改标题", "note": ""}, False),
                ({"start": "2035-03-01T09:00"}, True),
                ({"email": "other@example.org"}, True),
                ({"email": ""}, True),
            ]:
                with self.subTest(changes=changes):
                    db.execute("UPDATE events SET sent_at=123, attempts=2, retry_at=456")
                    data.update(changes, revision=event["revision"])
                    event, = self.request("PUT", route, data)["events"]
                    status = db.execute("SELECT sent_at, attempts, retry_at FROM events").fetchone()
                    self.assertEqual(status, (None, 0, 0) if reset else (123, 2, 456))

    def test_settings_failure_preserves_previous_recipient(self):
        self.mail.load_settings.assert_called_once_with(self.http.mail_path)
        email = EVENT["email"]
        self.request("PUT", "/api/settings", {"email": email})
        self.request("PUT", "/api/settings", {"email": "invalid"}, 400)
        self.mail.save_settings.assert_not_called()
        smtp = {"password": "test-only"}
        self.mail.save_settings.side_effect = ValueError("无法验证发件配置")
        self.request("PUT", "/api/settings", {"email": "", "smtp": smtp}, 400)
        self.mail.save_settings.assert_called_once_with(self.http.mail_path, smtp)
        self.assertEqual(self.request()["email"], email)
        self.mail.save_settings.side_effect = None
        state = self.request("PUT", "/api/settings", {"email": email, "smtp": smtp})
        self.assertNotIn(smtp["password"], str(state))

    def test_local_origin_and_static_file_boundaries(self):
        origin = f"http://127.0.0.1:{self.http.server_port}"
        self.request(Origin=origin)
        self.request(Host="example.org", expected=403)
        self.request(Origin="https://example.org", expected=403)
        self.request("POST", "/api/events", EVENT, 403, Origin="https://example.org")
        self.assertEqual(self.request()["events"], [])
        for route in ["/server.py", "/data/calendar.sqlite3", "/smtp.dat", "/../server.py"]:
            with self.subTest(route=route):
                self.request(route=route, expected=404)
        self.assertIn("years", self.request(route="/holidays.json"))

    def test_open_reuses_one_server(self):
        port = self.http.server_port
        self.assertTrue(server.existing_calendar(port))
        with patch("sys.argv", ["server.py", "--open", "--port", str(port),
                               "--data-dir", str(Path(self.http.db).parent)]), \
             patch("server.webbrowser.open") as open_page, \
             patch.object(server.CalendarServer, "serve_forever") as run_again, \
             patch("server.reminders.run_worker") as worker:
            server.main()
            open_page.assert_called_once_with(f"http://127.0.0.1:{port}/")
            run_again.assert_not_called()
            worker.assert_not_called()
