#!/usr/bin/env python3
"""Shared Cloudflare API helpers for the ops scripts in this repo.

Uses the custom.cloudflare connection's surrogate credentials (same
mechanism as Yunedia Tools' infra/deploy.py): the real API token is
never read by this code; the runtime swaps the surrogate for the token
on requests to api.cloudflare.com only.
"""
import json
import sys
import urllib.error
import urllib.request

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

ACCOUNT_ID = "bcfe08aa0c948734fe28c1b99e977b43"
ZONE_ID = "96015ab5e625d07d8f2c9c5c88b737e9"
BASE = "https://api.cloudflare.com/client/v4"
PROVIDER = "custom.cloudflare"
HOSTS = ["api.cloudflare.com"]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused, verify the endpoint")


def request(method, path, *, data=None, content_type=None):
    """API request via surrogate credentials. Returns (status, json)."""
    req = urllib.request.Request(BASE + path, data=data, method=method)
    if content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, PROVIDER, allowed_hosts=HOSTS)
    opener = urllib.request.build_opener(NoRedirect())
    try:
        with opener.open(req, timeout=120) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            return e.code, read_json_response(e)
        except Exception:
            return e.code, {"success": False, "errors": [{"message": f"HTTP {e.code}"}]}


def request_json(method, path, payload):
    return request(
        method,
        path,
        data=json.dumps(payload).encode(),
        content_type="application/json",
    )


def fail(out, what):
    print(f"error: {what}: {json.dumps(out.get('errors'), ensure_ascii=False)}")
    raise SystemExit(1)
