import {
  OTP_MAX_ATTEMPTS,
  generateOtp,
  hasAttemptsLeft,
  hashOtp,
  isExpired,
  newOtpSalt,
  pendingExpiryFrom,
  resendAvailableFrom,
  verifyOtp,
} from "./otp";
import {
  createPendingRecord,
  deletePendingOnOtpMatch,
  findPendingByEmailWithSecrets,
  findPendingForRecheck,
  incrementPendingAttempts,
} from "./registration.repository";
import type { AuthProvider } from "../../models";
import type { ConsumePendingResult, PendingOtpSnapshot } from "./registration.types";

/**
 * OTP lifecycle operations: create a pending registration with a protected
 * OTP and consume a submitted OTP atomically. Plaintext OTPs are returned
 * only to the caller for email delivery; they are never stored.
 */

export interface CreatedPending {
  pendingId: string;
  /** Plaintext OTP — return to the caller for sending only; never stored. */
  otp: string;
  /** Stored OTP digest, used by callers for guarded rollback. */
  otpHash: string;
}

export interface GeneratedOtpCredentials {
  otp: string;
  otpHash: string;
  otpSalt: string;
  expiresAt: Date;
  resendAvailableAt: Date;
}

export function generateOtpCredentials(now: Date = new Date()): GeneratedOtpCredentials {
  const otp = generateOtp();
  const otpSalt = newOtpSalt();
  return {
    otp,
    otpHash: hashOtp(otp, otpSalt),
    otpSalt,
    expiresAt: pendingExpiryFrom(now),
    resendAvailableAt: resendAvailableFrom(now),
  };
}

export interface PendingSnapshotSource {
  name: string;
  email: string;
  authProvider?: AuthProvider;
  passwordHash?: string;
  googleId?: string;
  profileImageUrl?: string;
  otpHash: string;
  otpSalt: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  resendAvailableAt: Date;
  sendCount: number;
  firstSentAt: Date;
}

export function pendingAuthProvider(pending: { authProvider?: AuthProvider }): AuthProvider {
  return pending.authProvider ?? "password";
}

export function pendingSnapshotOf(pending: PendingSnapshotSource): PendingOtpSnapshot {
  const snapshot: PendingOtpSnapshot = {
    name: pending.name,
    email: pending.email,
    authProvider: pendingAuthProvider(pending),
    otpHash: pending.otpHash,
    otpSalt: pending.otpSalt,
    attempts: pending.attempts,
    maxAttempts: pending.maxAttempts,
    expiresAt: pending.expiresAt,
    resendAvailableAt: pending.resendAvailableAt,
    sendCount: pending.sendCount,
    firstSentAt: pending.firstSentAt,
  };
  if (pending.passwordHash !== undefined) snapshot.passwordHash = pending.passwordHash;
  if (pending.googleId !== undefined) snapshot.googleId = pending.googleId;
  if (pending.profileImageUrl !== undefined) snapshot.profileImageUrl = pending.profileImageUrl;
  return snapshot;
}

export interface CreatePendingRegistrationInput {
  name: string;
  email: string;
  passwordHash?: string;
  authProvider?: AuthProvider;
  googleId?: string;
  profileImageUrl?: string;
  now?: Date;
}

export async function createPendingRegistration(input: CreatePendingRegistrationInput): Promise<CreatedPending> {
  const provider = pendingAuthProvider(input);
  if (provider === "password" && !input.passwordHash) {
    throw new Error("Password registration requires a password hash.");
  }
  if (provider === "google" && !input.googleId) {
    throw new Error("Google registration requires a Google identity.");
  }
  const now = input.now ?? new Date();
  const credentials = generateOtpCredentials(now);
  const pending = await createPendingRecord({
    name: input.name,
    email: input.email.trim().toLowerCase(),
    authProvider: provider,
    ...(input.passwordHash !== undefined ? { passwordHash: input.passwordHash } : {}),
    ...(input.googleId !== undefined ? { googleId: input.googleId } : {}),
    ...(input.profileImageUrl !== undefined ? { profileImageUrl: input.profileImageUrl } : {}),
    otpHash: credentials.otpHash,
    otpSalt: credentials.otpSalt,
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    expiresAt: credentials.expiresAt,
    resendAvailableAt: credentials.resendAvailableAt,
    sendCount: 1,
    firstSentAt: now,
  });
  return { pendingId: String(pending._id), otp: credentials.otp, otpHash: credentials.otpHash };
}

/**
 * Atomically consume a pending OTP. Exactly one concurrent caller can observe
 * `consumed`. The guarded delete includes the OTP hash, expiry, attempt
 * budget, and exact record id, so a concurrent resend rotation can never be
 * consumed by an older OTP and a concurrent correct attempt cannot double-win.
 */
export async function consumePendingOtp(
  email: string,
  otp: string,
  now: Date = new Date(),
): Promise<ConsumePendingResult> {
  const normalized = email.trim().toLowerCase();
  const pending = await findPendingByEmailWithSecrets(normalized);
  if (!pending) return { status: "not-found" };
  if (isExpired(pending.expiresAt, now)) return { status: "expired" };
  if (!hasAttemptsLeft(pending.attempts, pending.maxAttempts)) return { status: "exhausted" };

  if (!verifyOtp(otp, pending.otpSalt, pending.otpHash)) {
    const updated = await incrementPendingAttempts(
      String(pending._id),
      pending.otpHash,
      pending.maxAttempts,
      now,
    );
    if (!updated) return recheckPending(String(pending._id), now);
    if (!hasAttemptsLeft(updated.attempts, updated.maxAttempts)) return { status: "exhausted" };
    return { status: "invalid", attemptsLeft: updated.maxAttempts - updated.attempts };
  }

  const deleted = await deletePendingOnOtpMatch({
    id: String(pending._id),
    expectedOtpHash: pending.otpHash,
    maxAttempts: pending.maxAttempts,
    now,
  });
  if (!deleted) return recheckPending(String(pending._id), now);

  const snapshot = pendingSnapshotOf(pending);
  return {
    status: "consumed",
    email: pending.email,
    name: pending.name,
    authProvider: snapshot.authProvider,
    ...(snapshot.passwordHash !== undefined ? { passwordHash: snapshot.passwordHash } : {}),
    ...(snapshot.googleId !== undefined ? { googleId: snapshot.googleId } : {}),
    ...(snapshot.profileImageUrl !== undefined ? { profileImageUrl: snapshot.profileImageUrl } : {}),
    snapshot,
  };
}

async function recheckPending(
  pendingId: string,
  now: Date,
): Promise<ConsumePendingResult> {
  const current = await findPendingForRecheck(pendingId);
  if (!current) return { status: "already-consumed" };
  if (isExpired(current.expiresAt, now)) return { status: "expired" };
  if (!hasAttemptsLeft(current.attempts, current.maxAttempts)) return { status: "exhausted" };
  return { status: "invalid", attemptsLeft: current.maxAttempts - current.attempts };
}
