/**
 * Phase 3 Google OAuth tests (mocked provider boundary, isolated in-memory
 * MongoDB). Never touches live Google, production MongoDB, or real secrets.
 *
 * Covers provider primitives, fixed-intent start routes, one-time/expiring
 * OAuth transactions, CSRF state binding, PKCE/nonce binding, callback error
 * handling, Login vs Signup policy, OTP-gated Google account creation, and
 * normal MeroNote session issuance.
 */

import crypto from "crypto";
import { OAuth2Client } from "google-auth-library";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { env } from "../../config/env";
import { sendRegistrationOtpEmail } from "../../email/gmail";
import { OAuthTransaction } from "../../models/oauthTransaction.model";
import { PendingRegistration } from "../../models/pendingRegistration.model";
import { RefreshToken } from "../../models/refreshToken.model";
import { User } from "../../models/user.model";
import { googleCallback, googleLoginStart, googleSignupStart } from "../google/google.controller";
import {
  GOOGLE_SCOPES,
  GoogleIdentityError,
  OAUTH_STATE_COOKIE,
  STATE_MAX_AGE_MS,
  buildGoogleAuthUrl,
  clearOAuthState,
  createPkcePair,
  exchangeGoogleCode,
  googleOAuthEnabled,
  hashOAuthState,
  issueOAuthStateCookie,
  newOAuthNonce,
  newOAuthState,
  readOAuthState,
  verifyGoogleIdentity,
} from "../google/google.oauth";
import { consumeOAuthTransaction } from "../google/google.repository";
import {
  completeGoogleOAuth,
  sanitizeGooglePicture,
  startGoogleOAuth,
} from "../google/google.service";
import { hashOtp } from "../registration/otp";
import { verifyRegistration } from "../registration/registration.controller";
import { createPendingRegistration } from "../registration/otp.service";
import { hashPassword } from "../security/password";

vi.mock("../../email/gmail", () => ({ sendRegistrationOtpEmail: vi.fn() }));

const mockedSend = sendRegistrationOtpEmail as unknown as ReturnType<typeof vi.fn>;
let getTokenSpy: any;
let verifyIdTokenSpy: any;

interface CapturedCookie {
  value: string;
  options: Record<string, unknown>;
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  redirectUrl: string | null;
  redirectStatus: number | null;
  cookies: Record<string, CapturedCookie>;
  cleared: string[];
  clearedOptions: Record<string, Record<string, unknown> | undefined>;
  status(code: number): FakeRes;
  json(payload: unknown): void;
  redirect(url: string): void;
  redirect(status: number, url: string): void;
  cookie(name: string, value: string, options: Record<string, unknown>): void;
  clearCookie(name: string, options?: Record<string, unknown>): void;
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: null,
    redirectUrl: null,
    redirectStatus: null,
    cookies: {},
    cleared: [],
    clearedOptions: {},
    status(code: number): FakeRes {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown): void {
      res.body = payload;
    },
    redirect(urlOrStatus: string | number, url?: string): void {
      if (typeof urlOrStatus === "number") {
        res.redirectStatus = urlOrStatus;
        res.redirectUrl = url ?? null;
      } else {
        res.redirectStatus = 302;
        res.redirectUrl = urlOrStatus;
      }
    },
    cookie(name: string, value: string, options: Record<string, unknown>): void {
      res.cookies[name] = { value, options };
    },
    clearCookie(name: string, options?: Record<string, unknown>): void {
      res.cleared.push(name);
      res.clearedOptions[name] = options;
      delete res.cookies[name];
    },
  };
  return res;
}

function fakeReq(input: {
  query?: Record<string, unknown>;
  cookies?: Record<string, string>;
  body?: Record<string, unknown>;
} = {}): Request {
  return {
    query: input.query ?? {},
    cookies: input.cookies ?? {},
    body: input.body ?? {},
  } as unknown as Request;
}

const STATE_HASH_PATTERN = /^[0-9a-f]{64}$/;

function idTokenPayload(nonce: string, overrides: Record<string, unknown> = {}) {
  return {
    iss: "https://accounts.google.com",
    aud: env.googleClientId,
    exp: Math.floor(Date.now() / 1000) + 3600,
    sub: "google-sub-1",
    email: "guser@example.com",
    email_verified: true,
    name: "G User",
    picture: "https://pics.test/photo.png",
    nonce,
    ...overrides,
  };
}

function mockIdentity(nonce: string, overrides: Record<string, unknown> = {}): void {
  const payload = idTokenPayload(nonce, overrides);
  verifyIdTokenSpy.mockResolvedValue({ getPayload: () => payload });
}

async function begin(intent: "login" | "signup") {
  const started = await startGoogleOAuth(intent);
  const transaction = await OAuthTransaction.findOne({ stateHash: hashOAuthState(started.state) })
    .select("+codeVerifier")
    .exec();
  if (!transaction) throw new Error("Expected an OAuth transaction.");
  return {
    state: started.state,
    authUrl: started.authUrl,
    transaction,
    nonce: transaction.nonce,
    verifier: transaction.codeVerifier,
  };
}

