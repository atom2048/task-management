#!/usr/bin/env python3
"""Deploy task-management to Cloudflare Workers via Direct Upload.

Flow (developers.cloudflare.com/workers/static-assets/direct-upload):
  1. esbuild-bundle src/worker/index.ts -> dist/worker.mjs (done by caller
     or via --build, which also runs `npm run build` for the client)
  2. POST .../workers/scripts/task-management/assets-upload-session
  3. POST .../workers/assets/upload?base64=true per bucket
  4. PUT  .../workers/scripts/task-management with the real module,
     bindings (ASSETS, D1 DB, Workers AI) and the assets completion JWT.

Secret bindings are listed by name only (type secret_text, no text):
the Workers API keeps the existing secret values for names listed this
way — this is the same mechanism wrangler uses on redeploy. The actual
secret values are managed by scripts/set-secrets.py and are never read
here.

Usage: deploy.py [--build]
  Since Stage E, run_worker_first is always true: the worker attaches
  security headers (CSP etc.) to every response, assets included, and
  delegates non-API paths to env.ASSETS. (wrangler.toml still records
  the /api/* + /auth/* intent for local dev parity.)

  SECRETS: never list secret bindings in the upload metadata. The
  upload API rejects name-only secret_text entries (error 10021) and a
  failed PUT can still create a broken deployment. Secrets set via the
  secrets endpoint are script-level and are carried forward across
  code uploads automatically (verified 2026-11-29: after a secrets-free
  upload, GET settings showed all four secrets still bound). After
  uploading, this script reads the settings back and warns if any
  expected secret binding is missing.
"""
import argparse
import base64
import hashlib
import json
import mimetypes
import os
import subprocess
import sys
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from cfutil import ACCOUNT_ID, BASE, HOSTS, PROVIDER, fail, request

SCRIPT = "task-management"
DB_ID = "6a0111b6-a3f5-46eb-8b42-cefe70d6afc1"
COMPAT_DATE = "2025-11-01"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(ROOT, "dist", "client")
WORKER_BUNDLE = os.path.join(ROOT, "dist", "worker.mjs")
SECRET_NAMES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "SESSION_SECRET", "VAPID_PRIVATE_JWK"]


def asset_hash(content: bytes, ext: str) -> str:
    return hashlib.sha256(base64.b64encode(content) + ext.encode()).hexdigest()[:32]


def build_manifest(dist):
    manifest, files = {}, {}
    for root, _dirs, names in os.walk(dist):
        for name in names:
            full = os.path.join(root, name)
            rel = "/" + os.path.relpath(full, dist).replace(os.sep, "/")
            content = open(full, "rb").read()
            ext = os.path.splitext(name)[1].lstrip(".")
            h = asset_hash(content, ext)
            manifest[rel] = {"hash": h, "size": len(content)}
            files[h] = (full, content)
    return manifest, files


def multipart(parts):
    boundary = "----tmdeploy" + uuid.uuid4().hex
    body = b""
    for name, filename, ctype, data in parts:
        body += f"--{boundary}\r\n".encode()
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        body += (disp + "\r\n").encode()
        if ctype:
            body += f"Content-Type: {ctype}\r\n".encode()
        body += b"\r\n" + data + b"\r\n"
    body += f"--{boundary}--\r\n".encode()
    return body, f"multipart/form-data; boundary={boundary}"


