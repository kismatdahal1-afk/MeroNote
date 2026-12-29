/**
 * Phase 3 account-policy tests (isolated in-memory MongoDB).
 *
 * Locks in the finalized policy: one email = one user, no automatic linking,
 * Google Login only authenticates existing Google accounts, Google Signup
 * creates only an OTP-gated pending registration, and Google identity is
 * anchored to the stable `sub`. Rejections issue no session. The provider
 * boundary is mocked and env values are synthetic test constants.
 */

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
import { login } from "../controllers/auth.controller";
import { googleCallback } from "../google/google.controller";
import {
  OAUTH_STATE_COOKIE,
  exchangeGoogleCode,
  verifyGoogleIdentity,
} from "../google/google.oauth";
import { startGoogleOAuth } from "../google/google.service";
import {
  initiateRegistration,
  verifyRegistration,
} from "../registration/registration.controller";

vi.mock("../../email/gmail", () => ({ sendRegistrationOtpEmail: vi.fn() }));
vi.mock("../google/google.oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../google/google.oauth")>();
  return { ...actual, exchangeGoogleCode: vi.fn(), verifyGoogleIdentity: vi.fn() };
});

const mockedExchange = exchangeGoogleCode as unknown as ReturnType<typeof vi.fn>;
const mockedVerify = verifyGoogleIdentity as unknown as ReturnType<typeof vi.fn>;
const mockedSend = sendRegistrationOtpEmail as unknown as ReturnType<typeof vi.fn>;

interface CapturedCookie {
  value: string;
  options: Record<string, unknown>;
}

interface FakeRes {
  statusCode: number;
  body: unknown;
  redirectUrl: string | null;
  cookies: Record<string, CapturedCookie>;
  cleared: string[];
  status(code: number): FakeRes;
  json(payload: unknown): void;
  redirect(status: number, url: string): void;
  cookie(name: string, value: string, options: Record<string, unknown>): void;
  clearCookie(name: string): void;
}

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 200,
    body: null,
    redirectUrl: null,
    cookies: {},
    cleared: [],
    status(code: number): FakeRes {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown): void {
      res.body = payload;
    },
    redirect(status: number, url: string): void {
      void status;
      res.redirectUrl = url;
    },
    cookie(name: string, value: string, options: Record<string, unknown>): void {
      res.cookies[name] = { value, options };
    },
    clearCookie(name: string): void {
      res.cleared.push(name);
      delete res.cookies[name];
    },
  };
  return res;
}

function fakeReq(input: {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
  cookies?: Record<string, string>;
} = {}): Request {
  return {
    body: input.body ?? {},
    query: input.query ?? {},
    cookies: input.cookies ?? {},
  } as unknown as Request;
}

function bodyReq(body: Record<string, unknown>): Request {
  return fakeReq({ body });
}

const VALID_PASSWORD_REGISTRATION = {
  name: "Manual",
  email: "otp@example.com",
  password: "Correct-horse-8@",
  confirmPassword: "Correct-horse-8@",
};

async function runGoogle(
  intent: "login" | "signup",
  identity: Record<string, unknown> = {},
): Promise<{ res: FakeRes; state: string }> {
  const { state } = await startGoogleOAuth(intent);
  mockedExchange.mockResolvedValueOnce("id-token");
  mockedVerify.mockResolvedValueOnce({
    sub: "google-sub-1",
    email: "guser@example.com",
    emailVerified: true,
    name: "G User",
    picture: "https://pics.test/photo.png",
    ...identity,
  });
  const res = fakeRes();
  await googleCallback(
    fakeReq({
      query: { code: "auth-code", state },
      cookies: { [OAUTH_STATE_COOKIE]: state },
    }),
    res as unknown as Response,
  );
  return { res, state };
}

function lastSentOtp(): { to: string; otp: string } {
  const calls = mockedSend.mock.calls;
  return calls[calls.length - 1][0] as { to: string; otp: string };
}