async function runCallback(
  intent: "login" | "signup",
  overrides: Record<string, unknown> = {},
) {
  const flow = await begin(intent);
  mockIdentity(flow.nonce, overrides);
  const res = fakeRes();
  await googleCallback(
    fakeReq({
      query: { code: "auth-code", state: flow.state },
      cookies: { [OAUTH_STATE_COOKIE]: flow.state },
    }),
    res as unknown as Response,
  );
  return { flow, res };
}

function lastSentOtp(): { to: string; otp: string } {
  const calls = mockedSend.mock.calls;
  return calls[calls.length - 1][0] as { to: string; otp: string };
}

let mongo: MongoMemoryServer;
const savedEnv = { ...env };
const savedPepper = process.env.OTP_PEPPER;
const savedJwtSecret = process.env.JWT_SECRET;

beforeAll(async () => {
  process.env.OTP_PEPPER = "google-test-pepper";
  process.env.JWT_SECRET = "google-test-jwt-secret";
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await User.ensureIndexes();
  await RefreshToken.ensureIndexes();
  await PendingRegistration.ensureIndexes();
  await OAuthTransaction.ensureIndexes();
  env.clientUrl = "https://app.test";
  env.googleClientId = "test-client-id";
  env.googleClientSecret = "test-client-secret";
  env.googleCallbackUrl = "https://api.test/api/auth/google/callback";
  env.jwtSecret = "google-test-jwt-secret";
  env.jwtExpiresDays = 7;
  env.nodeEnv = "test";
  getTokenSpy = vi.spyOn(OAuth2Client.prototype, "getToken");
  verifyIdTokenSpy = vi.spyOn(OAuth2Client.prototype, "verifyIdToken");
}, 60000);

afterAll(async () => {
  Object.assign(env, savedEnv);
  if (savedPepper === undefined) delete process.env.OTP_PEPPER;
  else process.env.OTP_PEPPER = savedPepper;
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedJwtSecret;
  getTokenSpy?.mockRestore();
  verifyIdTokenSpy?.mockRestore();
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await User.deleteMany({});
  await RefreshToken.deleteMany({});
  await PendingRegistration.deleteMany({});
  await OAuthTransaction.deleteMany({});
  vi.clearAllMocks();
  mockedSend.mockReset();
  mockedSend.mockResolvedValue(undefined);
  getTokenSpy.mockReset();
  getTokenSpy.mockResolvedValue({ tokens: { id_token: "id-token" } });
  verifyIdTokenSpy.mockReset();
  env.clientUrl = "https://app.test";
  env.googleClientId = "test-client-id";
  env.googleClientSecret = "test-client-secret";
  env.googleCallbackUrl = "https://api.test/api/auth/google/callback";
  env.jwtSecret = "google-test-jwt-secret";
  env.jwtExpiresDays = 7;
  env.nodeEnv = "test";
});

