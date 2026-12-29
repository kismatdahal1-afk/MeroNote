/**
 * Frontend Google OAuth entry (Phase 3: fixed-intent redirect flow).
 *
 * The browser only navigates to the backend OAuth endpoint — the backend
 * owns authorization, state/intent binding, PKCE, code exchange, identity
 * verification, and the session. No Google SDK, no client secret, and no
 * token handling here.
 * Error codes below mirror the backend allowlist in
 * `server/src/auth/google/google.types.ts` (GOOGLE_FAILURE_CODES).
 */

const API_URL = import.meta.env.VITE_API_URL ?? "http://localhost:5000";

export const GOOGLE_INTENTS = ["login", "signup"] as const;
export type GoogleIntent = (typeof GOOGLE_INTENTS)[number];

/** Backend Google OAuth entry point for one fixed intent. */
export function googleOAuthUrl(intent: GoogleIntent): string {
  return `${API_URL}/api/auth/google/${intent}`;
}

/** Button label, including the loading state while navigating to Google. */
export function googleButtonLabel(intent: GoogleIntent, redirecting = false): string {
  if (redirecting) return "Redirecting to Google...";
  return intent === "login" ? "Continue with Google" : "Sign up with Google";
}

/** Backend OAuth failure codes the frontend knows how to explain. */
export const GOOGLE_ERROR_CODES = [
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

export type GoogleErrorCode = (typeof GOOGLE_ERROR_CODES)[number];

const GOOGLE_ERROR_MESSAGES: Record<GoogleErrorCode, string> = {
  google_denied: "Google sign-in was cancelled. Please try again.",
  google_failed: "Google sign-in failed. Please try again.",
  google_invalid_state: "Your Google sign-in session expired. Please try again.",
  google_unverified_email: "Your Google email address is not verified. Please verify it with Google and try again.",
  google_email_registered: "This email is already registered. Please log in with your password.",
  google_conflict: "This Google account can't be used with your MeroNote account. Please try a different account.",
  google_not_registered: "No MeroNote account exists for this Google account. Please sign up with Google.",
  google_signup_exists: "A MeroNote account already exists for this Google account. Please log in with Google.",
  google_pending_conflict:
    "A different verification is already pending for this email. Please verify that email or wait for it to expire.",
  google_signup_rate_limited: "Too many verification codes were requested. Please wait a moment and try again.",
  google_signup_email_failed: "We could not send the verification email. Please try again.",
};

/** User-facing message for a backend `?error=` code, or null when unknown. */
export function googleErrorMessage(code: string | null): string | null {
  if (!code) return null;
  return (GOOGLE_ERROR_MESSAGES as Record<string, string>)[code] ?? null;
}
