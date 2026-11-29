#!/usr/bin/env python3
"""Apply a D1 migration file to the production task-management-db.

Usage: apply-migration.py migrations/0001_init.sql [--dry-run]

Statements are split on semicolons at end of line (our migrations are
plain DDL with no semicolons inside string literals). Each statement is
posted to the D1 query endpoint and its result checked.
"""
import re
import sys

sys.path.insert(0, __file__.rsplit("/", 1)[0])
from cfutil import ACCOUNT_ID, fail, request_json

DB_ID = "6a0111b6-a3f5-46eb-8b42-cefe70d6afc1"


def split_statements(sql: str):
    # Strip line comments, then split on ';' followed by newline/EOF.
    lines = [ln for ln in sql.splitlines() if not ln.strip().startswith("--")]
    text = "\n".join(lines)
    parts = re.split(r";\s*(?:\n|$)", text)
    return [p.strip() for p in parts if p.strip()]


def main():
    path = sys.argv[1]
    dry = "--dry-run" in sys.argv
    sql = open(path, encoding="utf-8").read()
    stmts = split_statements(sql)
    print(f"{path}: {len(stmts)} statement(s)")
    for i, stmt in enumerate(stmts, 1):
        if dry:
            print(f"[{i}] {stmt[:80]}...")
            continue
        status, out = request_json(
            "POST",
            f"/accounts/{ACCOUNT_ID}/d1/database/{DB_ID}/query",
            {"sql": stmt},
        )
        if not out.get("success"):
            fail(out, f"statement {i} failed (HTTP {status})")
        print(f"[{i}] ok")
    print("migration applied")


if __name__ == "__main__":
    main()
