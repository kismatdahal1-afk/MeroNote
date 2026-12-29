import type { IUser } from "../../models";

export const GOOGLE_INTENTS = ["login", "signup"] as const;
export type GoogleIntent = (typeof GOOGLE_INTENTS)[number];

/** Allowlisted failure codes for safe `?error=` frontend redirects. */
export const GOOGLE_FAILURE_CODES = [
  "google_denied",
  "google_failed",
  "google_invalid_state",
  "google_unverified_email",
  "google_email_registered",
  "google_conflict",
  "google_not_registered",
  "google_signup_exists",
  "google_pending_conflict",
  "google_signup_rate_limited",
  "google_signup_email_failed",
] as const;

export type GoogleFailureCode = (typeof GOOGLE_FAILURE_CODES)[number];

export type GoogleCallbackResult =
  | { status: "login-success"; user: IUser }
  | { status: "signup-pending"; email: string }
  | { status: "failure"; code: GoogleFailureCode; intent: GoogleIntent | null };