async function authSnapshot(email: string): Promise<Record<string, unknown> | null> {
  const doc = await User.findOne({ email }).select("+passwordHash").lean().exec();
  if (!doc) return null;
  const { email: e, authProvider, googleId, passwordHash, profileImageUrl, name, role, sessionVersion } =
    doc as unknown as Record<string, unknown>;
  return { email: e, authProvider, googleId, passwordHash, profileImageUrl, name, role, sessionVersion };
}

function expectNoSession(res: FakeRes): void {
  expect(res.cookies.meronote_session).toBeUndefined();
  expect(res.cookies.meronote_refresh).toBeUndefined();
  expect(res.cookies.meronote_csrf).toBeUndefined();
}

async function createPasswordPending(email: string, name = "Manual Pending"): Promise<void> {
  const res = fakeRes();
  await initiateRegistration(
    bodyReq({
      ...VALID_PASSWORD_REGISTRATION,
      name,
      email,
      password: "Correct-horse-8@",
      confirmPassword: "Correct-horse-8@",
    }),
    res as unknown as Response,
  );
  expect(res.statusCode).toBe(200);
}

let mongo: MongoMemoryServer;
const savedEnv = { ...env };
const savedPepper = process.env.OTP_PEPPER;
const savedJwtSecret = process.env.JWT_SECRET;

beforeAll(async () => {
  process.env.OTP_PEPPER = "account-policy-test-pepper";
  process.env.JWT_SECRET = "account-policy-test-secret";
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
  env.jwtSecret = "account-policy-test-secret";
  env.jwtExpiresDays = 7;
  env.nodeEnv = "test";
}, 60000);

