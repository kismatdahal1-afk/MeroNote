/**
 * Phase 3 profile integration tests (isolated in-memory MongoDB).
 *
 * Verifies the Google picture → pending signup → OTP user creation → /me →
 * frontend type chain: exposure on /me, picture-validation variants, and the
 * create-only profile policy (re-login never rewrites name/picture). No live
 * Google, no prod DB.
 */

import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { env } from "../../config/env";
import { sendRegistrationOtpEmail } from "../../email/gmail";
import { OAuthTransaction } from "../../models/oauthTransaction.model";
import { PendingRegistration } from "../../models/pendingRegistration.model";
import { User } from "../../models/user.model";
import { RefreshToken } from "../../models/refreshToken.model";
import { me } from "../controllers/session.controller";
import { googleCallback } from "../google/google.controller";
import { OAUTH_STATE_COOKIE, exchangeGoogleCode, verifyGoogleIdentity } from "../google/google.oauth";
import { startGoogleOAuth } from "../google/google.service";
import { verifyRegistration } from "../registration/registration.controller";

vi.mock("../../email/gmail", () => ({ sendRegistrationOtpEmail: vi.fn() }));
vi.mock("../google/google.oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../google/google.oauth")>();
  return { ...actual, exchangeGoogleCode: vi.fn(), verifyGoogleIdentity: vi.fn() };
});

const mockedExchange = exchangeGoogleCode as unknown as ReturnType<typeof vi.fn>;
const mockedVerify = verifyGoogleIdentity as unknown as ReturnType<typeof vi.fn>;
const mockedSend = sendRegistrationOtpEmail as unknown as ReturnType<typeof vi.fn>;