describe("google provider primitives", () => {
  it("builds an authorization URL with PKCE, nonce, state, and minimum scopes", () => {
    const url = new URL(
      buildGoogleAuthUrl({ state: "state-123", nonce: "nonce-456", codeChallenge: "challenge-789" }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("test-client-id");
    expect(url.searchParams.get("redirect_uri")).toBe("https://api.test/api/auth/google/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining([...GOOGLE_SCOPES]));
    expect(url.searchParams.get("state")).toBe("state-123");
    expect(url.searchParams.get("nonce")).toBe("nonce-456");
    expect(url.searchParams.get("code_challenge")).toBe("challenge-789");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("access_type")).toBe("online");
  });

  it("generates opaque state/nonce values and a valid PKCE S256 pair", () => {
    const first = newOAuthState();
    const second = newOAuthState();
    expect(first).toMatch(STATE_HASH_PATTERN);
    expect(second).toMatch(STATE_HASH_PATTERN);
    expect(first).not.toBe(second);
    expect(newOAuthNonce()).toMatch(STATE_HASH_PATTERN);
    expect(hashOAuthState(first)).toBe(crypto.createHash("sha256").update(first).digest("hex"));

    const pair = createPkcePair();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pair.challenge).toBe(crypto.createHash("sha256").update(pair.verifier).digest("base64url"));
  });

  it("binds the state cookie to the callback path with safe flags", () => {
    const state = newOAuthState();
    const res = fakeRes();
    issueOAuthStateCookie(res as unknown as Response, state);
    const cookie = res.cookies[OAUTH_STATE_COOKIE];
    expect(cookie.value).toBe(state);
    expect(cookie.options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      secure: false,
      path: "/api/auth/google/callback",
      maxAge: STATE_MAX_AGE_MS,
    });
    expect(readOAuthState(fakeReq({ cookies: { [OAUTH_STATE_COOKIE]: state } }))).toBe(state);
    expect(readOAuthState(fakeReq({ cookies: { [OAUTH_STATE_COOKIE]: 123 as unknown as string } }))).toBe("");
    expect(readOAuthState(fakeReq())).toBe("");

    clearOAuthState(res as unknown as Response);
    expect(res.cleared).toContain(OAUTH_STATE_COOKIE);
    expect(res.clearedOptions[OAUTH_STATE_COOKIE]).toMatchObject({ path: "/api/auth/google/callback" });
  });

  it("uses SameSite=None + Secure in production and clears with the same flags", () => {
    env.nodeEnv = "production";
    const res = fakeRes();
    issueOAuthStateCookie(res as unknown as Response, newOAuthState());
    expect(res.cookies[OAUTH_STATE_COOKIE].options).toMatchObject({
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/api/auth/google/callback",
    });
    clearOAuthState(res as unknown as Response);
    expect(res.clearedOptions[OAUTH_STATE_COOKIE]).toMatchObject({
      httpOnly: true,
      sameSite: "none",
      secure: true,
      path: "/api/auth/google/callback",
    });
  });

  it("reports configuration availability only when all three variables exist", () => {
    expect(googleOAuthEnabled()).toBe(true);
    env.googleClientId = "";
    expect(googleOAuthEnabled()).toBe(false);
    env.googleClientId = "test-client-id";
    env.googleClientSecret = "";
    expect(googleOAuthEnabled()).toBe(false);
    env.googleClientSecret = "test-client-secret";
    env.googleCallbackUrl = "";
    expect(googleOAuthEnabled()).toBe(false);
  });

  it("accepts only https profile picture URLs up to the storage limit", () => {
    expect(sanitizeGooglePicture("https://pics.test/a.png")).toBe("https://pics.test/a.png");
    for (const invalid of [
      undefined,
      "",
      "http://pics.test/a.png",
      "data:image/png;base64,aaaa",
      "javascript:alert(1)",
      "not a url",
      `https://pics.test/${"p".repeat(2048)}`,
    ]) {
      expect(sanitizeGooglePicture(invalid)).toBeUndefined();
    }
  });

  it("exchanges the code with the PKCE verifier and requires an ID token", async () => {
    await expect(exchangeGoogleCode("auth-code", "pkce-verifier")).resolves.toBe("id-token");
    expect(getTokenSpy).toHaveBeenCalledWith({ code: "auth-code", codeVerifier: "pkce-verifier" });
    getTokenSpy.mockResolvedValueOnce({ tokens: { access_token: "only-access" } });
    await expect(exchangeGoogleCode("auth-code", "pkce-verifier")).rejects.toThrow(
      "Google did not return an identity token.",
    );
  });

  it("verifies Google ID token claims and binds the expected nonce", async () => {
    mockIdentity("nonce-1");
    await expect(verifyGoogleIdentity("id-token", "nonce-1")).resolves.toEqual({
      sub: "google-sub-1",
      email: "guser@example.com",
      emailVerified: true,
      name: "G User",
      picture: "https://pics.test/photo.png",
    });
    expect(verifyIdTokenSpy).toHaveBeenCalledWith({
      idToken: "id-token",
      audience: "test-client-id",
    });
  });

  it("rejects missing payload, bad issuer/audience/expiry/nonce/identity, and unverified email", async () => {
    const base = idTokenPayload("nonce-1");
    const invalidCases: Array<{ label: string; payload: Record<string, unknown>; reason: string }> = [
      { label: "issuer", payload: { ...base, iss: "https://evil.test" }, reason: "invalid_token" },
      { label: "audience", payload: { ...base, aud: "other-client" }, reason: "invalid_token" },
      { label: "expired", payload: { ...base, exp: Math.floor(Date.now() / 1000) - 60 }, reason: "invalid_token" },
      { label: "missing expiry", payload: { ...base, exp: undefined }, reason: "invalid_token" },
      { label: "wrong nonce", payload: { ...base, nonce: "other-nonce" }, reason: "invalid_token" },
      { label: "missing nonce", payload: { ...base, nonce: undefined }, reason: "invalid_token" },
      { label: "missing sub", payload: { ...base, sub: "" }, reason: "invalid_token" },
      { label: "missing email", payload: { ...base, email: "" }, reason: "invalid_token" },
      { label: "unverified email", payload: { ...base, email_verified: false }, reason: "unverified_email" },
    ];
    for (const testCase of invalidCases) {
      verifyIdTokenSpy.mockResolvedValue({ getPayload: () => testCase.payload });
      const error = await verifyGoogleIdentity("id-token", "nonce-1").catch((err: unknown) => err);
      expect(error, testCase.label).toBeInstanceOf(GoogleIdentityError);
      expect((error as GoogleIdentityError).reason, testCase.label).toBe(testCase.reason);
    }

    verifyIdTokenSpy.mockResolvedValue({ getPayload: () => null });
    expect(await verifyGoogleIdentity("id-token", "nonce-1").catch((err: unknown) => err)).toMatchObject({
      reason: "invalid_token",
    });
    await expect(verifyGoogleIdentity("id-token", "")).rejects.toMatchObject({ reason: "invalid_token" });
  });
});