afterAll(async () => {
  Object.assign(env, savedEnv);
  if (savedPepper === undefined) delete process.env.OTP_PEPPER;
  else process.env.OTP_PEPPER = savedPepper;
  if (savedJwtSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = savedJwtSecret;
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await User.deleteMany({});
  await PendingRegistration.deleteMany({});
  await RefreshToken.deleteMany({});
  await OAuthTransaction.deleteMany({});
  vi.clearAllMocks();
  mockedSend.mockReset();
  mockedSend.mockResolvedValue(undefined);
  mockedExchange.mockReset();
  mockedVerify.mockReset();
  env.clientUrl = "https://app.test";
  env.googleClientId = "test-client-id";
  env.googleClientSecret = "test-client-secret";
  env.googleCallbackUrl = "https://api.test/api/auth/google/callback";
  env.jwtSecret = "account-policy-test-secret";
  env.jwtExpiresDays = 7;
  env.nodeEnv = "test";
});

describe("password registration policy", () => {
  it("stages a password pending registration without creating a user or session", async () => {
    const res = fakeRes();
    await initiateRegistration(bodyReq({ ...VALID_PASSWORD_REGISTRATION }), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(await User.countDocuments({})).toBe(0);
    const pending = await PendingRegistration.findOne({ email: "otp@example.com" }).select("+passwordHash").lean().exec();
    expect(pending).not.toBeNull();
    expect(pending).toMatchObject({ name: "Manual", authProvider: "password" });
    expect(pending?.passwordHash).toMatch(/^\$2[aby]\$/);
    expectNoSession(res);
  });

  it("rejects a duplicate password email without touching the account", async () => {
    await User.create({ name: "Manual", email: "dup@example.com", passwordHash: "original-hash", role: "USER" });
    const before = await authSnapshot("dup@example.com");
    const res = fakeRes();
    await initiateRegistration(
      bodyReq({ ...VALID_PASSWORD_REGISTRATION, email: "dup@example.com" }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toEqual({ status: "error", message: "An account with this email already exists." });
    expect(await authSnapshot("dup@example.com")).toEqual(before);
    expect(await User.countDocuments({ email: "dup@example.com" })).toBe(1);
    expect(await PendingRegistration.countDocuments({})).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expectNoSession(res);
  });

  it("rejects registration on a Google-owned email without converting it", async () => {
    await User.create({ name: "G User", email: "gowned@example.com", authProvider: "google", googleId: "sub-owned" });
    const before = await authSnapshot("gowned@example.com");
    const res = fakeRes();
    await initiateRegistration(
      bodyReq({ ...VALID_PASSWORD_REGISTRATION, email: "gowned@example.com" }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(409);
    expect(await authSnapshot("gowned@example.com")).toEqual(before);
    expect(await User.countDocuments({ email: "gowned@example.com" })).toBe(1);
    expect(await PendingRegistration.countDocuments({})).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expectNoSession(res);
  });

  it("treats case-variant emails as the same account", async () => {
    await User.create({ name: "Manual", email: "case@example.com", passwordHash: "original-hash", role: "USER" });
    const res = fakeRes();
    await initiateRegistration(
      bodyReq({ ...VALID_PASSWORD_REGISTRATION, email: "CASE@EXAMPLE.COM" }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(409);
    expect(await User.countDocuments({ email: "case@example.com" })).toBe(1);
    expect(await PendingRegistration.countDocuments({})).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expectNoSession(res);
  });

  it("does not convert an active Google pending registration into a password one", async () => {
    const signup = await runGoogle("signup", { sub: "sub-pending", email: "pending-google@example.com" });
    expect(signup.res.redirectUrl).toBe("https://app.test/register/verify?email=pending-google%40example.com");
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const before = await PendingRegistration.findOne({ email: "pending-google@example.com" })
      .select("+otpHash +otpSalt")
      .lean()
      .exec();

    const res = fakeRes();
    await initiateRegistration(
      bodyReq({
        ...VALID_PASSWORD_REGISTRATION,
        email: "pending-google@example.com",
      }),
      res as unknown as Response,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body).toMatchObject({
      status: "error",
      message: expect.stringContaining("Google sign-up verification is already pending"),
    });
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(await User.countDocuments()).toBe(0);
    const after = await PendingRegistration.findOne({ email: "pending-google@example.com" })
      .select("+otpHash +otpSalt +passwordHash")
      .lean()
      .exec();
    expect(after).toMatchObject({
      authProvider: "google",
      googleId: "sub-pending",
      otpHash: before?.otpHash,
      otpSalt: before?.otpSalt,
    });
    expect(after?.passwordHash).toBeUndefined();
    expectNoSession(res);
  });
});

describe("password login compatibility", () => {
  it("rejects a Google-only account on the password path without a session", async () => {
    await User.create({ name: "G User", email: "gonly@example.com", authProvider: "google", googleId: "sub-only" });
    const res = fakeRes();
    await login(bodyReq({ email: "gonly@example.com", password: "anything-123" }), res as unknown as Response);
    expect(res.statusCode).toBe(401);
    expect(res.body).toEqual({ status: "error", message: "Invalid email or password." });
    expectNoSession(res);
  });
});

describe("Google Login policy", () => {
  it("authenticates by sub even when the Google email changed, without rewriting it", async () => {
    await User.create({
      name: "G User",
      email: "old@example.com",
      authProvider: "google",
      googleId: "sub-stable",
      profileImageUrl: "https://pics.test/original.png",
    });
    const { res } = await runGoogle("login", {
      sub: "sub-stable",
      email: "new@example.com",
      name: "Changed Name",
      picture: "https://pics.test/changed.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/");
    expect(res.cookies.meronote_session?.options.httpOnly).toBe(true);
    expect(res.cookies.meronote_refresh?.options.httpOnly).toBe(true);
    expect(await User.countDocuments({ googleId: "sub-stable" })).toBe(1);
    expect(await authSnapshot("old@example.com")).toMatchObject({
      email: "old@example.com",
      name: "G User",
      profileImageUrl: "https://pics.test/original.png",
    });
    expect(await User.countDocuments({ email: "new@example.com" })).toBe(0);
  });

  it("rejects an unverified email even for a known sub, without modifying the user", async () => {
    await User.create({
      name: "G User",
      email: "known@example.com",
      authProvider: "google",
      googleId: "sub-known",
      profileImageUrl: "https://pics.test/known.png",
    });
    const before = await authSnapshot("known@example.com");
    const { res } = await runGoogle("login", {
      sub: "sub-known",
      email: "known@example.com",
      emailVerified: false,
    });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_unverified_email");
    expect(await authSnapshot("known@example.com")).toEqual(before);
    expectNoSession(res);
  });

  it("matches password-email and Google-identity conflicts case-insensitively", async () => {
    await User.create({ name: "Manual", email: "mixed@example.com", passwordHash: "h", role: "USER" });
    await User.create({ name: "G Other", email: "gother@example.com", authProvider: "google", googleId: "sub-other-old" });

    const upperPassword = await runGoogle("login", { sub: "sub-new", email: "MIXED@EXAMPLE.COM" });
    expect(upperPassword.res.redirectUrl).toBe("https://app.test/login?error=google_email_registered");
    expectNoSession(upperPassword.res);

    const upperConflict = await runGoogle("login", { sub: "sub-other-new", email: "GOTHER@EXAMPLE.COM" });
    expect(upperConflict.res.redirectUrl).toBe("https://app.test/login?error=google_conflict");
    expectNoSession(upperConflict.res);

    expect(await User.countDocuments()).toBe(2);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
  });

  it("rejects an unknown Google identity without creating User, pending, or session", async () => {
    const { res } = await runGoogle("login", { sub: "sub-unknown", email: "unknown@example.com" });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_not_registered");
    expect(await User.countDocuments()).toBe(0);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expectNoSession(res);
  });
});

describe("Google Signup policy", () => {
  it("stages only a pending Google record on Signup, then creates the user after OTP verification", async () => {
    const { res } = await runGoogle("signup", {
      sub: "sub-signup",
      email: "signup@example.com",
      name: "Signup User",
      picture: "https://pics.test/signup.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/register/verify?email=signup%40example.com");
    expect(await User.countDocuments()).toBe(0);
    expect(await RefreshToken.countDocuments()).toBe(0);
    expectNoSession(res);
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const sent = lastSentOtp();
    const pending = await PendingRegistration.findOne({ email: "signup@example.com" }).lean().exec();
    expect(pending).toMatchObject({
      authProvider: "google",
      googleId: "sub-signup",
      name: "Signup User",
      profileImageUrl: "https://pics.test/signup.png",
    });
    expect((pending as { passwordHash?: string } | null)?.passwordHash).toBeUndefined();

    const wrong = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "signup@example.com", otp: "000000" } }),
      wrong as unknown as Response,
    );
    expect(wrong.statusCode).toBe(400);
    expect(await User.countDocuments()).toBe(0);
    expectNoSession(wrong);

    const verified = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "signup@example.com", otp: sent.otp } }),
      verified as unknown as Response,
    );
    expect(verified.statusCode).toBe(201);
    expect(verified.cookies.meronote_session?.options.httpOnly).toBe(true);
    expect(verified.cookies.meronote_refresh?.options.httpOnly).toBe(true);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    const user = await User.findOne({ email: "signup@example.com" }).select("+passwordHash").lean().exec();
    expect(user).toMatchObject({
      authProvider: "google",
      googleId: "sub-signup",
      profileImageUrl: "https://pics.test/signup.png",
      role: "USER",
    });
    expect((user as { passwordHash?: string } | null)?.passwordHash).toBeUndefined();

    const replay = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "signup@example.com", otp: sent.otp } }),
      replay as unknown as Response,
    );
    expect(replay.statusCode).toBe(400);
    expectNoSession(replay);
    expect(await User.countDocuments()).toBe(1);
  });

  it("rejects existing password and Google emails without creating pending records or sending mail", async () => {
    await User.create({
      name: "Manual",
      email: "password@example.com",
      authProvider: "password",
      passwordHash: "manual-hash",
      profileImageUrl: "https://pics.test/manual.png",
    });
    await User.create({
      name: "Google",
      email: "google@example.com",
      authProvider: "google",
      googleId: "sub-existing",
      profileImageUrl: "https://pics.test/google.png",
    });
    const passwordBefore = await authSnapshot("password@example.com");
    const googleBefore = await authSnapshot("google@example.com");

    const passwordAttempt = await runGoogle("signup", {
      sub: "sub-new",
      email: "PASSWORD@EXAMPLE.COM",
    });
    expect(passwordAttempt.res.redirectUrl).toBe("https://app.test/register?error=google_email_registered");
    expectNoSession(passwordAttempt.res);

    const googleAttempt = await runGoogle("signup", {
      sub: "sub-new",
      email: "GOOGLE@EXAMPLE.COM",
    });
    expect(googleAttempt.res.redirectUrl).toBe("https://app.test/register?error=google_conflict");
    expectNoSession(googleAttempt.res);

    expect(await authSnapshot("password@example.com")).toEqual(passwordBefore);
    expect(await authSnapshot("google@example.com")).toEqual(googleBefore);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expect(await User.countDocuments()).toBe(2);
  });

  it("rejects an existing Google subject on Signup even when the email differs", async () => {
    await User.create({
      name: "Google",
      email: "original@example.com",
      authProvider: "google",
      googleId: "sub-existing",
    });
    const { res } = await runGoogle("signup", {
      sub: "sub-existing",
      email: "different@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register?error=google_signup_exists");
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(mockedSend).not.toHaveBeenCalled();
    expectNoSession(res);
    expect(await User.countDocuments()).toBe(1);
  });

  it("rejects a different Google subject claiming a pending Google email without overwriting", async () => {
    const first = await runGoogle("signup", { sub: "sub-first", email: "claimed@example.com" });
    expect(first.res.redirectUrl).toBe("https://app.test/register/verify?email=claimed%40example.com");
    const before = await PendingRegistration.findOne({ email: "claimed@example.com" })
      .select("+otpHash +otpSalt")
      .lean()
      .exec();

    const second = await runGoogle("signup", { sub: "sub-second", email: "claimed@example.com" });
    expect(second.res.redirectUrl).toBe("https://app.test/register?error=google_pending_conflict");
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(await User.countDocuments()).toBe(0);
    const after = await PendingRegistration.findOne({ email: "claimed@example.com" })
      .select("+otpHash +otpSalt")
      .lean()
      .exec();
    expect(after).toMatchObject({
      authProvider: "google",
      googleId: "sub-first",
      otpHash: before?.otpHash,
      otpSalt: before?.otpSalt,
    });
    expectNoSession(second.res);
  });

  it("keeps a pending password registration intact when Google Signup hits the same email", async () => {
    await createPasswordPending("manual-pending@example.com");
    expect(mockedSend).toHaveBeenCalledTimes(1);
    const before = await PendingRegistration.findOne({ email: "manual-pending@example.com" })
      .select("+passwordHash +otpHash +otpSalt")
      .lean()
      .exec();

    const { res } = await runGoogle("signup", {
      sub: "sub-new",
      email: "manual-pending@example.com",
    });
    expect(res.redirectUrl).toBe("https://app.test/register?error=google_pending_conflict");
    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(await User.countDocuments()).toBe(0);
    const after = await PendingRegistration.findOne({ email: "manual-pending@example.com" })
      .select("+passwordHash +otpHash +otpSalt")
      .lean()
      .exec();
    expect(after).toMatchObject({
      authProvider: "password",
      passwordHash: before?.passwordHash,
      otpHash: before?.otpHash,
      otpSalt: before?.otpSalt,
    });
    expect(after?.googleId).toBeUndefined();
    expectNoSession(res);
  });
});

