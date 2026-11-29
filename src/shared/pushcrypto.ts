// Web Push protocol primitives (RFC 8291 message encryption +
// RFC 8292 VAPID), implemented on WebCrypto only — no dependencies.
//
// Encryption follows the aes128gcm content encoding:
//   body = salt(16) || record-size(4) || key-id length(1) ||
//          sender public key(65) || AES-128-GCM(plaintext || 0x02)
// Key schedule (all HKDF-SHA256):
//   IKM  = HKDF(salt=auth_secret, ikm=ECDH(sender, receiver),
//               info="WebPush: info\0" || receiver_pub || sender_pub)
//   CEK  = HKDF(salt=salt, ikm=IKM, info="Content-Encoding: aes128gcm\0", 16)
//   NONCE= HKDF(salt=salt, ikm=IKM, info="Content-Encoding: nonce\0", 12)

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

async function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
    key,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

const textEncoder = new TextEncoder();

// ------------------------------------------------------------------- VAPID

export interface VapidJwk {
  kty: string;
  crv: string;
  x: string;
  y: string;
  d: string;
}

/** Uncompressed P-256 public point (0x04 || X || Y), base64url. */
export function vapidPublicKey(jwk: VapidJwk): string {
  const point = concat(
    new Uint8Array([0x04]),
    b64urlDecode(jwk.x),
    b64urlDecode(jwk.y),
  );
  return b64urlEncode(point);
}

export async function vapidJwt(
  audience: string,
  subject: string,
  jwk: VapidJwk,
): Promise<string> {
  const header = { typ: "JWT", alg: "ES256" };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject,
  };
  const enc = (obj: unknown) => b64urlEncode(textEncoder.encode(JSON.stringify(obj)));
  const signingInput = `${enc(header)}.${enc(payload)}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    textEncoder.encode(signingInput) as BufferSource,
  );
  return `${signingInput}.${b64urlEncode(new Uint8Array(sig))}`;
}

// --------------------------------------------------------------- encryption

export async function encryptPushPayload(
  plaintext: Uint8Array,
  receiverPublicB64: string,
  authSecretB64: string,
): Promise<Uint8Array> {
  const receiverPublic = b64urlDecode(receiverPublicB64);
  const authSecret = b64urlDecode(authSecretB64);

  const senderPair = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const senderPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", senderPair.publicKey)) as ArrayBuffer,
  );
  const receiverKey = await crypto.subtle.importKey(
    "raw",
    receiverPublic as BufferSource,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: receiverKey } as unknown as Parameters<
        SubtleCrypto["deriveBits"]
      >[0],
      senderPair.privateKey,
      256,
    ),
  );

  const info = concat(
    textEncoder.encode("WebPush: info\0"),
    receiverPublic,
    senderPublic,
  );
  const ikm = await hkdf(ecdhSecret, authSecret, info, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(ikm, salt, textEncoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, textEncoder.encode("Content-Encoding: nonce\0"), 12);

  const record = concat(plaintext, new Uint8Array([0x02]));
  const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
    "encrypt",
  ]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, tagLength: 128 },
      aesKey,
      record as BufferSource,
    ),
  );

  const header = new Uint8Array(16 + 4 + 1 + senderPublic.length);
  header.set(salt, 0);
  const view = new DataView(header.buffer);
  view.setUint32(16, 4096, false); // record size
  header[20] = senderPublic.length;
  header.set(senderPublic, 21);
  return concat(header, ciphertext);
}

// -------------------------------------------------------------------- send

export interface PushSubscriptionData {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export async function sendPush(
  sub: PushSubscriptionData,
  payload: string,
  vapid: { privateJwk: VapidJwk; subject: string },
): Promise<number> {
  const audience = new URL(sub.endpoint).origin;
  const jwt = await vapidJwt(audience, vapid.subject, vapid.privateJwk);
  const body = await encryptPushPayload(textEncoder.encode(payload), sub.p256dh, sub.auth);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: `vapid t=${jwt}, k=${vapidPublicKey(vapid.privateJwk)}`,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "3600",
    },
    body: body as BodyInit,
  });
  return res.status;
}
