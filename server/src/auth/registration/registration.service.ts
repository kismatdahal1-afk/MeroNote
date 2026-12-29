import { sendRegistrationOtpEmail } from "../../email/gmail";
import type { IPendingRegistration } from "../../models";
import { createUser, findUserByEmail, findUserByGoogleId } from "../repositories/user.repository";
import { hashPassword } from "../security/password";
import { OTP_SEND_LIMIT, OTP_SEND_WINDOW_SECONDS, isExpired } from "./otp";
import {
  generateOtpCredentials,
  createPendingRegistration,
  consumePendingOtp,
  pendingAuthProvider,
  pendingSnapshotOf,
  type CreatedPending,
} from "./otp.service";
import {
  deleteExpiredPendingById,
  deletePendingByOtpHash,
  findPendingByEmailWithSecrets,
  restorePendingSnapshot,
  rollbackPendingRotation,
  rotatePendingRecord,
  type PendingRotationExtra,
} from "./registration.repository";
import type {
  InitiateRegistrationResult,
  PendingOtpSnapshot,
  ResendRegistrationResult,
  VerifyRegistrationResult,
} from "./registration.types";

const MAX_CLAIM_ATTEMPTS = 5;

function retryAfterSeconds(date: Date, now: Date): number {
  return Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

function sendWindowResetAt(firstSentAt: Date): Date {
  return new Date(firstSentAt.getTime() + OTP_SEND_WINDOW_SECONDS * 1000);
}

type RotationOutcome =
  | { status: "rotated"; id: string; otp: string; newOtpHash: string; snapshot: PendingOtpSnapshot }
  | { status: "cooldown"; retryAfterSeconds: number }
  | { status: "limit"; retryAfterSeconds: number }
  | { status: "stale" };

async function attemptActiveRotation(
  current: IPendingRegistration,
  now: Date,
  extraSet?: PendingRotationExtra,
): Promise<RotationOutcome> {
  if (now.getTime() < current.resendAvailableAt.getTime()) {
    return { status: "cooldown", retryAfterSeconds: retryAfterSeconds(current.resendAvailableAt, now) };
  }

  const windowStart = now.getTime() - OTP_SEND_WINDOW_SECONDS * 1000;
  const windowExpired = current.firstSentAt.getTime() <= windowStart;
  if (!windowExpired && current.sendCount >= OTP_SEND_LIMIT) {
    return { status: "limit", retryAfterSeconds: retryAfterSeconds(sendWindowResetAt(current.firstSentAt), now) };
  }

  const credentials = generateOtpCredentials(now);
  const rotated = await rotatePendingRecord({
    id: String(current._id),
    now,
    newOtpHash: credentials.otpHash,
    newOtpSalt: credentials.otpSalt,
    expiresAt: credentials.expiresAt,
    resendAvailableAt: credentials.resendAvailableAt,
    expectedOtpHash: current.otpHash,
    expectedResendAvailableAt: current.resendAvailableAt,
    expectedSendCount: current.sendCount,
    expectedFirstSentAt: current.firstSentAt,
    resetSendWindow: windowExpired,
    extraSet,
  });
  if (!rotated) return { status: "stale" };

  return {
    status: "rotated",
    id: String(current._id),
    otp: credentials.otp,
    newOtpHash: credentials.otpHash,
    snapshot: pendingSnapshotOf(current),
  };
}

async function deliverAndCommit(
  email: string,
  otp: string,
  onFailure: () => Promise<unknown>,
): Promise<"sent" | "email-failed"> {
  try {
    await sendRegistrationOtpEmail({ to: email, otp });
    return "sent";
  } catch {
    try {
      await onFailure();
    } catch {
      // The mail failed and rollback is best-effort; never surface internals.
    }
    return "email-failed";
  }
}

/**
 * Start manual registration: validate existence, hash the password, create or
 * rotate a pending record, and send its OTP. Never creates a User or session.
 * An active Google pending record is never converted into a password record.
 */
export async function initiateRegistration(input: {
  name: string;
  email: string;
  password: string;
}): Promise<InitiateRegistrationResult> {
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();

  if (await findUserByEmail(email)) return { status: "existing-user" };

  const passwordHash = await hashPassword(input.password);

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const now = new Date();
    const current = await findPendingByEmailWithSecrets(email);

    if (current) {
      if (isExpired(current.expiresAt, now)) {
        await deleteExpiredPendingById(String(current._id), now);
        continue;
      }
      if (pendingAuthProvider(current) !== "password") return { status: "pending-conflict" };

      const rotation = await attemptActiveRotation(current, now, { name, passwordHash });
      if (rotation.status === "stale") continue;
      if (rotation.status === "cooldown" || rotation.status === "limit") return rotation;

      const delivered = await deliverAndCommit(email, rotation.otp, () =>
        rollbackPendingRotation(rotation.id, rotation.newOtpHash, rotation.snapshot),
      );
      return delivered === "sent" ? { status: "sent" } : { status: "email-failed" };
    }

    let created: CreatedPending;
    try {
      created = await createPendingRegistration({
        name,
        email,
        authProvider: "password",
        passwordHash,
        now,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) continue;
      throw err;
    }

    const delivered = await deliverAndCommit(email, created.otp, () =>
      deletePendingByOtpHash(created.pendingId, created.otpHash),
    );
    return delivered === "sent" ? { status: "sent" } : { status: "email-failed" };
  }

  throw new Error("Pending registration state changed concurrently.");
}

/**
 * Start Google registration OTP: only a verified, brand-new Google identity
 * reaches this function. Existing users are rejected before any pending record
 * or email is created. An active pending record for the same Google identity
 * is rotated to a fresh OTP subject to the shared cooldown/send budget; a
 * different provider or Google subject is rejected without changes.
 */
export async function initiateGoogleRegistration(input: {
  name: string;
  email: string;
  googleId: string;
  profileImageUrl?: string;
}): Promise<InitiateRegistrationResult> {
  const email = input.email.trim().toLowerCase();
  const googleId = input.googleId.trim();
  if (!googleId) throw new Error("Google registration requires a Google identity.");
  const fallbackName = email.split("@")[0] ?? "";
  const name = (input.name.trim() || fallbackName || "Student").slice(0, 80);

  if ((await findUserByEmail(email)) || (await findUserByGoogleId(googleId))) {
    return { status: "existing-user" };
  }

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const now = new Date();
    const current = await findPendingByEmailWithSecrets(email);

    if (current) {
      if (isExpired(current.expiresAt, now)) {
        await deleteExpiredPendingById(String(current._id), now);
        continue;
      }
      if (pendingAuthProvider(current) !== "google" || current.googleId !== googleId) {
        return { status: "pending-conflict" };
      }

      const rotation = await attemptActiveRotation(current, now, {
        name,
        profileImageUrl: input.profileImageUrl ?? null,
      });
      if (rotation.status === "stale") continue;
      if (rotation.status === "cooldown" || rotation.status === "limit") return rotation;

      const delivered = await deliverAndCommit(email, rotation.otp, () =>
        rollbackPendingRotation(rotation.id, rotation.newOtpHash, rotation.snapshot),
      );
      return delivered === "sent" ? { status: "sent" } : { status: "email-failed" };
    }

    let created: CreatedPending;
    try {
      created = await createPendingRegistration({
        name,
        email,
        authProvider: "google",
        googleId,
        ...(input.profileImageUrl ? { profileImageUrl: input.profileImageUrl } : {}),
        now,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) continue;
      throw err;
    }

    const delivered = await deliverAndCommit(email, created.otp, () =>
      deletePendingByOtpHash(created.pendingId, created.otpHash),
    );
    return delivered === "sent" ? { status: "sent" } : { status: "email-failed" };
  }

  throw new Error("Pending registration state changed concurrently.");
}

/**
 * Rotate an active, unexpired pending registration to a fresh OTP. Expired or
 * consumed records are never revived. Works for both password and Google
 * pending records (provider identity fields are preserved).
 */
export async function resendRegistrationOtp(emailInput: string): Promise<ResendRegistrationResult> {
  const email = emailInput.trim().toLowerCase();

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt++) {
    const now = new Date();
    const current = await findPendingByEmailWithSecrets(email);
    if (!current) return { status: "not-found" };

    if (isExpired(current.expiresAt, now)) {
      await deleteExpiredPendingById(String(current._id), now);
      return { status: "expired" };
    }

    const rotation = await attemptActiveRotation(current, now);
    if (rotation.status === "stale") continue;
    if (rotation.status === "cooldown" || rotation.status === "limit") return rotation;

    const delivered = await deliverAndCommit(email, rotation.otp, () =>
      rollbackPendingRotation(rotation.id, rotation.newOtpHash, rotation.snapshot),
    );
    return delivered === "sent" ? { status: "sent" } : { status: "email-failed" };
  }

  throw new Error("Pending registration state changed concurrently.");
}

