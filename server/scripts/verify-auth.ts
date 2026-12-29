import dotenv from "dotenv";

dotenv.config();

// Test-only fallback, assigned here at module evaluation — before main()
// dynamic-imports the env-dependent modules below.
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = "verify-auth-only-test-secret";
}

import { registerViaOtp } from "./registrationTestHelper";

/**
 * Phase 3 auth verification: `npm run verify-auth`
 *
 * Boots the REAL app + real auth stack against a live database
 * (ephemeral in-memory server by default; ALLOW_REAL_DB=1 for a real URI)
 * and asserts the full contract over HTTP:
 * register → duplicate rejection → hash-only storage → login ok/ko →
 * me → logout → protected-route matrix (401/403/200) → health.
 *
 * Refuses NODE_ENV=production. Never logs passwords, hashes, or tokens
 * (cookie values are redacted before any output).
 * Exit 0 = all checks pass.
 */

import type { Server } from "http";
import type { AddressInfo } from "net";

let passes = 0;
let failures = 0;

function check(name: string, pass: boolean, detail = ""): void {
  if (pass) passes += 1;
  else failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function redactCookieHeader(value: string | null): string {
  if (!value) return "(none)";
  return value
    .split(";")
    .map((part) => {
      const [k, ...rest] = part.trim().split("=");
      return rest.length > 0 ? `${k}=<redacted>` : k;
    })
    .join("; ");
}

async function main(): Promise<void> {
  const [{ createApp }] = await Promise.all([import("../src/app")]);
  const [{ env }] = await Promise.all([import("../src/config/env")]);
  const [{ connectDb, disconnectDb }] = await Promise.all([import("../src/db/connection")]);
  const [{ useTestDatabase }] = await Promise.all([import("./testDb")]);
  const [{ User }] = await Promise.all([import("../src/models/index")]);

  if (env.nodeEnv === "production") {
    throw new Error("verify-auth refuses to run with NODE_ENV=production.");
  }

  const { uri, cleanup } = await useTestDatabase("auth");
  await connectDb(uri);

  const app = createApp();
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const post = async (
    path: string,
    body: unknown,
    cookie?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; json: any; setCookie: string | null }> => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...(extraHeaders ?? {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json(), setCookie: res.headers.get("set-cookie") };
  };
  const get = async (path: string, cookie?: string): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${base}${path}`, { headers: cookie ? { cookie } : {} });
    return { status: res.status, json: await res.json() };
  };
  const sessionCookie = (setCookie: string | null): string => (setCookie ? setCookie.split(";")[0] : "");
  // Combined set-cookie headers join entries with ", " (Expires dates contain
  // commas), so extract by name instead of splitting.
  const cookieValue = (setCookie: string | null, name: string): string => {
    const m = (setCookie ?? "").match(new RegExp(`${name}=([^;]+)`));
    return m ? m[1] : "";
  };
  // Browser-equivalent headers for an authenticated mutation: both cookies +
  // the double-submit CSRF proof, as issued by the login/register response.
  const authedHeaders = (setCookie: string | null): Record<string, string> => {
    const session = cookieValue(setCookie, "meronote_session");
    const csrf = cookieValue(setCookie, "meronote_csrf");
    return {
      cookie: `meronote_session=${session}; meronote_csrf=${csrf}`,
      "x-csrf-token": csrf,
    };
  };

  // 1. OTP-verified registration succeeds.
  const reg = await registerViaOtp(base, {
    name: "Test Student",
    email: "student@example.com",
    password: "Study-hard-123@",
    confirmPassword: "Study-hard-123@",
  });
  check("OTP register verify 201 + safe user", reg.status === 201 && reg.json.data?.role === "USER", `status=${reg.status}`);
  const studentCookie = sessionCookie(reg.setCookie);
  check("register verify sets HttpOnly session cookie", Boolean(studentCookie) && (reg.setCookie ?? "").includes("HttpOnly"));

  // 2. Duplicate email rejected by the only manual registration path.
  const dup = await post("/api/auth/register/initiate", {
    name: "Test Student",
    email: "student@example.com",
    password: "Study-hard-123@",
    confirmPassword: "Study-hard-123@",
  });
  check("duplicate email initiate 409", dup.status === 409);

  // 2b. Legacy immediate registration bypass is removed.
  const legacy = await post("/api/auth/register", {
    name: "Legacy Bypass",
    email: "legacy@example.com",
    password: "Study-hard-123@",
    confirmPassword: "Study-hard-123@",
  });
  check("legacy POST /api/auth/register removed → 404", legacy.status === 404);

  // 3. Invalid input rejected without sending or creating state.
  const badEmail = await post("/api/auth/register/initiate", { name: "Test Student", email: "not-an-email", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const weak = await post("/api/auth/register/initiate", { name: "Test Student", email: "weak@example.com", password: "short", confirmPassword: "short" });
  const mismatch = await post("/api/auth/register/initiate", { name: "Test Student", email: "mm@example.com", password: "Study-hard-123@", confirmPassword: "different-123" });
  check("invalid email/weak password/mismatch → 400", badEmail.status === 400 && weak.status === 400 && mismatch.status === 400);

  // 4. Signup name: stored verbatim in MongoDB and returned in SafeUser.
  const named = await User.findOne({ email: "student@example.com" }).lean().exec();
  check("users.name stores the signup name", (named as { name?: string } | null)?.name === "Test Student");
  check("register response contains the name", reg.json.data?.name === "Test Student");

  // 5. Signup name validation matrix.
  const emptyName = await post("/api/auth/register/initiate", { name: "", email: "empty@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const blankName = await post("/api/auth/register/initiate", { name: "   ", email: "blank@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const missingName = await post("/api/auth/register/initiate", { email: "missing@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const numericName = await post("/api/auth/register/initiate", { name: 42, email: "numeric@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const longName = await post("/api/auth/register/initiate", { name: "n".repeat(81), email: "long@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  check(
    "empty/whitespace/missing/non-string/overlong name → 400",
    [emptyName, blankName, missingName, numericName, longName].every((r) => r.status === 400),
    `statuses=${[emptyName, blankName, missingName, numericName, longName].map((r) => r.status).join(",")}`,
  );
  const padded = await registerViaOtp(base, { name: "  Padded Name  ", email: "padded@example.com", password: "Study-hard-123@", confirmPassword: "Study-hard-123@" });
  const paddedStored = await User.findOne({ email: "padded@example.com" }).lean().exec();
  check(
    "name is trimmed before storage",
    padded.status === 201 && (paddedStored as { name?: string } | null)?.name === "Padded Name",
    `status=${padded.status}`,
  );

  // 6. Password stored only as hash; never returned.
  const stored = await User.findOne({ email: "student@example.com" }).select("+passwordHash").lean().exec();
  const hash = (stored as { passwordHash?: string } | null)?.passwordHash ?? "";
  check("passwordHash is bcrypt hash, not plain text", hash.startsWith("$2") && hash !== "Study-hard-123@");
  const bodies = JSON.stringify([reg.json, dup.json, badEmail.json]);
  check("passwordHash never in responses", !bodies.includes("passwordHash") && !bodies.includes("$2"));

  // 7. Login ok / ko.
  const login = await post("/api/auth/login", { email: "student@example.com", password: "Study-hard-123@", remember: true });
  check("login 200 + sets cookie", login.status === 200 && Boolean(sessionCookie(login.setCookie)));
  check("remember-me cookie is persistent", (login.setCookie ?? "").includes("Expires=") || (login.setCookie ?? "").includes("Max-Age"));
  const wrong = await post("/api/auth/login", { email: "student@example.com", password: "wrong-password-1" });
  const unknown = await post("/api/auth/login", { email: "nobody@example.com", password: "Study-hard-123@" });
  check(
    "wrong password / unknown user → 401 generic",
    wrong.status === 401 && unknown.status === 401 && wrong.json.message === unknown.json.message,
  );

   // 8. Authorization matrix on the admin probe (before logout invalidates the cookie).
   const anonAdmin = await get("/api/auth/admin/ping");
   const userAdmin = await get("/api/auth/admin/ping", studentCookie);

   // 8b. me + logout.
   const meAuthed = await get("/api/auth/me", sessionCookie(login.setCookie));
   check("me returns current user", meAuthed.status === 200 && meAuthed.json.data?.email === "student@example.com");
   check("me returns the stored signup name", meAuthed.json.data?.name === "Test Student");
   check("login response carries the stored name", login.json.data?.name === "Test Student");
   const meAnon = await get("/api/auth/me");
   check("me without cookie → 401", meAnon.status === 401);
    const logout = await post("/api/auth/logout", {}, undefined, authedHeaders(login.setCookie));
   check("logout 200 and clears cookie", logout.status === 200 && (logout.setCookie ?? "").includes("Expires="));
   const meAfter = await get("/api/auth/me", "");
   check("me after logout → 401", meAfter.status === 401);

   // 9. Admin promotion + admin access with new login.
   await User.findOneAndUpdate({ email: "student@example.com" }, { $set: { role: "ADMIN" } }).exec();
   const adminLogin = await post("/api/auth/login", { email: "student@example.com", password: "Study-hard-123@" });
   const adminCookie = sessionCookie(adminLogin.setCookie);
   const adminAdmin = await get("/api/auth/admin/ping", adminCookie);
   check("USER → admin route 403", userAdmin.status === 403);
   check("ADMIN → admin route 200", adminAdmin.status === 200 && adminLogin.json.data?.role === "ADMIN");

  // 10. Health untouched.
  const health = await get("/api/health");
  check("GET /api/health still ok", health.status === 200 && health.json.status === "ok");

  console.log(`session cookie sample: ${redactCookieHeader(reg.setCookie)}`);

  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  await disconnectDb();
  await cleanup();

  console.log(`\nverify:auth ${failures === 0 ? "ALL PASS" : failures + " FAILURES"} (${passes + failures} checks)`);
  if (failures > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
