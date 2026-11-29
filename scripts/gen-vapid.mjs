#!/usr/bin/env node
// Generate a VAPID keypair for Web Push.
// Usage: node scripts/gen-vapid.mjs <output-jwk-path>
// Writes the PRIVATE JWK (JSON) to the given path with mode 0600 and
// prints ONLY the public key (base64url uncompressed point), which is
// not secret. Feed the JWK file to scripts/set-secrets.py --vapid and
// then delete it.
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";

const out = process.argv[2];
if (!out) {
  console.error("usage: gen-vapid.mjs <output-jwk-path>");
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const jwk = privateKey.export({ format: "jwk" });
writeFileSync(out, JSON.stringify(jwk), { mode: 0o600 });
const pub = publicKey.export({ format: "jwk" });
const point = Buffer.concat([
  Buffer.from([0x04]),
  Buffer.from(pub.x, "base64url"),
  Buffer.from(pub.y, "base64url"),
]);
console.log(`public key: ${point.toString("base64url")}`);
console.log(`private JWK written to ${out} (keep secret, delete after use)`);
