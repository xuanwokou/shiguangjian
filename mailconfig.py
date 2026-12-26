"""Private on-disk storage for the calendar's authenticated SMTP account."""

import json
import os
import stat
import tempfile
from pathlib import Path


def _dpapi(data: bytes, *, decrypt: bool) -> bytes:
    """Use Windows DPAPI under the current user, with no UI or machine scope."""
    import ctypes as ct
    from ctypes import wintypes

    class Blob(ct.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ct.c_void_p)]

    crypt = ct.WinDLL("crypt32.dll", use_last_error=True)
    transform = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    transform.argtypes = [
        ct.POINTER(Blob), ct.c_void_p, ct.POINTER(Blob), ct.c_void_p,
        ct.c_void_p, wintypes.DWORD, ct.POINTER(Blob),
    ]
    transform.restype = wintypes.BOOL
    free = ct.WinDLL("kernel32.dll").LocalFree
    free.argtypes = [ct.c_void_p]
    free.restype = ct.c_void_p

    buf = ct.create_string_buffer(data)
    source = Blob(len(data), ct.addressof(buf))
    result = Blob()
    no_ui = 0x01  # CRYPTPROTECT_UI_FORBIDDEN
    try:
        if not transform(ct.byref(source), None, None, None, None, no_ui, ct.byref(result)):
            raise ct.WinError(ct.get_last_error())
        return ct.string_at(result.pbData, result.cbData)
    finally:
        ct.memset(buf, 0, len(buf))
        if result.pbData:
            ct.memset(result.pbData, 0, result.cbData)
            free(result.pbData)


def read(path: str) -> dict | None:
    try:
        with open(path, "rb") as file:
            if os.name != "nt":
                info = os.fstat(file.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                        or info.st_mode & 0o077):
                    raise PermissionError("发件配置文件权限不安全")
            data = file.read(16385)
    except FileNotFoundError:
        return None
    if not data or len(data) > 16384:
        raise ValueError("无效的发件配置文件")
    return json.loads(_dpapi(data, decrypt=True) if os.name == "nt" else data)


def write(path: str, settings: dict | None) -> None:
    """Encrypt before writing on Windows, and atomically replace the prior file."""
    target = Path(path)
    if settings is None:
        target.unlink(missing_ok=True)
        return
    data = json.dumps(settings, ensure_ascii=False).encode("utf-8")
    if os.name == "nt":
        data = _dpapi(data, decrypt=False)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # NamedTemporaryFile uses exclusive creation with mode 0600 on POSIX.
    temp = tempfile.NamedTemporaryFile(dir=target.parent, delete=False)
    try:
        with temp:
            temp.write(data)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, target)
    finally:
        Path(temp.name).unlink(missing_ok=True)
