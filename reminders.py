"""Persistent, single-recipient email reminders for the local calendar."""

import logging
import os
import re
import smtplib
import sqlite3
import ssl
import threading
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.errors import HeaderParseError
from email.headerregistry import Address
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid
from time import time

import mailconfig


_LOG = logging.getLogger(__name__)
_BEIJING = timezone(timedelta(hours=8))
_DAY = 24 * 60 * 60
_POLL_SECONDS = 20
_LEASE_SECONDS = 5 * 60


@dataclass(frozen=True, repr=False)
class _Config:
    host: str
    port: int
    security: str
    user: str
    password: str
    sender: str


_saved: _Config | None = None
_settings_lock = threading.Lock()


def _address(value: str) -> Address:
    # One mailbox only. Never interpret the field as a list of recipients.
    if not value.isascii() or not value.isprintable() or " " in value:
        raise ValueError("Invalid email address")
    mailbox = Address(addr_spec=value)
    if not mailbox.username or not mailbox.domain:
        raise ValueError("Incomplete email address")
    return mailbox


def _external_config() -> _Config | None:
    host = os.getenv("SMTP_HOST", "").strip()
    security = os.getenv("SMTP_SECURITY", "ssl").strip().lower()
    user = os.getenv("SMTP_USER", "").strip()
    password = os.getenv("SMTP_PASSWORD", "")
    sender = os.getenv("SMTP_FROM", "").strip() or user
    if (
        not host or "/" in host or any(c.isspace() for c in host)
        or security not in ("ssl", "starttls") or bool(user) != bool(password)
        or not sender
    ):
        return None
    try:
        port = int(os.getenv("SMTP_PORT") or (465 if security == "ssl" else 587))
        _address(sender)
    except (ValueError, HeaderParseError, IndexError):
        return None
    if not 1 <= port <= 65535:
        return None
    return _Config(host, port, security, user, password, sender)


def _config() -> _Config | None:
    return _external_config() or _saved


def _form_config(settings: dict) -> _Config:
    fields = ("host", "security", "user", "password")
    if not isinstance(settings, dict) or not all(isinstance(settings.get(k), str) for k in fields):
        raise ValueError("请填写完整的发件设置")
    host, security, user, password = (settings[k].strip() for k in fields)
    port = settings.get("port")
    if len(host) > 253 or not all(
        re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
        for label in host.split(".")
    ):
        raise ValueError("请填写 SMTP 服务器域名")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("端口须为 1 到 65535 的整数")
    if security not in ("ssl", "starttls"):
        raise ValueError("请选择 SSL 或 STARTTLS 加密")
    if not password or len(password) > 1024 or not password.isascii() or not password.isprintable():
        raise ValueError("请填写有效的 SMTP 授权码")
    try:
        if len(user) > 254 or "." not in _address(user).domain:
            raise ValueError
    except (ValueError, HeaderParseError, IndexError):
        raise ValueError("请填写有效的发件邮箱") from None
    return _Config(host, port, security, user, password, sender=user)


def load_settings(path: str) -> None:
    """Keep the calendar available if a saved account cannot be decrypted."""
    global _saved
    with _settings_lock:
        _saved = None
        if _external_config() is not None:
            return
        try:
            settings = mailconfig.read(path)
            if settings is not None:
                _saved = _form_config(settings)
        except Exception:
            _LOG.warning("无法读取发件设置，请重新配置发件邮箱")


def mail_info() -> dict:
    """The complete public view of the mail settings. Never return credentials."""
    external = _external_config()
    config = external or _saved
    return {
        "configured": config is not None,
        "sender": config.sender if config else "",
        "external": external is not None,
    }


def smtp_configured() -> bool:
    """Check for usable settings locally, without contacting the mail server."""
    return _config() is not None


def save_settings(path: str, settings: dict | None) -> None:
    """Verify by logging in only. Activate changes after a successful disk write."""
    global _saved
    with _settings_lock:
        if _external_config() is not None:
            raise ValueError("发件设置由环境变量管理，无法在网页修改")
        config = None
        record = None
        if settings is not None:
            config = _form_config(settings)
            try:
                with _smtp(config):
                    pass
            except smtplib.SMTPAuthenticationError:
                raise ValueError("登录失败，请检查发件邮箱、授权码和 SMTP 服务开关") from None
            except ssl.SSLError:
                raise ValueError("加密连接失败，请检查服务器地址、端口和加密方式") from None
            except Exception:
                raise ValueError("无法登录 SMTP 服务器，请检查网络和发件设置") from None
            record = {k: getattr(config, k) for k in ("host", "port", "security", "user", "password")}
        try:
            mailconfig.write(path, record)
        except Exception:
            raise ValueError("无法更新本地发件设置，请检查文件权限") from None
        _saved = config


