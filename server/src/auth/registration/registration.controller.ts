import type { Request, Response } from "express";
import { env } from "../../config/env";
import { PendingRegistration } from "../../models";
import { sendRegistrationOtpEmail } from "../../email/gmail";
import { createUser, findUserByEmail } from "../repositories/user.repository";
import { hashPassword } from "../security/password";
import { issueSession } from "../services/session.service";
import { readString, toSafeUser } from "../utils/auth.helpers";
import { isValidEmail } from "../validators/login.validator";
import { parseRegistrationInput, validateRegistrationFields } from "../validators/registration.validator";
import {
  OTP_MAX_ATTEMPTS,
  OTP_SEND_LIMIT,
  OTP_SEND_WINDOW_SECONDS,
  consumePendingOtp,
  generateOtp,
  hashOtp,
  isValidOtpFormat,
  newOtpSalt,
  pendingExpiryFrom,
  resendAvailableFrom,
} from "./otp";

/**
 * Provisional registration endpoints (Phase 2 will rebuild this module).
 *
 * - Legacy POST /register creates a USER immediately (kept functional during
 *   Phase 1 to avoid breaking the current app; scheduled for retirement).
 * - Step 3 OTP initiate/resend and Step 4 verify keep their audited behavior:
 *   no User/session until OTP consumption, provider failures fail closed,
 *   per-email send budget + cooldown enforced atomically in MongoDB.
 *
 * Register always creates USER (admin promotion is a guarded dev script).
 */

