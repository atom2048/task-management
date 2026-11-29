import { describe, expect, it } from "vitest";
import { buildGoogleAuthUrl } from "../src/worker/oauth";

describe("buildGoogleAuthUrl", () => {
  it("builds an authorization URL with PKCE and minimal scopes", () => {
    const url = new URL(
      buildGoogleAuthUrl({
        clientId: "client-123",
        redirectUri: "https://task-management.yunedia.com/auth/callback",
        state: "state-abc",
        codeChallenge: "challenge-xyz",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("client-123");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://task-management.yunedia.com/auth/callback",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("state")).toBe("state-abc");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-xyz");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  });
});
