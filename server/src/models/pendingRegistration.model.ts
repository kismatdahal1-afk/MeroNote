import { Schema, model, type Document } from "mongoose";
import { AUTH_PROVIDERS, type AuthProvider } from "./enums";

/**
 * Pending signup records for the OTP-gated registration flow.
 *
 * A document exists only between registration initiation and successful OTP
 * verification. No `User` document and no session is created while a pending
 * record is alive. On successful verification the pending identity is copied
 * to a new `User` document and this record is deleted.
 *
 * Password records carry a bcrypt `passwordHash`. Google records carry the
 * verified stable `googleId` + optional external `profileImageUrl` instead and
 * have no password. Pending records are never linked across providers.
 *
 * Security rules:
 * - `passwordHash` is bcrypt only (created with the existing `hashPassword`
 *   helper). Plaintext passwords are never stored, logged, or returned.
 * - Only `otpHash` (+ per-record `otpSalt`) is stored. Plaintext OTPs are
 *   never persisted, logged, or returned in JSON.
 * - `expiresAt` uses a TTL index for eventual cleanup only. Verification
 *   must explicitly check `expiresAt > now`; TTL deletion is lazy.
 * - `resendAvailableAt` records when another OTP may be requested; initiate
 *   and resend enforce it atomically.
 * - `sendCount` / `firstSentAt` track OTP-send usage for the per-email
 *   "5 sends per 10 minutes" budget, enforced atomically by the service.
 */

export interface IPendingRegistration extends Document {
  email: string;
  name: string;
  /** Provider of the pending account; legacy records without it are password. */
  authProvider: AuthProvider;
  /** Bcrypt hash of the requested password (password records only). */
  passwordHash?: string;
  /** Verified Google stable subject/sub (Google records only). */
  googleId?: string;
  /** Validated Google profile picture URL (Google records only; optional). */
  profileImageUrl?: string;
  /** HMAC-SHA256 of the OTP with server pepper + per-record salt. */
  otpHash: string;
  /** Per-record 16-byte hex salt mixed into the OTP hash. */
  otpSalt: string;
  /** Wrong OTP attempts consumed so far. */
  attempts: number;
  /** Hard cap for wrong attempts (always 5; not user-configurable). */
  maxAttempts: number;
  /** OTP validity deadline (createdAt + 2 minutes). Explicitly checked. */
  expiresAt: Date;
  /** Earliest time another OTP may be requested (sentAt + 60 seconds). */
  resendAvailableAt: Date;
  /** OTP sends consumed in the current window (5 per 10 minutes). */
  sendCount: number;
  /** Start of the current send-count window. */
  firstSentAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const pendingRegistrationSchema = new Schema<IPendingRegistration>(
  {
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: EMAIL_PATTERN,
    },
    // Same constraints as users.name and the manual registration validator.
    name: { type: String, required: true, trim: true, minlength: 1, maxlength: 80 },
    // Legacy documents without this field are read as password registrations.
    authProvider: { type: String, required: false, enum: AUTH_PROVIDERS, default: "password" },
    // Bcrypt hash only (password provider). Never selected by default; never returned via API.
    passwordHash: {
      type: String,
      required: function (this: IPendingRegistration) {
        return (this.authProvider ?? "password") === "password";
      },
      select: false,
    },
    // Verified Google identity (Google provider). Never client-supplied.
    googleId: {
      type: String,
      required: function (this: IPendingRegistration) {
        return (this.authProvider ?? "password") === "google";
      },
      trim: true,
    },
    profileImageUrl: { type: String, required: false, trim: true, maxlength: 2048 },
    // OTP hash material. Never selected by default; never returned via API.
    otpHash: { type: String, required: true, select: false },
    otpSalt: { type: String, required: true, select: false },
    attempts: { type: Number, required: true, default: 0, min: 0 },
    maxAttempts: { type: Number, required: true, default: 5 },
    expiresAt: { type: Date, required: true },
    resendAvailableAt: { type: Date, required: true },
    sendCount: { type: Number, required: true, default: 1, min: 0 },
    firstSentAt: { type: Date, required: true },
  },
  { timestamps: true },
);

// Never leak credential material through JSON serialization.
pendingRegistrationSchema.set("toJSON", {
  transform: (_doc, ret: any) => {
    delete ret.passwordHash;
    delete ret.otpHash;
    delete ret.otpSalt;
    return ret;
  },
});
pendingRegistrationSchema.set("toObject", {
  transform: (_doc, ret: any) => {
    delete ret.passwordHash;
    delete ret.otpHash;
    delete ret.otpSalt;
    return ret;
  },
});

// Expired-record cleanup only; never a substitute for explicit expiry checks.
pendingRegistrationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const PendingRegistration = model<IPendingRegistration>(
  "PendingRegistration",
  pendingRegistrationSchema,
  "pending_registrations",
);