export async function verifyRegistrationOtp(
  emailInput: string,
  otp: string,
  now: Date = new Date(),
): Promise<VerifyRegistrationResult> {
  const email = emailInput.trim().toLowerCase();
  const consumed = await consumePendingOtp(email, otp, now);

  if (consumed.status !== "consumed") return consumed;

  try {
    const existing = await findUserByEmail(email);
    if (existing) return { status: "existing-user" };

    if (consumed.authProvider === "google") {
      if (!consumed.googleId) throw new Error("Pending Google registration is missing its identity.");
      if (await findUserByGoogleId(consumed.googleId)) return { status: "existing-user" };

      try {
        const user = await createUser({
          name: consumed.name,
          email: consumed.email,
          authProvider: "google",
          googleId: consumed.googleId,
          ...(consumed.profileImageUrl ? { profileImageUrl: consumed.profileImageUrl } : {}),
          role: "USER",
        });
        return { status: "created", user };
      } catch (err) {
        if ((err as { code?: number }).code === 11000) return { status: "existing-user" };
        throw err;
      }
    }

    if (!consumed.passwordHash) throw new Error("Pending password registration is missing its password hash.");
    try {
      const user = await createUser({
        name: consumed.name,
        email: consumed.email,
        passwordHash: consumed.passwordHash,
        authProvider: "password",
        role: "USER",
      });
      return { status: "created", user };
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return { status: "existing-user" };
      throw err;
    }
  } catch (err) {
    try {
      await restorePendingSnapshot(consumed.snapshot);
    } catch {
      // Preserve the original failure; the unique email index still protects.
    }
    throw err;
  }
}