@contextmanager
def _smtp(config: _Config):
    context = ssl.create_default_context()
    if config.security == "ssl":
        client = smtplib.SMTP_SSL(config.host, config.port, timeout=10, context=context)
    else:
        client = smtplib.SMTP(config.host, config.port, timeout=10)
    try:
        if config.security == "starttls":
            client.starttls(context=context)
        if config.user:
            client.login(config.user, config.password)
        yield client
    finally:
        # A failed QUIT after successful DATA must not trigger another email.
        with suppress(smtplib.SMTPException, OSError):
            client.quit()
        with suppress(smtplib.SMTPException, OSError):
            client.close()


def _message(sender: str, event: sqlite3.Row) -> EmailMessage:
    start = datetime.fromtimestamp(event["start_at"], _BEIJING)
    weekday = "一二三四五六日"[start.weekday()]
    title = " ".join(event["title"].splitlines())
    msg = EmailMessage()
    msg["From"] = _address(sender)
    msg["To"] = _address(event["email"])
    msg["Subject"] = f"日程提醒｜{title}"
    msg["Date"] = format_datetime(datetime.fromtimestamp(time(), _BEIJING))
    msg["Message-ID"] = make_msgid(domain=msg["From"].addresses[0].domain)
    body = (
        f"{title}\n\n"
        f"{start:%Y年%m月%d日} 星期{weekday} {start:%H:%M}（北京时间）"
    )
    if event["note"]:
        body += f"\n\n备注\n{event['note']}"
    # Keep the message portable even on relays without 8BITMIME support.
    msg.set_content(body, cte="base64")
    return msg


# A reschedule or recipient edit resets retry_at, invalidating the old claim.
# Title/notes edits retain it, so we can send the newest text without duplicating.
_OWNED = "id = ? AND email = ? AND start_at = ? AND retry_at = ? AND sent_at IS NULL"


def _claim(db: sqlite3.Connection) -> tuple | None:
    # Claim by compare-and-set in autocommit mode. No SQLite write lock is
    # held during network I/O. After a process crash the claim expires.
    while True:
        now = int(time())
        row = db.execute(
            """SELECT id, email, start_at, retry_at, revision FROM events
               WHERE sent_at IS NULL AND email != '' AND retry_at <= ?
                 AND start_at > ? AND start_at <= ?
               ORDER BY start_at, id LIMIT 1""",
            (now, now, now + _DAY),
        ).fetchone()
        if row is None:
            return None
        until = now + _LEASE_SECONDS
        if db.execute(
            f"UPDATE events SET retry_at = ? WHERE {_OWNED} AND revision = ?",
            (until, *row),
        ).rowcount:
            return (row["id"], row["email"], row["start_at"], until)


def _deliver(db: sqlite3.Connection, config: _Config, claim: tuple) -> None:
    try:
        with _smtp(config) as client:
            # Logging in may take time. Recheck eligibility right before DATA.
            if config != _config():
                db.execute(f"UPDATE events SET retry_at = 0 WHERE {_OWNED}", claim)
                return
            now = int(time())
            event = db.execute(
                f"SELECT * FROM events WHERE {_OWNED} AND start_at > ? AND retry_at > ?",
                (*claim, now, now),
            ).fetchone()
            if event is None:
                return
            client.send_message(_message(config.sender, event))
            db.execute(
                f"UPDATE events SET sent_at = ?, attempts = 0, retry_at = 0 WHERE {_OWNED}",
                (int(time()), *claim),
            )
    except sqlite3.Error:
        raise
    except Exception as exc:
        # SMTP responses can contain personal information and authentication
        # details. Log the error category only, never the server's message.
        _LOG.warning("日程 %s 邮件发送失败（%s），稍后重试", claim[0], type(exc).__name__)
        # Delay retries by 60, 120, 240, ... seconds up to one hour.
        db.execute(
            f"""UPDATE events SET retry_at = ? + min(3600, 60 << min(attempts, 6)),
                attempts = attempts + 1 WHERE {_OWNED}""",
            (int(time()), *claim),
        )


def _check_due(db_path: str, stop_event: threading.Event) -> None:
    config = _config()
    if not config:
        return
    with closing(sqlite3.connect(db_path, isolation_level=None)) as db:
        db.row_factory = sqlite3.Row
        while config and not stop_event.is_set():
            claim = _claim(db)
            if claim is None:
                break
            _deliver(db, config, claim)
            config = _config()


def run_worker(db_path: str, stop_event: threading.Event, wake_event: threading.Event) -> None:
    """Check on startup, after edits and every 20 seconds, including missed reminders."""
    while not stop_event.is_set():
        wake_event.clear()
        try:
            _check_due(db_path, stop_event)
        except Exception as exc:
            _LOG.error("检查日程提醒失败（%s）", type(exc).__name__)
        if not stop_event.is_set():
            wake_event.wait(_POLL_SECONDS)
