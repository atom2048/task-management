import { describe, expect, it } from "vitest";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  verify as cryptoVerify,
} from "node:crypto";
import {
  b64urlDecode,
  b64urlEncode,
  encryptPushPayload,
  vapidJwt,
  vapidPublicKey,
  type VapidJwk,
} from "../src/shared/pushcrypto";

// Independent RFC 8291 decryption with node:crypto, used to verify the
// WebCrypto encryption byte-for-byte against a second implementation.
function decryptPush(body: Uint8Array, receiverPriv: Uint8Array, receiverPub: Uint8Array, auth: Uint8Array): string {
  const salt = body.subarray(0, 16);
  const idLen = body[20] as number;
  const senderPub = body.subarray(21, 21 + idLen);
  const ciphertext = body.subarray(21 + idLen);

  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(Buffer.from(receiverPriv));
  const secret = ecdh.computeSecret(Buffer.from(senderPub));

  const ikm = Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      auth,
      Buffer.concat([Buffer.from("WebPush: info\0"), Buffer.from(receiverPub), Buffer.from(senderPub)]),
      32,
    ),
  );
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));

  const tag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(Buffer.from(tag));
  const plain = Buffer.concat([decipher.update(Buffer.from(data)), decipher.final()]);
  // Strip padding: last non-zero byte is the 0x02 delimiter.
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0) end--;
  expect(plain[end - 1]).toBe(2);
  return plain.subarray(0, end - 1).toString("utf-8");
}

describe("Web Push encryption (RFC 8291)", () => {
  it("round-trips through an independent implementation", async () => {
    const receiver = createECDH("prime256v1");
    const receiverPub = receiver.generateKeys();
    const receiverPriv = receiver.getPrivateKey();
    const auth = new Uint8Array(16);
    crypto.getRandomValues(auth);

    const payload = JSON.stringify({ title: "Reminder: 牛乳", body: "Due today" });
    const body = await encryptPushPayload(
      new TextEncoder().encode(payload),
      b64urlEncode(new Uint8Array(receiverPub)),
      b64urlEncode(auth),
    );
    expect(body[20]).toBe(65); // sender key length
    const out = decryptPush(body, new Uint8Array(receiverPriv), new Uint8Array(receiverPub), auth);
    expect(out).toBe(payload);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("produces a verifiable ES256 JWT and the right public key", async () => {
    const ecdh = createECDH("prime256v1");
    const pub = ecdh.generateKeys();
    // Build a JWK from the raw key material via node:crypto's KeyObject.
    const { createPrivateKey } = await import("node:crypto");
    void createPrivateKey;
    const jwk: VapidJwk = {
      kty: "EC",
      crv: "P-256",
      x: b64urlEncode(new Uint8Array(pub.subarray(1, 33))),
      y: b64urlEncode(new Uint8Array(pub.subarray(33, 65))),
      d: b64urlEncode(new Uint8Array(ecdh.getPrivateKey())),
    };
    expect(vapidPublicKey(jwk)).toBe(b64urlEncode(new Uint8Array(pub)));

    const jwt = await vapidJwt("https://fcm.googleapis.com", "mailto:test@example.com", jwk);
    const [h, p, s] = jwt.split(".") as [string, string, string];
    const header = JSON.parse(Buffer.from(b64urlDecode(h)).toString("utf-8")) as { alg: string };
    expect(header.alg).toBe("ES256");
    const payload = JSON.parse(Buffer.from(b64urlDecode(p)).toString("utf-8")) as { aud: string; sub: string };
    expect(payload.aud).toBe("https://fcm.googleapis.com");
    const key = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y },
      format: "jwk",
    });
    const ok = cryptoVerify(
      "SHA256",
      Buffer.from(`${h}.${p}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(b64urlDecode(s)),
    );
    expect(ok).toBe(true);
  });
});