export async function register(req: Request, res: Response): Promise<void> {
  const input = parseRegistrationInput(req.body);
  const validationError = validateRegistrationFields(input);
  if (validationError) {
    res.status(400).json({ status: "error", message: validationError });
    return;
  }

  const existing = await findUserByEmail(input.email);
  if (existing) {
    res.status(409).json({ status: "error", message: "An account with this email already exists." });
    return;
  }

  let user;
  try {
    user = await createUser({
      name: input.name,
      email: input.email,
      passwordHash: await hashPassword(input.password),
      role: "USER",
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      res.status(409).json({ status: "error", message: "An account with this email already exists." });
      return;
    }
    throw err;
  }

  // F1: stamp the current session epoch into the access JWT.
  // Registration has no remember-me UI: default refresh lifetime. A storage
  // failure here must not hang (unwrapped async handler) nor claim success:
  // the access session stays usable and a later refresh attempt re-reports.
  try {
    await issueSession(res, String(user._id), "USER", user.sessionVersion ?? 0, env.jwtExpiresDays);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  res.status(201).json({ status: "ok", data: toSafeUser(user) });
}

const OTP_SENT_MESSAGE = "Verification code sent.";
const OTP_SEND_FAILURE_MESSAGE = "We could not send the verification email. Please try again.";
const OTP_DUPLICATE_MESSAGE = "An account with this email already exists.";
const OTP_NO_PENDING_MESSAGE = "No pending verification found for this email. Please start registration first.";
const OTP_COOLDOWN_MESSAGE = "Please wait before requesting another code.";
const OTP_SEND_LIMIT_MESSAGE = "Too many verification emails. Please try again later.";

/** Whole seconds until `date` from `now` (0 when already reached). */
function retryAfterSeconds(date: Date, now: Date): number {
  return Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

/** Start of the per-email 10-minute send window ending at `now`. */
function sendWindowStart(now: Date): Date {
  return new Date(now.getTime() - OTP_SEND_WINDOW_SECONDS * 1000);
}

/** Pre-rotation pending state for rollback when the email send fails. */
interface PendingOtpSnapshot {
  name: string;
  passwordHash: string;
  otpHash: string;
  otpSalt: string;
  attempts: number;
  expiresAt: Date;
  resendAvailableAt: Date;
  sendCount: number;
  firstSentAt: Date;
}

type RotatePendingOutcome =
  | { status: "rotated"; id: string; otp: string; newOtpHash: string; snapshot: PendingOtpSnapshot }
  | { status: "cooldown"; retryAfterSeconds: number }
  | { status: "limit"; retryAfterSeconds: number }
  | { status: "not-found" };

/** Whole seconds until the current send window resets. */
function sendWindowRetryAfterSeconds(firstSentAt: Date, now: Date): number {
  return retryAfterSeconds(new Date(firstSentAt.getTime() + OTP_SEND_WINDOW_SECONDS * 1000), now);
}

/**
 * Atomically rotate the OTP of an existing pending registration AND claim
 * one per-email send slot.
 *
 * The claiming `updateOne` pins the exact pre-read `sendCount`/`firstSentAt`
 * in its filter (optimistic concurrency), so two simultaneous resends cannot
 * both claim the last slot: exactly one filter matches. A miss is
 * disambiguated by re-reading: missing record, cooldown, or exhausted
 * budget. `extraSet` lets initiation refresh name/passwordHash to the latest
 * submission; resend passes none.
 */
async function rotatePendingOtp(
  email: string,
  now: Date,
  extraSet?: { name: string; passwordHash: string },
): Promise<RotatePendingOutcome> {
  const current = await PendingRegistration.findOne({ email })
    .select("+otpHash +otpSalt +passwordHash")
    .exec();
  if (!current) return { status: "not-found" };
  if (now.getTime() < current.resendAvailableAt.getTime()) {
    return { status: "cooldown", retryAfterSeconds: retryAfterSeconds(current.resendAvailableAt, now) };
  }
  const windowStart = sendWindowStart(now);
  const windowExpired = current.firstSentAt.getTime() <= windowStart.getTime();
  if (!windowExpired && current.sendCount >= OTP_SEND_LIMIT) {
    return { status: "limit", retryAfterSeconds: sendWindowRetryAfterSeconds(current.firstSentAt, now) };
  }

  const otp = generateOtp();
  const otpSalt = newOtpSalt();
  const newOtpHash = hashOtp(otp, otpSalt);
  const rotation = {
    otpHash: newOtpHash,
    otpSalt,
    expiresAt: pendingExpiryFrom(now),
    resendAvailableAt: resendAvailableFrom(now),
    attempts: 0,
    maxAttempts: OTP_MAX_ATTEMPTS,
    ...(extraSet ?? {}),
  };
  const claimed = await PendingRegistration.updateOne(
    {
      _id: current._id,
      resendAvailableAt: { $lte: now },
      sendCount: current.sendCount,
      firstSentAt: current.firstSentAt,
    },
    windowExpired
      ? { $set: { ...rotation, sendCount: 1, firstSentAt: now } }
      : { $inc: { sendCount: 1 }, $set: rotation },
  ).exec();

  if (claimed.modifiedCount !== 1) {
    // The atomic filter is authoritative: a miss means the record vanished,
    // the cooldown is active, or the send budget is spent. (Expiry alone
    // never fails the filter — resend revives expired-but-present records.)
    const recheck = await PendingRegistration.findById(current._id).exec();
    if (!recheck) return { status: "not-found" };
    if (now.getTime() < recheck.resendAvailableAt.getTime()) {
      return { status: "cooldown", retryAfterSeconds: retryAfterSeconds(recheck.resendAvailableAt, now) };
    }
    return { status: "limit", retryAfterSeconds: sendWindowRetryAfterSeconds(recheck.firstSentAt, now) };
  }

  return {
    status: "rotated",
    id: String(current._id),
    otp,
    newOtpHash,
    snapshot: {
      name: current.name,
      passwordHash: current.passwordHash,
      otpHash: current.otpHash,
      otpSalt: current.otpSalt,
      attempts: current.attempts,
      expiresAt: current.expiresAt,
      resendAvailableAt: current.resendAvailableAt,
      sendCount: current.sendCount,
      firstSentAt: current.firstSentAt,
    },
  };
}

/**
 * Restore the pre-rotation OTP state after a send failure, so a failed
 * send consumes no slot and the previous OTP stays usable. Conditional on
 * our hash still being current — if another rotation landed meanwhile, the
 * newer state (from a later attempt) is left alone.
 */
async function rollbackRotatedOtp(id: string, newOtpHash: string, snapshot: PendingOtpSnapshot): Promise<void> {
  await PendingRegistration.updateOne({ _id: id, otpHash: newOtpHash }, { $set: { ...snapshot } }).exec();
}

/** 429 envelope shared by cooldown and send-budget rejections. */
function otpRateLimited(res: Response, message: string, retryAfterSecondsValue: number): void {
  res.status(429).json({ status: "error", message, retryAfterSeconds: retryAfterSecondsValue });
}

/**
 * Send the OTP, else fail closed: run `onFailure` (delete a fresh pending /
 * restore a rotated one so no send slot is consumed), answer a generic 500,
 * and report false. True means the email was accepted and the caller answers
 * success. Provider internals never reach the client.
 */
async function sendOtpOrFailClosed(
  res: Response,
  to: string,
  otp: string,
  onFailure: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await sendRegistrationOtpEmail({ to, otp });
    return true;
  } catch {
    await onFailure();
    res.status(500).json({ status: "error", message: OTP_SEND_FAILURE_MESSAGE });
    return false;
  }
}

/**
 * POST /api/auth/register/initiate — validate, reserve a pending
 * registration, and send the first OTP. Creates no User and no session.
 */
export async function initiateRegistration(req: Request, res: Response): Promise<void> {
  const input = parseRegistrationInput(req.body);
  const validationError = validateRegistrationFields(input);
  if (validationError) {
    res.status(400).json({ status: "error", message: validationError });
    return;
  }
  const { name, email, password } = input;

  const existing = await findUserByEmail(email);
  if (existing) {
    // Intentional existing-product behavior: same explicit duplicate
    // response as legacy register (email-enumeration trade-off documented).
    res.status(409).json({ status: "error", message: OTP_DUPLICATE_MESSAGE });
    return;
  }

  const passwordHash = await hashPassword(password);

  // At most one retry: a pending record that vanishes (TTL) between the
  // duplicate-key conflict and the rotation is recreated as fresh.
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = new Date();
    const otp = generateOtp();
    const otpSalt = newOtpSalt();
    let pending;
    try {
      pending = await PendingRegistration.create({
        name,
        email,
        passwordHash,
        otpHash: hashOtp(otp, otpSalt),
        otpSalt,
        attempts: 0,
        maxAttempts: OTP_MAX_ATTEMPTS,
        expiresAt: pendingExpiryFrom(now),
        resendAvailableAt: resendAvailableFrom(now),
        sendCount: 1,
        firstSentAt: now,
      });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        // Same email already pending: rotate under cooldown/budget guards
        // (repeated initiate calls cannot bypass the 60-second cooldown).
        const outcome = await rotatePendingOtp(email, new Date(), { name, passwordHash });
        if (outcome.status === "rotated") {
          const sent = await sendOtpOrFailClosed(res, email, outcome.otp, () =>
            rollbackRotatedOtp(outcome.id, outcome.newOtpHash, outcome.snapshot),
          );
          if (sent) res.json({ status: "ok", message: OTP_SENT_MESSAGE });
          return;
        }
        if (outcome.status === "not-found") continue;
        if (outcome.status === "cooldown") {
          otpRateLimited(res, OTP_COOLDOWN_MESSAGE, outcome.retryAfterSeconds);
          return;
        }
        otpRateLimited(res, OTP_SEND_LIMIT_MESSAGE, outcome.retryAfterSeconds);
        return;
      }
      throw err;
    }

    // Fail closed without blocking retry: a fresh pending that never
    // reached the inbox is removed, so the next attempt starts clean.
    const sent = await sendOtpOrFailClosed(res, email, otp, () =>
      PendingRegistration.deleteOne({ _id: pending._id }).exec(),
    );
    if (sent) res.json({ status: "ok", message: OTP_SENT_MESSAGE });
    return;
  }

  res.status(500).json({ status: "error", message: "Internal server error." });
}

