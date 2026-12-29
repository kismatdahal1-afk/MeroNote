import crypto from "crypto";
import type { Request, Response } from "express";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { env } from "../../config/env";

/**
 * Google OAuth provider primitives (Phase 3: intent-bound authorization-code
 * flow).
 *
 * Google only proves identity. The MeroNote session is issued separately via
 * `issueSession` — Google never becomes the session mechanism, and no Google
 * token is ever stored, logged, or returned to the client. Every transaction
 * binds a one-time state, a fixed intent, a nonce, and a PKCE S256 verifier
 * server-side before redirecting to Google.
 */

const STATE_BYTES = 32;
const NONCE_BYTES = 32;
const PKCE_VERIFIER_BYTES = 32;
/** OAuth state lifetime: short — the callback must arrive within minutes. */
export const STATE_MAX_AGE_MS = 10 * 60 * 1000;

/** Minimum identity scopes: OpenID + verified email + display name/photo. */
export const GOOGLE_SCOPES = ["openid", "email", "profile"] as const;

/** Single-use OAuth state cookie, scoped to the callback path. */
export const OAUTH_STATE_COOKIE = "meronote_oauth_state";

export interface GoogleIdentity {
  /** Google stable subject identifier → MeroNote `googleId`. */
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture?: string;
}

export type GoogleIdentityErrorReason = "invalid_token" | "unverified_email";

export class GoogleIdentityError extends Error {
  reason: GoogleIdentityErrorReason;

  constructor(reason: GoogleIdentityErrorReason, message: string) {
    super(message);
    this.name = "GoogleIdentityError";
    this.reason = reason;
  }
}

/** True when all three Google variables are configured. */
export function googleOAuthEnabled(): boolean {
  return Boolean(env.googleClientId && env.googleClientSecret && env.googleCallbackUrl);
}

function newOAuthClient(): OAuth2Client {
  return new OAuth2Client(env.googleClientId, env.googleClientSecret, env.googleCallbackUrl);
}

/** Fresh opaque OAuth state (kept raw only in the cookie, hashed in MongoDB). */
export function newOAuthState(): string {
  return crypto.randomBytes(STATE_BYTES).toString("hex");
}

/** Fresh OIDC nonce bound to the authorization request and ID token. */
export function newOAuthNonce(): string {
  return crypto.randomBytes(NONCE_BYTES).toString("hex");
}

export function hashOAuthState(state: string): string {
  return crypto.createHash("sha256").update(state).digest("hex");
}

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** PKCE S256 verifier/challenge pair (RFC 7636; base64url, no padding). */
export function createPkcePair(): PkcePair {
  const verifier = crypto.randomBytes(PKCE_VERIFIER_BYTES).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export interface BuildGoogleAuthUrlInput {
  state: string;
  nonce: string;
  codeChallenge: string;
}

/** Authorization URL for the fixed intent route. Exact configured callback. */
export function buildGoogleAuthUrl(input: BuildGoogleAuthUrlInput): string {
  return newOAuthClient().generateAuthUrl({
    access_type: "online",
    scope: [...GOOGLE_SCOPES],
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: CodeChallengeMethod.S256,
    nonce: input.nonce,
  });
}

function stateCookieFlags(): { httpOnly: true; sameSite: "none" | "lax"; secure: boolean; path: string } {
  return {
    httpOnly: true,
    // The callback is a cross-site GET from Google: production requires
    // None+Secure, mirroring the existing auth cookie ternaries.
    sameSite: env.nodeEnv === "production" ? "none" : "lax",
    secure: env.nodeEnv === "production",
    path: "/api/auth/google/callback",
  };
}

/** Bind an already-recorded state to this browser via an HttpOnly cookie. */
export function issueOAuthStateCookie(res: Response, state: string): void {
  res.cookie(OAUTH_STATE_COOKIE, state, { ...stateCookieFlags(), maxAge: STATE_MAX_AGE_MS });
}

export function readOAuthState(req: Request): string {
  const value: unknown = req.cookies?.[OAUTH_STATE_COOKIE];
  return typeof value === "string" ? value : "";
}

/** Single-use: consume (clear) before exchanging the authorization code. */
export function clearOAuthState(res: Response): void {
  res.clearCookie(OAUTH_STATE_COOKIE, stateCookieFlags());
}

/** Exchange the authorization code (with PKCE verifier). Returns the ID token only. */
export async function exchangeGoogleCode(code: string, codeVerifier: string): Promise<string> {
  const { tokens } = await newOAuthClient().getToken({ code, codeVerifier });
  const idToken = tokens.id_token;
  if (!idToken) throw new Error("Google did not return an identity token.");
  return idToken;
}

/**
 * Verify the Google ID token (signature via Google certs, audience, expiry,
 * issuer, nonce, verified email) and extract identity. Never trust
 * browser-supplied identity fields; everything comes from here. Raw tokens are
 * never logged or stored.
 */
export async function verifyGoogleIdentity(idToken: string, expectedNonce: string): Promise<GoogleIdentity> {
  if (!expectedNonce) throw new GoogleIdentityError("invalid_token", "Missing Google OAuth nonce.");

  const ticket = await newOAuthClient().verifyIdToken({ idToken, audience: env.googleClientId });
  const payload = ticket.getPayload();
  if (!payload) throw new GoogleIdentityError("invalid_token", "Invalid Google identity.");

  if (payload.iss !== "accounts.google.com" && payload.iss !== "https://accounts.google.com") {
    throw new GoogleIdentityError("invalid_token", "Invalid Google token issuer.");
  }
  if (payload.aud !== env.googleClientId) {
    throw new GoogleIdentityError("invalid_token", "Invalid Google token audience.");
  }
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) {
    throw new GoogleIdentityError("invalid_token", "Expired Google identity token.");
  }
  if (typeof payload.nonce !== "string" || !payload.nonce || payload.nonce !== expectedNonce) {
    throw new GoogleIdentityError("invalid_token", "Invalid Google OAuth nonce.");
  }

  const sub = payload.sub;
  const email = payload.email;
  if (typeof sub !== "string" || !sub || typeof email !== "string" || !email) {
    throw new GoogleIdentityError("invalid_token", "Invalid Google identity.");
  }
  if (payload.email_verified !== true) {
    throw new GoogleIdentityError("unverified_email", "Google email is not verified.");
  }

  const name = typeof payload.name === "string" ? payload.name : "";
  const picture = typeof payload.picture === "string" && payload.picture ? payload.picture : undefined;
  return { sub, email, emailVerified: true, name, picture };
}
