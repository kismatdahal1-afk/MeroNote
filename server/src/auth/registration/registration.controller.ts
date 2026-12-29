import type { Request, Response } from "express";
import { env } from "../../config/env";
import { issueSession } from "../services/session.service";
import { readString, toSafeUser } from "../utils/auth.helpers";
import { isValidEmail } from "../validators/login.validator";
import { parseRegistrationInput, validateRegistrationFields } from "../validators/registration.validator";
import { isValidOtpFormat } from "./otp";
import { findPendingExpiryByEmail } from "./registration.repository";
import {
  initiateRegistration as initiateRegistrationService,
  resendRegistrationOtp as resendRegistrationService,
  verifyRegistrationOtp,
} from "./registration.service";

const OTP_SENT_MESSAGE = "Verification code sent.";
const OTP_SEND_FAILURE_MESSAGE = "We could not send the verification email. Please try again.";
const OTP_DUPLICATE_MESSAGE = "An account with this email already exists.";
const OTP_PROVIDER_CONFLICT_MESSAGE =
  "A Google sign-up verification is already pending for this email. Please verify that email or wait for it to expire.";
const OTP_NO_PENDING_MESSAGE = "No pending verification found for this email. Please start registration first.";
const OTP_EXPIRED_MESSAGE = "Verification code has expired. Please request a new one.";
const OTP_COOLDOWN_MESSAGE = "Please wait before requesting another code.";
const OTP_SEND_LIMIT_MESSAGE = "Too many verification emails. Please try again later.";
const OTP_INVALID_MESSAGE = "Incorrect verification code.";
const OTP_EXHAUSTED_MESSAGE = "Too many incorrect attempts. Please request a new code.";
const OTP_CONSUMED_MESSAGE = "This verification code has already been used. Please request a new one.";

function retryAfterSeconds(date: Date, now: Date): number {
  return Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

function otpRateLimited(res: Response, message: string, retryAfterSecondsValue: number): void {
  res.status(429).json({ status: "error", message, retryAfterSeconds: retryAfterSecondsValue });
}

/**
 * POST /api/auth/register/initiate — validate, reserve or rotate a pending
 * registration, and send a fresh OTP. Creates no User and no session.
 */
export async function initiateRegistration(req: Request, res: Response): Promise<void> {
  const input = parseRegistrationInput(req.body);
  const validationError = validateRegistrationFields(input);
  if (validationError) {
    res.status(400).json({ status: "error", message: validationError });
    return;
  }

  const outcome = await initiateRegistrationService(input);
  if (outcome.status === "existing-user") {
    res.status(409).json({ status: "error", message: OTP_DUPLICATE_MESSAGE });
    return;
  }
  if (outcome.status === "pending-conflict") {
    res.status(409).json({ status: "error", message: OTP_PROVIDER_CONFLICT_MESSAGE });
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
  if (outcome.status === "email-failed") {
    res.status(500).json({ status: "error", message: OTP_SEND_FAILURE_MESSAGE });
    return;
  }
  res.json({ status: "ok", message: OTP_SENT_MESSAGE });
}

/**
 * POST /api/auth/register/resend — rotate an active pending registration to a
 * brand-new OTP and send it. Expired or consumed registrations are rejected.
 */
export async function resendRegistrationOtp(req: Request, res: Response): Promise<void> {
  const email = readString(req.body, "email").toLowerCase();
  if (!isValidEmail(email)) {
    res.status(400).json({ status: "error", message: "Enter a valid email address." });
    return;
  }

  const outcome = await resendRegistrationService(email);
  if (outcome.status === "not-found") {
    res.status(400).json({ status: "error", message: OTP_NO_PENDING_MESSAGE });
    return;
  }
  if (outcome.status === "expired") {
    res.status(400).json({ status: "error", message: OTP_EXPIRED_MESSAGE });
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
  if (outcome.status === "email-failed") {
    res.status(500).json({ status: "error", message: OTP_SEND_FAILURE_MESSAGE });
    return;
  }
  res.json({ status: "ok", message: OTP_SENT_MESSAGE });
}

/**
 * POST /api/auth/register/verify — atomically consume the OTP, create the
 * User from trusted pending data, and issue the normal MeroNote session.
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

  const now = new Date();
  const outcome = await verifyRegistrationOtp(email, otp, now);
  if (outcome.status === "invalid") {
    res.status(400).json({ status: "error", message: OTP_INVALID_MESSAGE, attemptsLeft: outcome.attemptsLeft });
    return;
  }
  if (outcome.status === "expired") {
    res.status(400).json({ status: "error", message: OTP_EXPIRED_MESSAGE });
    return;
  }
  if (outcome.status === "exhausted") {
    const pending = await findPendingExpiryByEmail(email);
    otpRateLimited(res, OTP_EXHAUSTED_MESSAGE, pending ? retryAfterSeconds(pending.expiresAt, now) : 0);
    return;
  }
  if (outcome.status === "not-found" || outcome.status === "already-consumed") {
    const message = outcome.status === "not-found" ? OTP_NO_PENDING_MESSAGE : OTP_CONSUMED_MESSAGE;
    res.status(400).json({ status: "error", message });
    return;
  }
  if (outcome.status === "existing-user") {
    res.status(409).json({ status: "error", message: OTP_DUPLICATE_MESSAGE });
    return;
  }

  const user = outcome.user;
  try {
    await issueSession(res, String(user._id), "USER", user.sessionVersion ?? 0, env.jwtExpiresDays);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  res.status(201).json({ status: "ok", data: toSafeUser(user) });
}