describe("creation and verification races", () => {
  it("lets exactly one concurrent OTP verification create the Google user", async () => {
    const signup = await runGoogle("signup", { sub: "sub-race", email: "race@example.com" });
    expect(signup.res.redirectUrl).toBe("https://app.test/register/verify?email=race%40example.com");
    const otp = lastSentOtp().otp;
    const first = fakeRes();
    const second = fakeRes();
    await Promise.all([
      verifyRegistration(fakeReq({ body: { email: "race@example.com", otp } }), first as unknown as Response),
      verifyRegistration(fakeReq({ body: { email: "race@example.com", otp } }), second as unknown as Response),
    ]);
    const statuses = [first.statusCode, second.statusCode].sort();
    expect(statuses).toEqual([201, 400]);
    expect(await User.countDocuments({ email: "race@example.com" })).toBe(1);
    expect(await PendingRegistration.countDocuments()).toBe(0);
    const winner = first.statusCode === 201 ? first : second;
    const loser = first.statusCode === 201 ? second : first;
    expect(winner.cookies.meronote_session?.options.httpOnly).toBe(true);
    expectNoSession(loser);
  });

  it("returns 409 without a session when the email is created between signup and OTP verification", async () => {
    const signup = await runGoogle("signup", { sub: "sub-email-race", email: "email-race@example.com" });
    expect(signup.res.redirectUrl).toBe("https://app.test/register/verify?email=email-race%40example.com");
    const otp = lastSentOtp().otp;
    await User.create({
      name: "Password Winner",
      email: "email-race@example.com",
      authProvider: "password",
      passwordHash: "winner-hash",
    });

    const verify = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "email-race@example.com", otp } }),
      verify as unknown as Response,
    );
    expect(verify.statusCode).toBe(409);
    expect(verify.body).toEqual({ status: "error", message: "An account with this email already exists." });
    expectNoSession(verify);
    expect(await User.countDocuments({ email: "email-race@example.com" })).toBe(1);
    const stored = await User.findOne({ email: "email-race@example.com" }).select("+passwordHash").lean().exec();
    expect(stored).toMatchObject({ authProvider: "password", passwordHash: "winner-hash" });
    expect((stored as { googleId?: string } | null)?.googleId).toBeUndefined();
    expect(await RefreshToken.countDocuments()).toBe(0);
  });

  it("returns 409 without a session when the Google subject appears under another email before verification", async () => {
    const signup = await runGoogle("signup", { sub: "sub-google-race", email: "google-race@example.com" });
    expect(signup.res.redirectUrl).toBe("https://app.test/register/verify?email=google-race%40example.com");
    const otp = lastSentOtp().otp;
    await User.create({
      name: "Google Winner",
      email: "other-winner@example.com",
      authProvider: "google",
      googleId: "sub-google-race",
    });

    const verify = fakeRes();
    await verifyRegistration(
      fakeReq({ body: { email: "google-race@example.com", otp } }),
      verify as unknown as Response,
    );
    expect(verify.statusCode).toBe(409);
    expect(verify.body).toEqual({ status: "error", message: "An account with this email already exists." });
    expectNoSession(verify);
    expect(await User.countDocuments({ googleId: "sub-google-race" })).toBe(1);
    expect(await User.countDocuments({ email: "google-race@example.com" })).toBe(0);
    expect(await RefreshToken.countDocuments()).toBe(0);
  });
});