describe("GET /api/auth/google/login and /signup", () => {
  it("returns 503 JSON without cookie or transaction when Google OAuth is unconfigured", async () => {
    env.googleCallbackUrl = "";
    for (const handler of [googleLoginStart, googleSignupStart]) {
      const res = fakeRes();
      await handler(fakeReq(), res as unknown as Response);
      expect(res.statusCode).toBe(503);
      expect(res.body).toEqual({ status: "error", message: "Google sign-in is not available right now." });
      expect(res.cookies).toEqual({});
      expect(res.redirectUrl).toBeNull();
    }
    expect(await OAuthTransaction.countDocuments()).toBe(0);
  });

  it("starts Login with a hashed one-time transaction bound to PKCE and nonce", async () => {
    const res = fakeRes();
    await googleLoginStart(fakeReq(), res as unknown as Response);
    expect(res.redirectStatus).toBe(302);
    const url = new URL(res.redirectUrl ?? "");
    const state = res.cookies[OAUTH_STATE_COOKIE]?.value ?? "";
    expect(state).toMatch(STATE_HASH_PATTERN);
    expect(url.searchParams.get("state")).toBe(state);

    const transaction = await OAuthTransaction.findOne({ stateHash: hashOAuthState(state) })
      .select("+codeVerifier")
      .exec();
    expect(transaction).not.toBeNull();
    expect(transaction?.intent).toBe("login");
    expect(transaction?.stateHash).toBe(hashOAuthState(state));
    expect(transaction?.stateHash).not.toBe(state);
    expect(url.searchParams.get("nonce")).toBe(transaction?.nonce);
    expect(url.searchParams.get("code_challenge")).toBe(
      crypto.createHash("sha256").update(transaction?.codeVerifier ?? "").digest("base64url"),
    );
    expect(transaction ? transaction.expiresAt.getTime() - Date.now() : 0).toBeGreaterThan(
      STATE_MAX_AGE_MS - 5000,
    );
    expect(Object.keys(res.cookies)).toEqual([OAUTH_STATE_COOKIE]);
    expect(await User.countDocuments()).toBe(0);
  });

  it("starts Signup with its own fixed intent transaction", async () => {
    const res = fakeRes();
    await googleSignupStart(fakeReq(), res as unknown as Response);
    const state = res.cookies[OAUTH_STATE_COOKIE]?.value ?? "";
    const transaction = await OAuthTransaction.findOne({ stateHash: hashOAuthState(state) }).exec();
    expect(transaction?.intent).toBe("signup");
    expect(new URL(res.redirectUrl ?? "").searchParams.get("state")).toBe(state);
  });

  it("returns a generic 500 without setting a state cookie if transaction persistence fails", async () => {
    const spy = vi.spyOn(OAuthTransaction, "create").mockRejectedValueOnce(new Error("db unavailable"));
    const res = fakeRes();
    await googleLoginStart(fakeReq(), res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ status: "error", message: "Internal server error." });
    expect(res.cookies).toEqual({});
    spy.mockRestore();
  });
});

