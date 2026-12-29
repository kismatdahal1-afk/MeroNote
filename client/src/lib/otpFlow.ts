/**
 * Step 5 OTP registration flow helpers (UI-only, no network).
 *
 * Only the *pending email* (non-sensitive routing context) may touch browser
 * storage so an OTP-page refresh can recover gracefully. The password, the
 * OTP, and every token are never stored, never placed in URLs, and never
 * logged — the backend pending record already holds the bcrypt password hash.
 */

import { normalizeRegistrationEmail } from "./registrationRules";

export const OTP_LENGTH = 6;
export const INITIAL_RESEND_COOLDOWN_SECONDS = 60;
/** OTP validity window in seconds (UX display only; the backend enforces it). */
export const OTP_VALIDITY_SECONDS = 120;

/** sessionStorage key for the pending verification email (non-sensitive). */
const PENDING_EMAIL_KEY = "meronote_pending_email";

/**
 * sessionStorage key for the OTP issuance timestamp (Unix milliseconds).
 * Non-sensitive timing context only — lets the expiry countdown survive a
 * page refresh. Never the OTP, password, token, or hash.
 */
const OTP_ISSUED_AT_KEY = "meronote_otp_issued_at";

function storage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function savePendingEmail(email: string): void {
  try {
    storage()?.setItem(PENDING_EMAIL_KEY, email);
  } catch {
    // Storage unavailable — location state still carries the email.
  }
}

export function readPendingEmail(): string {
  try {
    return storage()?.getItem(PENDING_EMAIL_KEY) ?? "";
  } catch {
    return "";
  }
}

export function clearPendingEmail(): void {
  try {
    storage()?.removeItem(PENDING_EMAIL_KEY);
  } catch {
    // Nothing to clean.
  }
}

export interface ResolvedOtpEmail {
  email: string;
  /** True when the email came from the post-OAuth redirect query. */
  fromQuery: boolean;
}

/**
 * Choose the pending verification email: backend OAuth redirect query first,
 * then navigation state, then the sessionStorage fallback. Only the email is
 * ever carried in the query — never an OTP, password, or token.
 */
export function resolveOtpEmail(input: {
  queryEmail?: string | null;
  stateEmail?: unknown;
  storedEmail?: string;
}): ResolvedOtpEmail {
  const fromQuery = typeof input.queryEmail === "string" ? normalizeRegistrationEmail(input.queryEmail) : "";
  if (fromQuery) return { email: fromQuery, fromQuery: true };
  if (typeof input.stateEmail === "string") {
    const fromState = normalizeRegistrationEmail(input.stateEmail);
    if (fromState) return { email: fromState, fromQuery: false };
  }
  return { email: normalizeRegistrationEmail(input.storedEmail ?? ""), fromQuery: false };
}

/** Record when the current OTP was issued (defaults to now). */
export function saveOtpIssuedAt(now: number = Date.now()): void {
  try {
    storage()?.setItem(OTP_ISSUED_AT_KEY, String(now));
  } catch {
    // Storage unavailable — the countdown restarts full on refresh.
  }
}

/** Read the stored OTP issuance timestamp, or null when absent/invalid. */
export function readOtpIssuedAt(): number | null {
  try {
    const raw = storage()?.getItem(OTP_ISSUED_AT_KEY);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export function clearOtpIssuedAt(): void {
  try {
    storage()?.removeItem(OTP_ISSUED_AT_KEY);
  } catch {
    // Nothing to clean.
  }
}

/**
 * Remaining OTP lifetime in whole seconds from an issuance timestamp.
 * Clamped at zero (and at the full window for future timestamps);
 * UX display only — the backend enforces expiry.
 */
export function remainingOtpSeconds(
  issuedAt: number | null,
  now: number = Date.now(),
  validitySeconds: number = OTP_VALIDITY_SECONDS,
): number {
  if (issuedAt === null) return validitySeconds;
  const elapsed = Math.floor((now - issuedAt) / 1000);
  return Math.max(0, Math.min(validitySeconds, validitySeconds - elapsed));
}

/** `true` for exactly 6 ASCII digits (client pre-check; backend is authoritative). */
export function isValidOtpFormat(otp: string): boolean {
  return new RegExp(`^\\d{${OTP_LENGTH}}$`).test(otp);
}

/**
 * Whether a completed OTP should auto-submit. True only for a full valid
 * code while no verification is in flight, and only if this exact code was
 * not already auto-submitted (a failed attempt must never retrigger itself
 * when the loading flag settles — otherwise one wrong code would burn every
 * backend attempt in a retry loop). Manual Enter always stays available.
 */
export function shouldAutoSubmitOtp(otp: string, busy: boolean, lastAutoSubmitted = ""): boolean {
  return !busy && isValidOtpFormat(otp) && otp !== lastAutoSubmitted;
}

/**
 * A 400 meaning this pending OTP can never be verified or resent again
 * (expired, already consumed, or removed). Only a fresh registration helps.
 */
export function shouldRestartOtpFlow(status: number, message: string): boolean {
  return status === 400 && /expired|already been used|no pending verification/i.test(message);
}

/**
 * Distribute pasted digits across the OTP boxes starting at the focused box.
 * Only numeric digits participate; the result stays within OTP_LENGTH. When
 * the prefix before the focused box is intact it is preserved (so pasting
 * completes a partially typed code); a gap before it falls back to filling
 * from the start rather than losing typed digits. Pure and unit-testable —
 * the component only supplies the focused index and applies the result.
 */
export interface DistributedPaste {
  value: string;
  /** First empty box after the write (clamped); the last box when full. */
  focusIndex: number;
}

export function distributePastedOtp(current: string, startIndex: number, pasted: string): DistributedPaste {
  const digits = pasted.replace(/\D/g, "").slice(0, OTP_LENGTH);
  const start = Number.isFinite(startIndex)
    ? Math.max(0, Math.min(OTP_LENGTH - 1, Math.floor(startIndex)))
    : 0;
  if (!digits) return { value: current, focusIndex: start };
  const head = current.slice(0, start);
  const value = (head + digits).slice(0, OTP_LENGTH);
  return { value, focusIndex: Math.min(head.length + digits.length, OTP_LENGTH - 1) };
}

/** Format a countdown as MM:SS (clamped at zero; UX display only). */
export function formatCountdownMMSS(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Mask an email for display (`k***@gmail.com`). Never used for lookups —
 * the full email is sent to the API.
 */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  if (at <= 0) return "***";
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const shown = local.slice(0, 1);
  return `${shown}***@${domain}`;
}