/**
 * POST /api/auth/register/resend — rotate to a brand-new OTP and re-send it.
 * Old OTP dies immediately, attempts reset, expiry/cooldown restart, and the
 * per-email send budget is claimed atomically. Creates no User, no session.
 */
export async function resendRegistrationOtp(req: Request, res: Response): Promise<void> {
  const email = readString(req.body, "email").toLowerCase();
  if (!isValidEmail(email)) {
    res.status(400).json({ status: "error", message: "Enter a valid email address." });
    return;
  }

  const outcome = await rotatePendingOtp(email, new Date());
  if (outcome.status === "not-found") {
    res.status(400).json({ status: "error", message: OTP_NO_PENDING_MESSAGE });
    return;
  }
  if (outcome.status === "cooldown") {
    otpRateLimited(res, OTP_COOLDOWN_MESSAGE, outcome.retryAfterSeconds);
    return;
  }
  if (outcome.status === "limit") {
    otpRateLimited(res, OTP_SEND_LIMIT_MESSAGE, outcome.retryAfterSeconds);
    return;
  }

  const sent = await sendOtpOrFailClosed(res, email, outcome.otp, () =>
    rollbackRotatedOtp(outcome.id, outcome.newOtpHash, outcome.snapshot),
  );
  if (sent) res.json({ status: "ok", message: OTP_SENT_MESSAGE });
}

