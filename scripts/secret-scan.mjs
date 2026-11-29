#!/usr/bin/env node
// Repository secret scan: fail if anything that looks like a live
// credential is present in tracked source areas. Run in CI and before
// deploys. Exits 1 with a file:line report (values are never printed,
// only the matched pattern name).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".wrangler"]);
const SKIP_FILES = new Set(["package-lock.json", "scripts/secret-scan.mjs"]);

const PATTERNS = [
  { name: "Google OAuth client secret", re: /GOCSPX-[A-Za-z0-9_-]{10,}/ },
  { name: "Private key block", re: /BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY/ },
  { name: "Cloudflare API token shape", re: /cfat_[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]{40,}.*cloudflare/i },
  { name: "AWS access key", re: /AKIA[0-9A-Z]{16}/ },
  { name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  {
    name: "Hardcoded secret assignment",
    re: /(?:CLIENT_SECRET|SESSION_SECRET|VAPID_PRIVATE_JWK|API_TOKEN)\s*[:=]\s*["'][^"']{8,}["']/,
  },
];

let failures = 0;

function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full);
    } else if (st.isFile()) {
      const rel = relative(ROOT, full);
      if (SKIP_FILES.has(rel)) continue;
      let text;
      try {
        text = readFileSync(full, "utf-8");
      } catch {
        continue; // binary
      }
      if (text.includes("\u0000")) continue;
      const lines = text.split("\n");
      lines.forEach((line, i) => {
        for (const p of PATTERNS) {
          if (p.re.test(line)) {
            console.log(`${rel}:${i + 1}: possible ${p.name}`);
            failures++;
          }
        }
      });
    }
  }
}

walk(ROOT);
if (failures > 0) {
  console.log(`secret-scan: ${failures} finding(s)`);
  process.exit(1);
}
console.log("secret-scan: clean");