describe("GET /api/auth/google/callback state and provider failures", () => {
  it("rejects missing, mismatched, and expired state without exchanging the code", async () => {
    const missing = fakeRes();
    await googleCallback(
      fakeReq({ query: { code: "auth-code" } }),
      missing as unknown as Response,
    );
    expect(missing.redirectUrl).toBe("https://app.test/login?error=google_invalid_state");
    expect(missing.cleared).toContain(OAUTH_STATE_COOKIE);

    const active = await begin("login");
    const mismatch = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: active.state },
        cookies: { [OAUTH_STATE_COOKIE]: "f".repeat(64) },
      }),
      mismatch as unknown as Response,
    );
    expect(mismatch.redirectUrl).toBe("https://app.test/login?error=google_invalid_state");
    expect(getTokenSpy).not.toHaveBeenCalled();

    const expired = await begin("login");
    await OAuthTransaction.updateOne(
      { _id: expired.transaction._id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    ).exec();
    const expiredRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: expired.state },
        cookies: { [OAUTH_STATE_COOKIE]: expired.state },
      }),
      expiredRes as unknown as Response,
    );
    expect(expiredRes.redirectUrl).toBe("https://app.test/login?error=google_invalid_state");
    expect(getTokenSpy).not.toHaveBeenCalled();
    expect(await User.countDocuments()).toBe(0);
  });

  it("handles provider denial without touching identity and with an allowlisted error", async () => {
    const flow = await begin("login");
    const res = fakeRes();
    await googleCallback(
      fakeReq({
        query: { error: "<script>alert(1)</script>", state: flow.state },
        cookies: { [OAUTH_STATE_COOKIE]: flow.state },
      }),
      res as unknown as Response,
    );
    const redirect = new URL(res.redirectUrl ?? "");
    expect(redirect.origin + redirect.pathname).toBe("https://app.test/login");
    expect(redirect.searchParams.get("error")).toBe("google_denied");
    expect(res.redirectUrl).not.toContain("script");
    expect(res.cleared).toContain(OAUTH_STATE_COOKIE);
    expect(getTokenSpy).not.toHaveBeenCalled();
    expect(await OAuthTransaction.countDocuments()).toBe(0);
  });

  it("consumes the transaction and fails safely on a missing code, exchange error, or verification error", async () => {
    const missingCode = await begin("signup");
    const missingRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { state: missingCode.state },
        cookies: { [OAUTH_STATE_COOKIE]: missingCode.state },
      }),
      missingRes as unknown as Response,
    );
    expect(missingRes.redirectUrl).toBe("https://app.test/register?error=google_failed");
    expect(await OAuthTransaction.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();

    const exchangeFail = await begin("login");
    getTokenSpy.mockRejectedValueOnce(new Error("invalid_grant"));
    const exchangeRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "bad-code", state: exchangeFail.state },
        cookies: { [OAUTH_STATE_COOKIE]: exchangeFail.state },
      }),
      exchangeRes as unknown as Response,
    );
    expect(exchangeRes.redirectUrl).toBe("https://app.test/login?error=google_failed");
    expect(await OAuthTransaction.countDocuments()).toBe(0);
    expect(await User.countDocuments()).toBe(0);

    const verifyFail = await begin("signup");
    verifyIdTokenSpy.mockRejectedValueOnce(new Error("bad signature"));
    const verifyRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: verifyFail.state },
        cookies: { [OAUTH_STATE_COOKIE]: verifyFail.state },
      }),
      verifyRes as unknown as Response,
    );
    expect(verifyRes.redirectUrl).toBe("https://app.test/register?error=google_failed");
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(0);
  });

  it("maps an unverified Google email to google_unverified_email without account side effects", async () => {
    const flow = await begin("login");
    mockIdentity(flow.nonce, { email_verified: false });
    const res = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: flow.state },
        cookies: { [OAUTH_STATE_COOKIE]: flow.state },
      }),
      res as unknown as Response,
    );
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_unverified_email");
    expect(res.cookies.meronote_session).toBeUndefined();
    expect(res.cookies.meronote_refresh).toBeUndefined();
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(0);
  });

  it("consumes state exactly once: replay of a signup callback creates no duplicate pending or email", async () => {
    const { flow, res } = await runCallback("signup", {
      sub: "sub-replay",
      email: "replay@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register/verify?email=replay%40example.com");
    expect(await PendingRegistration.countDocuments()).toBe(1);
    expect(mockedSend).toHaveBeenCalledTimes(1);

    const replay = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: flow.state },
        cookies: { [OAUTH_STATE_COOKIE]: flow.state },
      }),
      replay as unknown as Response,
    );
    expect(replay.redirectUrl).toBe("https://app.test/login?error=google_invalid_state");
    expect(await PendingRegistration.countDocuments()).toBe(1);
    expect(mockedSend).toHaveBeenCalledTimes(1);
  });

  it("never accepts browser-supplied intent: a login state cannot create a signup", async () => {
    const flow = await begin("login");
    mockIdentity(flow.nonce, { email: "never-created@example.com" });
    const result = await completeGoogleOAuth({
      code: "auth-code",
      state: flow.state,
      storedState: flow.state,
      providerError: "",
    });
    expect(result).toMatchObject({
      status: "failure",
      code: "google_not_registered",
      intent: "login",
    });
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
  });
});

