import { describe, expect, it } from "vitest";
import {
  parseCookies,
  pkceChallenge,
  pkceVerifier,
  serializeCookie,
  sha256Hex,
  signValue,
  verifySignedValue,
} from "../src/shared/session";

const SECRET = "test-secret-with-at-least-32-characters";

describe("signed values", () => {
  it("round-trips sign/verify", async () => {
    const signed = await signValue("session-token-123", SECRET);
    expect(await verifySignedValue(signed, SECRET)).toBe("session-token-123");
  });

  it("rejects tampered values and wrong secrets", async () => {
    const signed = await signValue("session-token-123", SECRET);
    const tampered = signed.replace("token", "tokem");
    expect(await verifySignedValue(tampered, SECRET)).toBeNull();
    expect(await verifySignedValue(signed, "another-secret-value-0123456789")).toBeNull();
    expect(await verifySignedValue("no-dot-here", SECRET)).toBeNull();
  });
});

describe("PKCE", () => {
  it("matches the RFC 7636 appendix B test vector", async () => {
    const challenge = await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
    expect(challenge).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("generates verifiers in the valid length range", () => {
    const v = pkceVerifier();
    expect(v.length).toBeGreaterThanOrEqual(43);
    expect(v.length).toBeLessThanOrEqual(128);
  });
});

describe("cookies and hashing", () => {
  it("serializes a hardened session cookie", () => {
    const c = serializeCookie("tm_session", "abc", { maxAge: 3600 });
    expect(c).toContain("tm_session=abc");
    expect(c).toContain("HttpOnly");
    expect(c).toContain("Secure");
    expect(c).toContain("SameSite=Lax");
    expect(c).toContain("Max-Age=3600");
  });

  it("parses a Cookie header", () => {
    expect(parseCookies("a=1; tm_session=x.y; b=2")).toEqual({
      a: "1",
      tm_session: "x.y",
      b: "2",
    });
    expect(parseCookies(null)).toEqual({});
  });

  it("sha256Hex is stable and hex", async () => {
    const h = await sha256Hex("hello");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await sha256Hex("hello")).toBe(h);
  });
});
