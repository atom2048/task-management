// Google OAuth 2.0 (Authorization Code + PKCE) implemented with plain
// fetch — no OAuth library is needed for this flow, which keeps the
// Worker bundle dependency-free and auditable.
//
// Flow:
//   GET /auth/google   -> 302 to accounts.google.com with state + S256
//                         challenge; state/verifier kept in a signed,
//                         HttpOnly, 10-minute cookie.
//   GET /auth/callback -> verify state, POST code to the token endpoint,
//                         fetch OIDC userinfo, upsert the user, issue a
//                         D1-backed session cookie.

export interface GoogleTokens {
  access_token: string;
  id_token?: string;
  expires_in: number;
  token_type: string;
}

export interface GoogleProfile {
  sub: string;
  email: string;
  email_verified: boolean;
  name: string;
  picture?: string;
}

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";

export function buildGoogleAuthUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", params.clientId);
  u.searchParams.set("redirect_uri", params.redirectUri);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", "openid email profile");
  u.searchParams.set("state", params.state);
  u.searchParams.set("code_challenge", params.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("access_type", "online");
  u.searchParams.set("prompt", "select_account");
  return u.toString();
}

export async function exchangeCode(params: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<GoogleTokens> {
  const body = new URLSearchParams({
    code: params.code,
    client_id: params.clientId,
    client_secret: params.clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: "authorization_code",
    code_verifier: params.codeVerifier,
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new Error(`google token exchange failed: ${res.status}`);
  }
  return (await res.json()) as GoogleTokens;
}

export async function fetchProfile(accessToken: string): Promise<GoogleProfile> {
  const res = await fetch(USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`google userinfo failed: ${res.status}`);
  const p = (await res.json()) as Partial<GoogleProfile>;
  if (!p.sub || !p.email) throw new Error("google userinfo: missing sub/email");
  return {
    sub: p.sub,
    email: p.email,
    email_verified: p.email_verified === true,
    name: p.name ?? "",
    picture: p.picture,
  };
}