describe("Google Login policy (existing Google accounts only)", () => {
  it("authenticates by stable sub and issues the normal MeroNote session", async () => {
    const existing = await User.create({
      name: "Original Name",
      email: "old@example.com",
      authProvider: "google",
      googleId: "sub-stable",
      profileImageUrl: "https://pics.test/original.png",
    });
    const { res } = await runCallback("login", {
      sub: "sub-stable",
      email: "changed@example.com",
      name: "Changed Name",
      picture: "https://pics.test/new.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/");
    expect(res.cleared).toContain(OAUTH_STATE_COOKIE);
    expect(res.cookies.meronote_session?.options.httpOnly).toBe(true);
    expect(res.cookies.meronote_refresh?.options.httpOnly).toBe(true);
    expect(res.cookies.meronote_csrf?.options.httpOnly).toBe(false);
    expect(await RefreshToken.countDocuments({ userId: existing._id })).toBe(1);

    const doc = await User.findById(existing._id).select("+passwordHash").lean().exec();
    expect(doc).toMatchObject({
      email: "old@example.com",
      name: "Original Name",
      profileImageUrl: "https://pics.test/original.png",
      googleId: "sub-stable",
    });
    expect((doc as { passwordHash?: string } | null)?.passwordHash).toBeUndefined();
    expect(await User.countDocuments()).toBe(1);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(await OAuthTransaction.countDocuments()).toBe(0);
  });

  it("rejects an unknown Google identity without creating a User, pending record, or email", async () => {
    const { res } = await runCallback("login", {
      sub: "sub-unknown",
      email: "unknown@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_not_registered");
    expect(res.cookies.meronote_session).toBeUndefined();
    expect(res.cookies.meronote_refresh).toBeUndefined();
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("rejects a password-owned email and a Google email bound to another sub without linking", async () => {
    await User.create({
      name: "Manual",
      email: "password@example.com",
      authProvider: "password",
      passwordHash: "manual-hash",
    });
    await User.create({
      name: "Other Google",
      email: "other@example.com",
      authProvider: "google",
      googleId: "sub-original",
    });

    const passwordRes = fakeRes();
    const passwordFlow = await begin("login");
    mockIdentity(passwordFlow.nonce, { sub: "sub-new", email: "PASSWORD@EXAMPLE.COM" });
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: passwordFlow.state },
        cookies: { [OAUTH_STATE_COOKIE]: passwordFlow.state },
      }),
      passwordRes as unknown as Response,
    );
    expect(passwordRes.redirectUrl).toBe("https://app.test/login?error=google_email_registered");
    expect(passwordRes.cookies.meronote_session).toBeUndefined();

    const conflictRes = fakeRes();
    const conflictFlow = await begin("login");
    mockIdentity(conflictFlow.nonce, { sub: "sub-new", email: "OTHER@EXAMPLE.COM" });
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: conflictFlow.state },
        cookies: { [OAUTH_STATE_COOKIE]: conflictFlow.state },
      }),
      conflictRes as unknown as Response,
    );
    expect(conflictRes.redirectUrl).toBe("https://app.test/login?error=google_conflict");
    expect(conflictRes.cookies.meronote_session).toBeUndefined();

    const passwordUser = await User.findOne({ email: "password@example.com" })
      .select("+passwordHash")
      .lean()
      .exec();
    expect(passwordUser).toMatchObject({ authProvider: "password", passwordHash: "manual-hash" });
    expect((passwordUser as { googleId?: string } | null)?.googleId).toBeUndefined();
    const googleUser = await User.findOne({ email: "other@example.com" }).lean().exec();
    expect(googleUser?.googleId).toBe("sub-original");
    expect(await User.countDocuments()).toBe(2);
  });
});