/**
 * Step 4 OTP verification + account creation (final backend registration step).
 *
 * Flow: validate → atomically consume the OTP via the Step 2 primitive
 * (pending record is deleted on success; name/passwordHash arrive in the
 * consume result) → re-check `User` → `User.create` (unique index is the
 * final race boundary) → `issueSession` (the normal MeroNote session).
 *
 * Invariants: no User and no session unless the OTP was consumed AND the
 * User was created. Exhausted attempt budgets answer 429 with
 * `retryAfterSeconds` derived from the dead OTP's `expiresAt`, consistent
 * with the Step 3 rate-limit contract.
 */

const OTP_INVALID_MESSAGE = "Incorrect verification code.";
const OTP_EXPIRED_MESSAGE = "Verification code has expired. Please request a new one.";
const OTP_EXHAUSTED_MESSAGE = "Too many incorrect attempts. Please request a new code.";
const OTP_CONSUMED_MESSAGE = "This verification code has already been used. Please request a new one.";

/**
 * POST /api/auth/register/verify — consume the OTP, create the real User
 * from the trusted pending data, and issue the normal MeroNote session.
 * Public (pre-session). The stored bcrypt hash is transferred verbatim —
 * never re-hashed. No OTP/user-credential material ever leaves in responses.
 */
export async function verifyRegistration(req: Request, res: Response): Promise<void> {
  const email = readString(req.body, "email").toLowerCase();
  const otp = readString(req.body, "otp");
  if (!isValidEmail(email)) {
    res.status(400).json({ status: "error", message: "Enter a valid email address." });
    return;
  }
  if (!isValidOtpFormat(otp)) {
    res.status(400).json({ status: "error", message: OTP_INVALID_MESSAGE });
    return;
  }

  const outcome = await consumePendingOtp(email, otp);
  if (outcome.status === "invalid") {
    res.status(400).json({ status: "error", message: OTP_INVALID_MESSAGE, attemptsLeft: outcome.attemptsLeft });
    return;
  }
  if (outcome.status === "expired") {
    res.status(400).json({ status: "error", message: OTP_EXPIRED_MESSAGE });
    return;
  }
  if (outcome.status === "exhausted") {
    const dead = await PendingRegistration.findOne({ email }).select("expiresAt").exec();
    otpRateLimited(
      res,
      OTP_EXHAUSTED_MESSAGE,
      dead ? retryAfterSeconds(dead.expiresAt, new Date()) : 0,
    );
    return;
  }
  if (outcome.status === "not-found" || outcome.status === "already-consumed") {
    const message = outcome.status === "not-found" ? OTP_NO_PENDING_MESSAGE : OTP_CONSUMED_MESSAGE;
    res.status(400).json({ status: "error", message });
    return;
  }

  // OTP consumed exactly once (Step 2 atomic delete). Re-check the User:
  // another flow (e.g. legacy register) may have claimed the email since
  // initiation. The unique index below remains the final race boundary.
  const existing = await findUserByEmail(email);
  if (existing) {
    res.status(409).json({ status: "error", message: OTP_DUPLICATE_MESSAGE });
    return;
  }

  let user;
  try {
    user = await createUser({
      name: outcome.name,
      email: outcome.email,
      passwordHash: outcome.passwordHash,
      authProvider: "password",
      role: "USER",
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      res.status(409).json({ status: "error", message: OTP_DUPLICATE_MESSAGE });
      return;
    }
    throw err;
  }

  // Same session contract as normal registration/login. A storage failure
  // must not claim success: the account itself is valid and retry is login.
  try {
    await issueSession(res, String(user._id), "USER", user.sessionVersion ?? 0, env.jwtExpiresDays);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  res.status(201).json({ status: "ok", data: toSafeUser(user) });
}