def put_script(module: bytes, meta: dict):
    body, ctype = multipart([
        ("metadata", None, "application/json", json.dumps(meta).encode()),
        ("worker.mjs", "worker.mjs", "application/javascript+module", module),
    ])
    return request(
        "PUT",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT}",
        data=body,
        content_type=ctype,
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--build", action="store_true", help="npm run build + esbuild bundle first")
    args = ap.parse_args()

    if args.build:
        subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True)
        subprocess.run(
            ["npx", "esbuild", "src/worker/index.ts", "--bundle", "--format=esm",
             "--platform=neutral", "--external:cloudflare:workers",
             f"--outfile={WORKER_BUNDLE}"],
            cwd=ROOT, check=True,
        )
    module = open(WORKER_BUNDLE, "rb").read()
    print(f"worker bundle: {len(module)} bytes")

    manifest, files = build_manifest(DIST)
    print(f"assets manifest: {len(manifest)} files")

    # Ensure the script exists so the upload session can be created.
    status, out = put_script(module, {"main_module": "worker.mjs", "compatibility_date": COMPAT_DATE})
    print(f"create script: HTTP {status} success={out.get('success')}")
    if not out.get("success"):
        fail(out, "create script")

    status, out = request(
        "POST",
        f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT}/assets-upload-session",
        data=json.dumps({"manifest": manifest}).encode(),
        content_type="application/json",
    )
    if not out.get("success"):
        fail(out, f"upload session (HTTP {status})")
    result = out["result"]
    upload_jwt = result["jwt"]
    buckets = result.get("buckets") or []
    print(f"upload session ok: {len(buckets)} bucket(s)")

    completion_jwt = upload_jwt
    for i, bucket in enumerate(buckets):
        parts = []
        for h in bucket:
            full, content = files[h]
            mime = mimetypes.guess_type(full)[0] or "application/octet-stream"
            parts.append((h, h, mime, base64.b64encode(content)))
        body, ctype = multipart(parts)
        req = urllib.request.Request(
            f"{BASE}/accounts/{ACCOUNT_ID}/workers/assets/upload?base64=true",
            data=body, method="POST",
        )
        req.add_header("Content-Type", ctype)
        req.add_header("Authorization", f"Bearer {upload_jwt}")
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                status = resp.status
                payload = json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            status = e.code
            payload = json.loads(e.read() or b"{}")
        print(f"bucket {i + 1}/{len(buckets)}: HTTP {status}")
        if status not in (200, 201, 202):
            print(json.dumps(payload, ensure_ascii=False)[:800])
            return 1
        jwt = payload.get("jwt") or (payload.get("result") or {}).get("jwt")
        if jwt:
            completion_jwt = jwt
    print("assets uploaded")

    version = subprocess.run(
        ["git", "rev-parse", "--short", "HEAD"], cwd=ROOT,
        capture_output=True, text=True,
    ).stdout.strip() or "dev"
    bindings = [
        {"name": "ASSETS", "type": "assets"},
        {"name": "DB", "type": "d1", "id": DB_ID},
        {"name": "AI", "type": "ai"},
        {"name": "APP_VERSION", "type": "plain_text", "text": version},
        {
            "name": "REMINDER_SCHEDULER",
            "type": "durable_object_namespace",
            "class_name": "ReminderScheduler",
        },
    ]
    meta = {
        "main_module": "worker.mjs",
        "compatibility_date": COMPAT_DATE,
        "bindings": bindings,
        "assets": {
            "jwt": completion_jwt,
            "config": {
                "html_handling": "auto-trailing-slash",
                "not_found_handling": "single-page-application",
                "run_worker_first": True,
            },
        },
        "observability": {"enabled": True},
    }
    # Durable Object class provisioning is a one-time migration. Only
    # send it while the namespace does not exist yet; re-sending
    # new_sqlite_classes for an existing class is an error, and the
    # namespace (with its alarms) must survive every later deploy.
    ns_status, ns_out = request(
        "GET", f"/accounts/{ACCOUNT_ID}/workers/durable_objects/namespaces"
    )
    namespaces = ns_out.get("result") or []
    have_class = any(
        ns.get("class") == "ReminderScheduler" and ns.get("script") == SCRIPT
        for ns in namespaces
    )
    print(f"DO namespaces: HTTP {ns_status}, ReminderScheduler present={have_class}")
    if not have_class:
        meta["migrations"] = {
            "new_tag": "v1",
            "steps": [{"new_sqlite_classes": ["ReminderScheduler"]}],
        }
        print("including DO migration (new_sqlite_classes: ReminderScheduler)")
    status, out = put_script(module, meta)
    print(f"deploy script: HTTP {status} success={out.get('success')}")
    if not out.get("success"):
        fail(out, "deploy script")
    res = out.get("result") or {}
    print(f"script id: {res.get('id')} modified: {res.get('modified_on')}")

    # Read settings back: all expected bindings (incl. the script-level
    # secrets, carried forward by the platform) must be present.
    s_status, s_out = request(
        "GET", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT}/settings"
    )
    bound = {
        b.get("name")
        for b in ((s_out.get("result") or {}).get("bindings") or [])
    }
    expected = {"ASSETS", "DB", "AI", "APP_VERSION", "REMINDER_SCHEDULER", *SECRET_NAMES}
    missing = expected - bound
    print(f"settings check: HTTP {s_status} bindings={sorted(bound)}")
    if missing:
        print(f"WARNING: missing bindings after deploy: {sorted(missing)}")
    # The DO namespace must exist after the deploy (created by the
    # migration above on first deploy, preserved afterwards).
    ns_status, ns_out = request(
        "GET", f"/accounts/{ACCOUNT_ID}/workers/durable_objects/namespaces"
    )
    namespaces = ns_out.get("result") or []
    have_class = any(
        ns.get("class") == "ReminderScheduler" and ns.get("script") == SCRIPT
        for ns in namespaces
    )
    print(f"post-deploy DO namespace check: HTTP {ns_status} present={have_class}")
    if not have_class:
        print("WARNING: ReminderScheduler namespace missing after deploy")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
