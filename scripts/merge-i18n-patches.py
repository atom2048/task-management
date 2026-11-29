#!/usr/bin/env python3
"""Merge translation patches from ~/workspace/.tmp/i18n-patches into
src/client/locales/*.json, verifying key sets and {placeholder} parity
against English before writing anything."""
import json
import re
import sys

PATCH_DIR = "/home/hatch/workspace/.tmp/i18n-patches"
LOCALES = ["en", "ja", "es", "fr", "de", "pt-BR", "ko", "zh-Hans", "zh-Hant", "hi", "ar", "id"]
ROOT = "/home/hatch/workspace/task-management"


def placeholders(s):
    return sorted(re.findall(r"\{(\w+)\}", s))


def main():
    en_new = json.load(open(f"{PATCH_DIR}/NEW_KEYS_EN.json", encoding="utf-8"))
    merged = {}
    problems = []
    for loc in LOCALES:
        path = f"{ROOT}/src/client/locales/{loc}.json"
        cur = json.load(open(path, encoding="utf-8"))
        if loc == "en":
            patch = dict(en_new)
        else:
            patch = json.load(open(f"{PATCH_DIR}/{loc}.json", encoding="utf-8"))
        round2 = json.load(open(f"{PATCH_DIR}/round2-{loc}.json", encoding="utf-8"))
        patch.update(round2)
        expected_new = set(en_new) | set(json.load(open(f"{PATCH_DIR}/round2-en.json", encoding="utf-8")))
        if set(patch) != expected_new:
            problems.append(f"{loc}: patch keys differ: missing={expected_new - set(patch)} extra={set(patch) - expected_new}")
            continue
        en_all = dict(en_new)
        en_all.update(json.load(open(f"{PATCH_DIR}/round2-en.json", encoding="utf-8")))
        for k, v in patch.items():
            if placeholders(v) != placeholders(en_all[k]):
                problems.append(f"{loc}:{k}: placeholders {placeholders(v)} != en {placeholders(en_all[k])}")
        cur.update(patch)
        merged[loc] = cur
    if problems:
        print("\n".join(problems))
        return 1
    # All locales must end with identical key sets.
    keysets = {loc: set(d) for loc, d in merged.items()}
    ref = keysets["en"]
    for loc, ks in keysets.items():
        if ks != ref:
            print(f"{loc}: key set mismatch vs en: missing={ref - ks} extra={ks - ref}")
            return 1
    for loc, d in merged.items():
        with open(f"{ROOT}/src/client/locales/{loc}.json", "w", encoding="utf-8") as f:
            json.dump(d, f, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    print(f"merged ok: {len(ref)} keys x {len(LOCALES)} locales")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