describe("database indexes and document shape", () => {
  it("enforces email uniqueness at the database level", async () => {
    await User.create({ name: "A", email: "idx@example.com", passwordHash: "h", role: "USER" });
    await expect(User.create({ name: "B", email: "idx@example.com", passwordHash: "h", role: "USER" })).rejects.toMatchObject({
      code: 11000,
    });
  });

  it("enforces sparse unique googleId while password users coexist without one", async () => {
    await User.create({ name: "P1", email: "p1@example.com", passwordHash: "h", role: "USER" });
    await User.create({ name: "P2", email: "p2@example.com", passwordHash: "h", role: "USER" });
    await User.create({ name: "G1", email: "g1@example.com", authProvider: "google", googleId: "sub-dup" });
    await expect(
      User.create({ name: "G2", email: "g2@example.com", authProvider: "google", googleId: "sub-dup" }),
    ).rejects.toMatchObject({ code: 11000 });
    const indexes = (await User.collection.listIndexes().toArray()) as Array<{
      key?: Record<string, unknown>;
      unique?: boolean;
      sparse?: boolean;
    }>;
    expect(indexes.find((index) => index.key?.googleId === 1 && index.unique === true && index.sparse === true)).toBeDefined();
  });

  it("requires googleId for Google accounts and Google pending records, and rejects unknown providers", async () => {
    await expect(
      User.create({ name: "G", email: "no-id@example.com", authProvider: "google" }),
    ).rejects.toThrow();
    await expect(
      User.create({
        name: "X",
        email: "x@example.com",
        authProvider: "facebook" as unknown as "password",
        passwordHash: "h",
        role: "USER",
      }),
    ).rejects.toThrow();
    await expect(
      PendingRegistration.create({
        name: "G",
        email: "pending-no-id@example.com",
        authProvider: "google",
        otpHash: "h",
        otpSalt: "s",
        attempts: 0,
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + 120_000),
        resendAvailableAt: new Date(Date.now() + 60_000),
        sendCount: 1,
        firstSentAt: new Date(),
      }),
    ).rejects.toThrow();
    expect(await PendingRegistration.countDocuments()).toBe(0);
    expect(await User.countDocuments()).toBe(0);
  });

  it("enforces unique pending email and a TTL cleanup index", async () => {
    await createPasswordPending("unique-pending@example.com");
    await expect(
      PendingRegistration.create({
        name: "Duplicate",
        email: "unique-pending@example.com",
        authProvider: "google",
        googleId: "sub-dup",
        otpHash: "h",
        otpSalt: "s",
        attempts: 0,
        maxAttempts: 5,
        expiresAt: new Date(Date.now() + 120_000),
        resendAvailableAt: new Date(Date.now() + 60_000),
        sendCount: 1,
        firstSentAt: new Date(),
      }),
    ).rejects.toMatchObject({ code: 11000 });
    expect(await PendingRegistration.countDocuments({ email: "unique-pending@example.com" })).toBe(1);
    const indexes = await PendingRegistration.collection.indexes();
    expect(indexes.find((index) => index.key?.expiresAt === 1)?.expireAfterSeconds).toBe(0);
  });
});