describe("Google Signup policy (OTP-gated new accounts only)", () => {
  it("stages a pending Google registration and sends an OTP without creating a User or session", async () => {
    const { res } = await runCallback("signup", {
      sub: "sub-new",
      email: " New.User@Example.COM ",
      email_verified: true,
      name: "  New User  ",
      picture: "https://pics.test/photo.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/register/verify?email=new.user%40example.com");
    expect(res.cleared).toContain(OAUTH_STATE_COOKIE);
    expect(res.cookies.meronote_session).toBeUndefined();
    expect(res.cookies.meronote_refresh).toBeUndefined();
    expect(res.cookies.meronote_csrf).toBeUndefined();

    expect(mockedSend).toHaveBeenCalledTimes(1);
    const sent = lastSentOtp();
    expect(sent.to).toBe("new.user@example.com");
    expect(sent.otp).toMatch(/^\d{6}$/);

    const pending = await PendingRegistration.findOne({ email: "new.user@example.com" })
      .select("+otpHash +otpSalt +passwordHash")
      .exec();
    expect(pending).not.toBeNull();
    expect(pending).toMatchObject({
      name: "New User",
      email: "new.user@example.com",
      authProvider: "google",
      googleId: "sub-new",
      profileImageUrl: "https://pics.test/photo.png",
      attempts: 0,
      maxAttempts: 5,
      sendCount: 1,
    });
    expect(pending?.passwordHash).toBeUndefined();
    expect(pending?.otpHash).toBe(hashOtp(sent.otp, pending?.otpSalt as string));
    expect(pending?.otpHash).not.toContain(sent.otp);
    expect(await User.countDocuments()).toBe(0);
    expect(await RefreshToken.countDocuments()).toBe(0);
    expect(await OAuthTransaction.countDocuments()).toBe(0);
  });

  it("falls back to the email local part and drops non-https pictures", async () => {
    const { res } = await runCallback("signup", {
      sub: "sub-fallback",
      email: "local.part@example.com",
      name: "   ",
      picture: "http://pics.test/photo.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/register/verify?email=local.part%40example.com");
    const pending = await PendingRegistration.findOne({ email: "local.part@example.com" }).lean().exec();
    expect(pending?.name).toBe("local.part");
    expect(pending?.profileImageUrl).toBeUndefined();
  });

  it("rejects an existing Google identity on Signup without sending or staging", async () => {
    await User.create({
      name: "Existing",
      email: "existing@example.com",
      authProvider: "google",
      googleId: "sub-existing",
    });
    const { res } = await runCallback("signup", {
      sub: "sub-existing",
      email: "different@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register?error=google_signup_exists");
    expect(res.cookies.meronote_session).toBeUndefined();
    expect(await User.countDocuments()).toBe(1);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("rejects password-owned and other-Google-owned emails on Signup", async () => {
    await User.create({
      name: "Manual",
      email: "manual@example.com",
      authProvider: "password",
      passwordHash: "hash",
    });
    await User.create({
      name: "Google",
      email: "google@example.com",
      authProvider: "google",
      googleId: "sub-other",
    });
    const passwordFlow = await begin("signup");
    mockIdentity(passwordFlow.nonce, { sub: "sub-new", email: "MANUAL@EXAMPLE.COM" });
    const passwordRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: passwordFlow.state },
        cookies: { [OAUTH_STATE_COOKIE]: passwordFlow.state },
      }),
      passwordRes as unknown as Response,
    );
    expect(passwordRes.redirectUrl).toBe("https://app.test/register?error=google_email_registered");

    const googleFlow = await begin("signup");
    mockIdentity(googleFlow.nonce, { sub: "sub-new", email: "GOOGLE@EXAMPLE.COM" });
    const googleRes = fakeRes();
    await googleCallback(
      fakeReq({
        query: { code: "auth-code", state: googleFlow.state },
        cookies: { [OAUTH_STATE_COOKIE]: googleFlow.state },
      }),
      googleRes as unknown as Response,
    );
    expect(googleRes.redirectUrl).toBe("https://app.test/register?error=google_conflict");
    expect(await User.countDocuments()).toBe(2);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("rejects a conflicting pending password registration without converting or overwriting it", async () => {
    const passwordHash = await hashPassword("Correct-horse-8@");
    const pending = await createPendingRegistration({
      name: "Manual Pending",
      email: "pending@example.com",
      passwordHash,
    });
    const { res } = await runCallback("signup", {
      sub: "sub-pending",
      email: "pending@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register?error=google_pending_conflict");
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await User.countDocuments()).toBe(0);
    const stored = await PendingRegistration.findById(pending.pendingId)
      .select("+passwordHash +otpHash +otpSalt")
      .exec();
    expect(stored).toMatchObject({ authProvider: "password", name: "Manual Pending" });
    expect(stored?.googleId).toBeUndefined();
    expect(stored?.passwordHash).toBe(passwordHash);
    expect(stored?.otpHash).toBe(hashOtp(pending.otp, stored?.otpSalt ?? ""));
  });

  it("rate-limits a same-identity pending signup during cooldown and rotates OTP after cooldown", async () => {
    const first = await runCallback("signup", {
      sub: "sub-rotate",
      email: "rotate@example.com",
      name: "First Name",
      picture: "https://pics.test/first.png",
    });
    expect(first.res.redirectUrl).toBe("https://app.test/register/verify?email=rotate%40example.com");
    const firstOtp = lastSentOtp();
    const before = await PendingRegistration.findOne({ email: "rotate@example.com" })
      .select("+otpHash +otpSalt")
      .exec();

    const cooldown = await runCallback("signup", {
      sub: "sub-rotate",
      email: "rotate@example.com",
      name: "Cooldown Name",
    });
    expect(cooldown.res.redirectUrl).toBe("https://app.test/register?error=google_signup_rate_limited");
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const duringCooldown = await PendingRegistration.findOne({ email: "rotate@example.com" }).lean().exec();
    expect(duringCooldown?.name).toBe("First Name");

    await PendingRegistration.updateOne(
      { email: "rotate@example.com" },
      { $set: { resendAvailableAt: new Date(Date.now() - 1000) } },
    ).exec();
    const rotated = await runCallback("signup", {
      sub: "sub-rotate",
      email: "rotate@example.com",
      name: "Second Name",
      picture: "https://pics.test/second.png",
    });
    expect(rotated.res.redirectUrl).toBe("https://app.test/register/verify?email=rotate%40example.com");
    expect(mockedSend).toHaveBeenCalledTimes(2);
    const secondOtp = lastSentOtp();
    expect(secondOtp.otp).not.toBe(firstOtp.otp);

    const after = await PendingRegistration.findOne({ email: "rotate@example.com" })
      .select("+otpHash +otpSalt")
      .exec();
    expect(after).toMatchObject({
      authProvider: "google",
      googleId: "sub-rotate",
      name: "Second Name",
      profileImageUrl: "https://pics.test/second.png",
      sendCount: 2,
    });
    expect(after?.otpHash).not.toBe(before?.otpHash);
    expect(after?.otpHash).toBe(hashOtp(secondOtp.otp, after?.otpSalt as string));
    expect(after?.otpHash).not.toBe(hashOtp(firstOtp.otp, after?.otpSalt as string));
    expect(await PendingRegistration.countDocuments()).toBe(1);
    expect(await User.countDocuments()).toBe(0);
  });

  it("rolls back the pending record and returns google_signup_email_failed when mail delivery fails", async () => {
    mockedSend.mockRejectedValueOnce(new Error("smtp secret detail"));
    const { res } = await runCallback("signup", {
      sub: "sub-mail-fail",
      email: "mailfail@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register?error=google_signup_email_failed");
    expect(res.redirectUrl).not.toContain("smtp");
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(await User.countDocuments()).toBe(0);
    expect(await RefreshToken.countDocuments()).toBe(0);
  });

  it("creates the Google user only after OTP verification and rejects OTP replay", async () => {
    const { res: signupRes, flow } = await runCallback("signup", {
      sub: "sub-verify",
      email: "verify-google@example.com",
      name: "OTP Google",
      picture: "https://pics.test/otp.png",
    });
    expect(signupRes.redirectUrl).toBe(
      "https://app.test/register/verify?email=verify-google%40example.com",
    );
    const sent = lastSentOtp();
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(1);

    const wrongRes = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "verify-google@example.com", otp: "000000" } }),
      wrongRes as unknown as Response,
    );
    expect(wrongRes.statusCode).toBe(400);
    expect(wrongRes.cookies.meronote_session).toBeUndefined();
    expect(await User.countDocuments()).toBe(0);

    const okRes = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "verify-google@example.com", otp: sent.otp } }),
      okRes as unknown as Response,
    );
    expect(okRes.statusCode).toBe(201);
    expect(okRes.cookies.meronote_session?.options.httpOnly).toBe(true);
    expect(okRes.cookies.meronote_refresh?.options.httpOnly).toBe(true);
    expect(okRes.cookies.meronote_csrf?.options.httpOnly).toBe(false);

    const created = await User.findOne({ email: "verify-google@example.com" })
      .select("+passwordHash")
      .lean()
      .exec();
    expect(created).toMatchObject({
      name: "OTP Google",
      email: "verify-google@example.com",
      authProvider: "google",
      googleId: "sub-verify",
      profileImageUrl: "https://pics.test/otp.png",
      role: "USER",
    });
    expect((created as { passwordHash?: string } | null)?.passwordHash).toBeUndefined();
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(await OAuthTransaction.countDocuments()).toBe(0);

    const replayRes = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "verify-google@example.com", otp: sent.otp } }),
      replayRes as unknown as Response,
    );
    expect(replayRes.statusCode).toBe(400);
    expect(replayRes.cookies.meronote_session).toBeUndefined();
    expect(await User.countDocuments()).toBe(1);
    expect(flow.state).toMatch(STATE_HASH_PATTERN);
  });
});

