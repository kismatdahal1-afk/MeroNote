import type { AuthProvider, IUser } from "../../models";

/** Values needed to restore a pending registration if account creation fails. */
export interface PendingOtpSnapshot {
  name: string;
  email: string;
  authProvider: AuthProvider;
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

export type InitiateRegistrationResult =
  | { status: "sent" }
  | { status: "existing-user" }
  | { status: "pending-conflict" }
  | { status: "cooldown"; retryAfterSeconds: number }
  | { status: "limit"; retryAfterSeconds: number }
  | { status: "email-failed" };

export type ResendRegistrationResult =
  | { status: "sent" }
  | { status: "not-found" }
  | { status: "expired" }
  | { status: "cooldown"; retryAfterSeconds: number }
  | { status: "limit"; retryAfterSeconds: number }
  | { status: "email-failed" };

export type VerifyRegistrationResult =
  | { status: "created"; user: IUser }
  | { status: "invalid"; attemptsLeft: number }
  | { status: "expired" }
  | { status: "exhausted" }
  | { status: "not-found" }
  | { status: "already-consumed" }
  | { status: "existing-user" };

export type ConsumePendingResult =
  | {
      status: "consumed";
      email: string;
      name: string;
      authProvider: AuthProvider;
      passwordHash?: string;
      googleId?: string;
      profileImageUrl?: string;
      snapshot: PendingOtpSnapshot;
    }
  | { status: "invalid"; attemptsLeft: number }
  | { status: "expired" }
  | { status: "exhausted" }
  | { status: "not-found" }
  | { status: "already-consumed" };
