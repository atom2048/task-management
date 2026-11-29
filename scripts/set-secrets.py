#!/usr/bin/env python3
"""Set the task-management Worker secrets via the Cloudflare API.

Sources (values are never printed):
  - GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET: read from the Google
    Cloud Console client JSON whose path is passed as argv[1]
    (the downloaded client_secret_*.json).
  - SESSION_SECRET: generated here (48 random bytes, urlsafe).
  - VAPID_PRIVATE_JWK (optional, --vapid): read from the file passed
    with --vapid (a JWK JSON produced by scripts/gen-vapid.mjs).

Prints only secret names and HTTP statuses.
"""
import json
import secrets as pysecrets
import sys

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from cfutil import ACCOUNT_ID, fail, request_json

SCRIPT = "task-management"


def put_secret(name: str, text: str) -> None:
    status, out = request_json(
        "PUT",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT}/secrets",
        {"name": name, "text": text, "type": "secret_text"},
    )
    ok = bool(out.get("success"))
    print(f"{name}: HTTP {status} success={ok}")
    if not ok:
        fail(out, f"set secret {name}")


def main():
    vapid_path = None
    if "--vapid" in sys.argv:
        vapid_path = sys.argv[sys.argv.index("--vapid") + 1]
    args = [
        a
        for a in sys.argv[1:]
        if not a.startswith("--") and a != vapid_path
    ]
    if args:
        with open(args[0], encoding="utf-8") as f:
            client = json.load(f)["web"]
        put_secret("GOOGLE_CLIENT_ID", client["client_id"])
        put_secret("GOOGLE_CLIENT_SECRET", client["client_secret"])
        put_secret("SESSION_SECRET", pysecrets.token_urlsafe(48))
    if vapid_path:
        with open(vapid_path, encoding="utf-8") as f:
            jwk = f.read().strip()
        put_secret("VAPID_PRIVATE_JWK", jwk)
    print("done")


if __name__ == "__main__":
    main()