describe("rejection snapshots and session safety", () => {
  it("leaves a password account fully unchanged on same-email Google login", async () => {
    await User.create({
      name: "Manual",
      email: "snap@example.com",
      authProvider: "password",
      passwordHash: "snap-hash",
      profileImageUrl: "https://pics.test/manual.png",
      role: "USER",
    });
    const before = await authSnapshot("snap@example.com");
    const { res } = await runGoogle("login", { sub: "sub-snap-new", email: "snap@example.com" });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_email_registered");
    expect(await authSnapshot("snap@example.com")).toEqual(before);
    expectNoSession(res);
  });

  it("leaves a Google account fully unchanged on identity conflict", async () => {
    await User.create({
      name: "G Snap",
      email: "gsnap@example.com",
      authProvider: "google",
      googleId: "sub-snap-old",
      profileImageUrl: "https://pics.test/old.png",
    });
    const before = await authSnapshot("gsnap@example.com");
    const { res } = await runGoogle("login", { sub: "sub-snap-new", email: "gsnap@example.com" });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_conflict");
    expect(await authSnapshot("gsnap@example.com")).toEqual(before);
    expectNoSession(res);
  });

  it("issues no session on unverified-email rejection", async () => {
    const { res } = await runGoogle("login", {
      sub: "sub-no",
      email: "nouser@example.com",
      emailVerified: false,
    });
    expect(res.redirectUrl).toBe("https://app.test/login?error=google_unverified_email");
    expectNoSession(res);
    expect(await User.countDocuments()).toBe(0);
  });
});
