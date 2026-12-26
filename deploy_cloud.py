"""Publish only the calendar Worker and public assets, keeping secrets out of source."""
import argparse
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile

import mailconfig

ROOT = Path(__file__).resolve().parent
KEYFILE = ROOT / "data" / "cloud-access.dat"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cli", type=Path, help="Path to Wrangler's bin/wrangler.js")
    parser.add_argument("--temporary", action="store_true")
    parser.add_argument("--show-code", action="store_true")
    args = parser.parse_args()
    keys = mailconfig.read(str(KEYFILE))
    if args.show_code:
        if not keys:
            raise SystemExit("尚未生成云端访问码。")
        print("时光笺云端访问码（请勿转发）\n" + keys["ACCESS_CODE"])
        return

    if not keys:
        keys = {
            "ACCESS_CODE": secrets.token_urlsafe(18),
            "APP_KEY": base64.b64encode(secrets.token_bytes(32)).decode("ascii"),
        }
        mailconfig.write(str(KEYFILE), keys)
    with tempfile.TemporaryDirectory(prefix="calendar-publish-") as staging:
        file = Path(staging) / "bindings.json"
        file.write_text(json.dumps(keys), encoding="utf8")
        executable = ["node", str(args.cli)] if args.cli else ["wrangler"]
        command = [*executable, "deploy", "--config", "wrangler.jsonc", "--secrets-file", str(file)]
        if args.temporary:
            command.append("--temporary")
        env = {**os.environ, "WRANGLER_SEND_METRICS":"false", "WRANGLER_HIDE_BANNER":"true", "CI":"true"}
        raise SystemExit(subprocess.call(command, cwd=ROOT, env=env))


if __name__ == "__main__":
    main()
