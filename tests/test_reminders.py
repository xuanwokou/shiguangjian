"""Exercise the real worker against temporary SQLite files and mocked SMTP."""

import os
import smtplib
import sqlite3
import ssl
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import reminders


NOW = 1767231000  # 2026-01-01 09:30 Beijing time
DAY = 86400
SMTP = {
    "SMTP_HOST": "mail.example.org",
    "SMTP_USER": "sender@example.org",
    "SMTP_PASSWORD": "fake-secret",
}


class ReminderTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, SMTP, clear=True))
        self.enterContext(patch.object(reminders, "_saved", None))
        self.secure = self.enterContext(patch("reminders.smtplib.SMTP_SSL"))
        self.plain = self.enterContext(patch("reminders.smtplib.SMTP"))
        self.clock = self.enterContext(patch("reminders.time", return_value=NOW))
        self.client = self.secure.return_value
        self.stop = threading.Event()
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.path = str(Path(root) / "test.db")
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.execute(
            """CREATE TABLE events (
                id INTEGER PRIMARY KEY, title TEXT, start_at INTEGER, note TEXT, email TEXT,
                sent_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
                retry_at INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1
            )"""
        )

    def add(self, offset=DAY, email="reader@example.net"):
        return self.db.execute(
            "INSERT INTO events (title, start_at, note, email) VALUES (?, ?, ?, ?)",
            ("读书会", NOW + offset, "带上笔记本", email),
        ).lastrowid

    def status(self, row_id=1):
        return self.db.execute(
            "SELECT sent_at, attempts, retry_at FROM events WHERE id = ?", (row_id,)
        ).fetchone()

    def check(self):
        reminders._check_due(self.path, self.stop)

    def test_day_boundary_late_start_restart_and_skip(self):
        self.add(DAY + 1)
        self.add(DAY)
        self.add(3600)  # Created late, or worker was offline.
        self.add(0)
        self.add(-1)
        self.add(10, email="")
        self.check()
        self.check()
        self.assertEqual(self.client.send_message.call_count, 2)
        self.assertEqual([self.status(i)[0] for i in range(1, 7)],
                         [None, NOW, NOW, None, None, None])
        self.clock.return_value += 1
        self.check()
        self.assertEqual(self.status(), (NOW + 1, 0, 0))

    def test_ssl_and_message_contents(self):
        self.add()
        self.check()
        self.plain.assert_not_called()
        self.assertEqual(self.secure.call_args.args, ("mail.example.org", 465))
        self.assertEqual(self.secure.call_args.kwargs["context"].verify_mode, ssl.CERT_REQUIRED)
        self.client.login.assert_called_once_with("sender@example.org", "fake-secret")
        msg = self.client.send_message.call_args.args[0]
        self.assertEqual(str(msg["To"]), "reader@example.net")
        self.assertEqual(str(msg["From"]), "sender@example.org")
        self.assertIn("读书会", msg["Subject"])
        self.assertIn("2026年01月02日 星期五 09:30（北京时间）", msg.get_content())
        self.assertIn("带上笔记本", msg.get_content())
        self.assertNotIn(b"fake-secret", msg.as_bytes())

    def test_starttls_before_credentials(self):
        os.environ.update(SMTP_SECURITY="starttls", SMTP_FROM="notice@example.org")
        self.add()
        self.check()
        self.secure.assert_not_called()
        self.assertEqual(self.plain.call_args.args, ("mail.example.org", 587))
        client = self.plain.return_value
        self.assertEqual([c[0] for c in client.method_calls][:3],
                         ["starttls", "login", "send_message"])
        self.assertTrue(client.starttls.call_args.kwargs["context"].check_hostname)
        self.assertEqual(str(client.send_message.call_args.args[0]["From"]), "notice@example.org")

    def test_starttls_failure_never_falls_back_to_plaintext(self):
        os.environ["SMTP_SECURITY"] = "starttls"
        self.add()
        client = self.plain.return_value
        client.starttls.side_effect = smtplib.SMTPNotSupportedError()
        with self.assertLogs("reminders", level="WARNING"):
            self.check()
        client.login.assert_not_called()
        client.send_message.assert_not_called()
        self.assertEqual(self.status(), (None, 1, NOW + 60))

    def test_invalid_settings_do_not_attempt_delivery(self):
        self.add()
        for settings in [
            {"SMTP_HOST": ""}, {"SMTP_PASSWORD": ""}, {"SMTP_PORT": "0"},
            {"SMTP_SECURITY": "none"}, {"SMTP_PORT": "bad"}, {"SMTP_FROM": "user@"},
        ]:
            with self.subTest(settings=settings), patch.dict(os.environ, settings):
                self.assertFalse(reminders.smtp_configured())
                self.check()
        self.plain.assert_not_called()
        self.secure.assert_not_called()
        self.assertEqual(self.status(), (None, 0, 0))

    def test_backoff_retry_private_error_and_failed_quit(self):
        self.add()
        self.client.send_message.side_effect = smtplib.SMTPAuthenticationError(
            535, b"fake-secret"
        )
        with self.assertLogs("reminders", level="WARNING") as logs:
            self.check()
            self.assertEqual(self.status(), (None, 1, NOW + 60))
            self.clock.return_value += 59
            self.check()
            self.client.send_message.assert_called_once()
            self.clock.return_value += 1
            self.check()
            self.assertEqual(self.status(), (None, 2, NOW + 180))
        self.assertNotIn("fake-secret", str(logs.output))
        self.client.send_message.side_effect = None
        self.client.quit.side_effect = smtplib.SMTPServerDisconnected()
        self.clock.return_value += 120
        self.check()
        self.check()
        self.assertEqual(self.status(), (NOW + 180, 0, 0))
        self.assertEqual(self.client.send_message.call_count, 3)

    def test_deleted_rescheduled_or_expired_while_connecting(self):
        self.add(120)
        self.add(180)
        self.add(240)

        def edit(*_):
            self.db.execute("DELETE FROM events WHERE id=1")
            self.db.execute(
                "UPDATE events SET start_at=start_at+86400, revision=2, retry_at=0 WHERE id=2"
            )
            self.clock.return_value += 300

        self.client.login.side_effect = edit
        self.check()
        self.client.send_message.assert_not_called()
        self.assertEqual(self.status(2), (None, 0, 0))

    def test_changed_title_keeps_claim_and_uses_current_text(self):
        self.add()
        self.client.login.side_effect = lambda *_: self.db.execute(
            "UPDATE events SET title='图书分享会', revision=2"
        )
        self.check()
        self.assertIn("图书分享会", self.client.send_message.call_args.args[0]["Subject"])
        self.assertEqual(self.status(), (NOW, 0, 0))

    def test_disabled_account_during_connection_releases_claim(self):
        self.add()
        self.client.login.side_effect = lambda *_: os.environ.pop("SMTP_HOST")
        self.check()
        self.client.send_message.assert_not_called()
        self.assertEqual(self.status(), (None, 0, 0))

    def test_rescheduled_during_smtp_send_keeps_new_reminder(self):
        self.add()
        self.client.send_message.side_effect = lambda *_: self.db.execute(
            "UPDATE events SET start_at=start_at+86400, revision=2, retry_at=0 WHERE id=1"
        )
        self.check()
        self.assertEqual(self.status(), (None, 0, 0))
        self.clock.return_value += DAY
        self.client.send_message.side_effect = None
        self.check()
        self.assertEqual(self.status(), (NOW + DAY, 0, 0))
        self.assertEqual(self.client.send_message.call_count, 2)

    def test_simultaneous_checks_and_recovery_from_abandoned_claim(self):
        self.add()
        self.db.execute("UPDATE events SET retry_at = ?", (NOW + 60,))
        self.check()
        self.secure.assert_not_called()
        self.clock.return_value += 60
        connected = threading.Event()
        release = threading.Event()

        def hold(*_):
            connected.set()
            release.wait(5)

        self.client.login.side_effect = hold
        with ThreadPoolExecutor(max_workers=1) as pool:
            first = pool.submit(self.check)
            try:
                self.assertTrue(connected.wait(3))
                self.check()
                self.secure.assert_called_once()
                self.client.send_message.assert_not_called()
            finally:
                release.set()
            first.result(timeout=3)
        self.client.send_message.assert_called_once()
        self.assertEqual(self.status(), (NOW + 60, 0, 0))

    def test_worker_wakes_for_new_event_and_stops(self):
        wake = threading.Event()
        delivered = threading.Event()
        self.client.send_message.side_effect = lambda *_: delivered.set()
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(reminders.run_worker, self.path, self.stop, wake)
            try:
                self.add(3600)
                wake.set()
                self.assertTrue(delivered.wait(3))
            finally:
                self.stop.set()
                wake.set()
            future.result(timeout=3)
        self.assertEqual(self.status(), (NOW, 0, 0))


class MailSettingsTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {}, clear=True))
        self.enterContext(patch.object(reminders, "_saved", None))
        self.secure = self.enterContext(patch("reminders.smtplib.SMTP_SSL"))
        self.plain = self.enterContext(patch("reminders.smtplib.SMTP"))
        self.client = self.secure.return_value
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.path = Path(root) / "data" / "smtp.dat"
        self.settings = {
            "user": "sender@example.org",
            "password": "fake-secret",
            "host": "mail.example.org",
            "security": "ssl",
            "port": 465,
        }
        self.enabled = {"configured": True, "sender": "sender@example.org", "external": False}
        self.disabled = {"configured": False, "sender": "", "external": False}

    def test_verify_save_reload_clear_and_privacy(self):
        reminders.load_settings(str(self.path))
        self.assertEqual(reminders.mail_info(), self.disabled)
        reminders.save_settings(str(self.path), self.settings)
        self.client.login.assert_called_once_with("sender@example.org", "fake-secret")
        self.client.send_message.assert_not_called()
        self.client.sendmail.assert_not_called()
        self.assertEqual(reminders.mail_info(), self.enabled)
        self.assertTrue(reminders.smtp_configured())
        if os.name == "nt":
            # This exercises the actual Windows DPAPI with disposable test data.
            data = self.path.read_bytes()
            for key in ("password", "user", "host"):
                self.assertNotIn(self.settings[key].encode(), data)
            self.assertNotIn(b'"security"', data)
        else:
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        reminders.load_settings(str(self.path.with_suffix(".missing")))
        self.assertEqual(reminders.mail_info(), self.disabled)
        reminders.load_settings(str(self.path))
        self.assertEqual(reminders.mail_info(), self.enabled)
        self.client.login.assert_called_once()
        reminders.save_settings(str(self.path), None)
        self.assertFalse(self.path.exists())
        self.assertEqual(reminders.mail_info(), self.disabled)

    def test_external_overrides_local_and_blocks_changes(self):
        reminders.save_settings(str(self.path), self.settings)
        with patch.dict(os.environ, {**SMTP, "SMTP_FROM": "override@example.org"}):
            reminders.load_settings(str(self.path))
            self.assertEqual(reminders.mail_info(), {
                "configured": True, "sender": "override@example.org", "external": True,
            })
            for value in (self.settings, None):
                with self.assertRaisesRegex(ValueError, "环境变量"):
                    reminders.save_settings(str(self.path), value)
        self.client.login.assert_called_once()
        reminders.load_settings(str(self.path))
        self.assertEqual(reminders.mail_info(), self.enabled)

    def test_invalid_fields_rejected_before_connection(self):
        for bad in (
            {"password": ""}, {"user": "user@"}, {"user": "a@b.com,c@d.com"},
            {"host": "https://mail.example.org"}, {"port": True}, {"port": 65536},
            {"security": "none"}, {"host": ["bad"]}, {"password": None},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                reminders.save_settings(str(self.path), self.settings | bad)
        self.secure.assert_not_called()
        self.plain.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_failures_preserve_previous_account_and_hide_secrets(self):
        reminders.save_settings(str(self.path), self.settings)
        old = self.path.read_bytes()
        replacement = self.settings | {"user": "new@example.org"}
        for error in (
            smtplib.SMTPAuthenticationError(535, b"fake-secret"),
            ssl.SSLError("fake-secret"), OSError("fake-secret"),
        ):
            self.client.login.side_effect = error
            with self.assertRaises(ValueError) as raised:
                reminders.save_settings(str(self.path), replacement)
            self.assertNotIn("fake-secret", str(raised.exception))
            self.assertEqual(reminders.mail_info(), self.enabled)
            self.assertEqual(self.path.read_bytes(), old)
        self.client.login.side_effect = None
        with patch("mailconfig.os.replace", side_effect=OSError("fake-secret")):
            with self.assertRaises(ValueError) as raised:
                reminders.save_settings(str(self.path), replacement)
            self.assertNotIn("fake-secret", str(raised.exception))
        self.assertEqual(reminders.mail_info(), self.enabled)
        self.assertEqual(self.path.read_bytes(), old)
        self.assertEqual(list(self.path.parent.iterdir()), [self.path])

    def test_unreadable_file_disables_sender_without_leaking_data(self):
        reminders.save_settings(str(self.path), self.settings)
        self.path.write_bytes(b"damaged-test-config-fake-secret")
        with self.assertLogs("reminders", level="WARNING") as logs:
            reminders.load_settings(str(self.path))
        self.assertNotIn("fake-secret", str(logs.output))
        self.assertEqual(reminders.mail_info(), self.disabled)


if __name__ == "__main__":
    unittest.main()