interface FakeRes {
  statusCode: number;
  body: unknown;
  redirectUrl: string | null;
  cookies: Record<string, { value: string; options: Record<string, unknown> }>;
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

function loginAs(userId: string): Request {
  return { user: { id: userId, role: "USER" } } as unknown as Request;
}

async function runGoogleCallback(
  intent: "login" | "signup",
  sub: string,
  identity: Record<string, unknown>,
): Promise<FakeRes> {
  const { state } = await startGoogleOAuth(intent);
  mockedExchange.mockResolvedValueOnce("id-token");
  mockedVerify.mockResolvedValueOnce({
    sub,
    email: "profile@example.com",
    emailVerified: true,
    name: "Profile User",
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
  return res;
}

function lastSentOtp(): string {
  const calls = mockedSend.mock.calls;
  return (calls[calls.length - 1][0] as { otp: string }).otp;
}

let mongo: MongoMemoryServer;
const savedEnv = { ...env };
const savedPepper = process.env.OTP_PEPPER;
const savedJwtSecret = process.env.JWT_SECRET;

beforeAll(async () => {
  process.env.OTP_PEPPER = "profile-test-pepper";
  process.env.JWT_SECRET = "profile-test-secret";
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
  env.jwtSecret = "profile-test-secret";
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
  await RefreshToken.deleteMany({});
  await PendingRegistration.deleteMany({});
  await OAuthTransaction.deleteMany({});
  vi.clearAllMocks();
  mockedSend.mockReset();
  mockedSend.mockResolvedValue(undefined);
  mockedExchange.mockReset();
  mockedVerify.mockReset();
});

describe("/me profile exposure", () => {
  it("returns profileImageUrl for a Google user that has one", async () => {
    const created = await User.create({
      name: "G User",
      email: "pic@example.com",
      authProvider: "google",
      googleId: "sub-pic",
      profileImageUrl: "https://pics.test/photo.png",
    });
    const res = fakeRes();
    await me(loginAs(String(created._id)), res as unknown as Response);
    expect(res.body).toEqual({
      status: "ok",
      data: expect.objectContaining({ email: "pic@example.com", profileImageUrl: "https://pics.test/photo.png" }),
    });
  });

  it("omits profileImageUrl for password users and picture-less Google users", async () => {
    const password = await User.create({ name: "Manual", email: "manual@example.com", passwordHash: "h", role: "USER" });
    const bare = await User.create({ name: "G Bare", email: "bare@example.com", authProvider: "google", googleId: "sub-bare" });
    for (const doc of [password, bare]) {
      const res = fakeRes();
      await me(loginAs(String(doc._id)), res as unknown as Response);
      const data = (res.body as { data: Record<string, unknown> }).data;
      expect(data.email).toBe(doc.email);
      expect("profileImageUrl" in data).toBe(false);
    }
  });

  it("never exposes googleId or passwordHash via /me", async () => {
    const created = await User.create({
      name: "G User",
      email: "priv@example.com",
      authProvider: "google",
      googleId: "sub-priv",
      passwordHash: undefined,
      profileImageUrl: "https://pics.test/photo.png",
    });
    const res = fakeRes();
    await me(loginAs(String(created._id)), res as unknown as Response);
    const data = (res.body as { data: Record<string, unknown> }).data;
    expect("googleId" in data).toBe(false);
    expect("passwordHash" in data).toBe(false);
  });
});

describe("picture validation variants on Google creation", () => {
  const cases: Array<{ label: string; picture: unknown; stored: string | undefined }> = [
    { label: "valid https", picture: "https://pics.test/photo.png", stored: "https://pics.test/photo.png" },
    { label: "missing", picture: undefined, stored: undefined },
    { label: "empty", picture: "", stored: undefined },
    { label: "http", picture: "http://pics.test/photo.png", stored: undefined },
    { label: "data uri", picture: "data:image/png;base64,aaa", stored: undefined },
    { label: "javascript", picture: "javascript:alert(1)", stored: undefined },
    { label: "overlong", picture: `https://pics.test/${"p".repeat(2048)}`, stored: undefined },
    { label: "not a url", picture: "not a url", stored: undefined },
  ];

  for (const { label, picture, stored } of cases) {
    it(`stores ${stored ?? "nothing"} for ${label} picture after OTP verification`, async () => {
      const sub = `sub-${label.replace(/[^a-z]/g, "")}`;
      const callbackRes = await runGoogleCallback("signup", sub, { picture });
      expect(callbackRes.redirectUrl).toBe("https://app.test/register/verify?email=profile%40example.com");
      expect(await User.countDocuments()).toBe(0);

      const verifyRes = fakeRes();
      await verifyRegistration(
        fakeReq({ body: { email: "profile@example.com", otp: lastSentOtp() } }),
        verifyRes as unknown as Response,
      );
      expect(verifyRes.statusCode).toBe(201);

      const doc = await User.findOne({ email: "profile@example.com" }).lean().exec();
      expect(doc).not.toBeNull();
      expect(doc?.googleId).toBe(sub);
      expect((doc as { profileImageUrl?: string } | null)?.profileImageUrl).toBe(stored);
    });
  }
});

describe("create-only profile policy", () => {
  it("never rewrites name or picture on re-login", async () => {
    await User.create({
      name: "Original Name",
      email: "stable@example.com",
      authProvider: "google",
      googleId: "sub-stable",
      profileImageUrl: "https://pics.test/original.png",
    });
    const res = await runGoogleCallback("login", "sub-stable", {
      email: "stable@example.com",
      name: "Changed Name",
      picture: "https://pics.test/new.png",
    });
    expect(res.redirectUrl).toBe("https://app.test/");
    expect(res.cookies.meronote_session?.options.httpOnly).toBe(true);
    const doc = await User.findOne({ email: "stable@example.com" }).lean().exec();
    expect((doc as { name?: string } | null)?.name).toBe("Original Name");
    expect((doc as { profileImageUrl?: string } | null)?.profileImageUrl).toBe("https://pics.test/original.png");
    expect(await User.countDocuments()).toBe(1);
  });
});