describe("OAuthTransaction persistence", () => {
  it("stores only a unique hashed state with nonce, hidden verifier, expiry, and TTL cleanup", async () => {
    const state = newOAuthState();
    const now = new Date();
    const created = await OAuthTransaction.create({
      stateHash: hashOAuthState(state),
      intent: "login",
      nonce: "nonce-1",
      codeVerifier: "verifier-1",
      expiresAt: new Date(now.getTime() + STATE_MAX_AGE_MS),
    });
    const raw = await OAuthTransaction.findById(created._id).lean().exec();
    expect(raw?.stateHash).toBe(hashOAuthState(state));
    expect(raw?.stateHash).not.toBe(state);
    expect(JSON.stringify(raw)).not.toContain(state);

    const json = created.toJSON() as unknown as Record<string, unknown>;
    const object = created.toObject() as unknown as Record<string, unknown>;
    for (const output of [json, object]) {
      expect(output).not.toHaveProperty("stateHash");
      expect(output).not.toHaveProperty("nonce");
      expect(output).not.toHaveProperty("codeVerifier");
    }

    await expect(
      OAuthTransaction.create({
        stateHash: hashOAuthState(state),
        intent: "signup",
        nonce: "nonce-2",
        codeVerifier: "verifier-2",
        expiresAt: new Date(now.getTime() + STATE_MAX_AGE_MS),
      }),
    ).rejects.toMatchObject({ code: 11000 });

    const indexes = await OAuthTransaction.collection.indexes();
    expect(indexes.find((index) => index.key?.stateHash === 1 && index.unique === true)).toBeDefined();
    const ttl = indexes.find((index) => index.key?.expiresAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(0);
  });

  it("atomically consumes an unexpired transaction exactly once and rejects expired state", async () => {
    const started = await startGoogleOAuth("signup");
    const results = await Promise.all(
      Array.from({ length: 5 }, () => consumeOAuthTransaction(started.state)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)?.intent).toBe("signup");
    expect(await OAuthTransaction.countDocuments()).toBe(0);

    const expired = await startGoogleOAuth("login");
    await OAuthTransaction.updateOne(
      { stateHash: hashOAuthState(expired.state) },
      { $set: { expiresAt: new Date(Date.now() - 1) } },
    ).exec();
    expect(await consumeOAuthTransaction(expired.state)).toBeNull();
    expect(await OAuthTransaction.countDocuments()).toBe(1);
  });
});
