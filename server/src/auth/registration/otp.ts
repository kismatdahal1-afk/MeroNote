import crypto from "crypto";

/**
 * OTP security primitives and policy constants.
 *
 * - Generation: exactly 6 digits (`100000`–`999999`), `crypto.randomInt`
 *   only. Never `Math.random`.
 * - Hashing: HMAC-SHA256 over the OTP with a per-record salt and a
 *   server-side pepper. Chosen over bcrypt for short-lived, high-entropy
 *   OTP secrets: constant-time, fast verification, and a database leak alone
 *   is insufficient without the pepper. Password hashing stays bcrypt and is
 *   conceptually separate.
 * - Expiry and attempt limits are authoritative server-side checks; the TTL
 *   index on `expiresAt` is cleanup only (MongoDB deletes lazily).
 * - Plaintext OTPs/passwords are never stored, logged, or returned.
 */

export const OTP_LENGTH = 6;
export const OTP_MIN = 100000;
export const OTP_MAX = 999999;
export const OTP_TTL_SECONDS = 120;
export const OTP_MAX_ATTEMPTS = 5;
export const RESEND_COOLDOWN_SECONDS = 60;
/** Per-email send budget within the rolling window, enforced atomically in MongoDB. */
export const OTP_SEND_LIMIT = 5;
export const OTP_SEND_WINDOW_SECONDS = 600;

const OTP_SALT_BYTES = 16;

/** Server-side pepper for OTP HMAC. Never committed; never sent to clients. */
export function resolveOtpPepper(): string {
  return process.env.OTP_PEPPER || process.env.JWT_SECRET || "";
}

/** Cryptographically secure 6-digit OTP (`100000`–`999999`). */
export function generateOtp(): string {
  return String(crypto.randomInt(OTP_MIN, OTP_MAX + 1));
}

/** Per-record OTP salt (16 random bytes, hex). */
export function newOtpSalt(): string {
  return crypto.randomBytes(OTP_SALT_BYTES).toString("hex");
}

/** One-way OTP digest: HMAC-SHA256(pepper + salt, otp). */
export function hashOtp(otp: string, salt: string, pepper?: string): string {
  const key = pepper ?? resolveOtpPepper();
  return crypto.createHmac("sha256", `${key}:${salt}`).update(otp, "utf8").digest("hex");
}

/** Constant-time OTP comparison (length-checked to avoid throwing). */
export function verifyOtp(otp: string, salt: string, expectedHash: string, pepper?: string): boolean {
  if (!otp || !salt || !expectedHash) return false;
  const actual = hashOtp(otp, salt, pepper);
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expectedHash, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** `true` when `now >= expiresAt` (expired). TTL deletion is not relied on. */
export function isExpired(expiresAt: Date, now: Date = new Date()): boolean {
  return now.getTime() >= expiresAt.getTime();
}

/** `true` when another OTP may be requested (`now >= resendAvailableAt`). */
export function canResend(resendAvailableAt: Date, now: Date = new Date()): boolean {
  return now.getTime() >= resendAvailableAt.getTime();
}

/** `true` while wrong attempts remain (`attempts < maxAttempts`). */
export function hasAttemptsLeft(attempts: number, maxAttempts: number = OTP_MAX_ATTEMPTS): boolean {
  return attempts < maxAttempts;
}

/**
 * `true` for a well-formed OTP (exactly `OTP_LENGTH` ASCII digits).
 * Malformed input can never match a real OTP; the verify controller uses
 * this for 400-level input validation. `consumePendingOtp` still treats every
 * mismatch as a wrong attempt so direct callers get no probing oracle.
 */
export function isValidOtpFormat(otp: string): boolean {
  return new RegExp(`^\\d{${OTP_LENGTH}}$`).test(otp);
}

export function pendingExpiryFrom(now: Date = new Date()): Date {
  return new Date(now.getTime() + OTP_TTL_SECONDS * 1000);
}

export function resendAvailableFrom(now: Date = new Date()): Date {
  return new Date(now.getTime() + RESEND_COOLDOWN_SECONDS * 1000);
}
