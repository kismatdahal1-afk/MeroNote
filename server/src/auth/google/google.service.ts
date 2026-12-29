import type { IUser } from "../../models";
import { findUserByEmail, findUserByGoogleId } from "../repositories/user.repository";
import { isValidEmail } from "../validators/login.validator";
import { initiateGoogleRegistration } from "../registration/registration.service";
import { createOAuthTransaction, consumeOAuthTransaction } from "./google.repository";
import {
  STATE_MAX_AGE_MS,
  buildGoogleAuthUrl,
  createPkcePair,
  exchangeGoogleCode,
  GoogleIdentityError,
  hashOAuthState,
  newOAuthNonce,
  newOAuthState,
  verifyGoogleIdentity,
  type GoogleIdentity,
} from "./google.oauth";
import type { GoogleCallbackResult, GoogleFailureCode, GoogleIntent } from "./google.types";

function failure(
  code: GoogleFailureCode,
  intent: GoogleIntent | null,
): GoogleCallbackResult {
  return { status: "failure", code, intent };
}

function isGoogleAccount(user: IUser): boolean {
  return user.authProvider === "google" || Boolean(user.googleId);
}

/** Validate the Google avatar URL; only https reference URLs are stored. */
export function sanitizeGooglePicture(value: string | undefined): string | undefined {
  if (!value || value.length > 2048) return undefined;
  try {
    if (new URL(value).protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return value;
}

/**
 * Begin an OAuth flow for one fixed intent. The state is recorded server-side
 * (hashed) with its nonce + PKCE verifier so the callback can enforce
 * one-time use, expiry, and the exact login/signup purpose.
 */
export async function startGoogleOAuth(intent: GoogleIntent): Promise<{ state: string; authUrl: string }> {
  const state = newOAuthState();
  const nonce = newOAuthNonce();
  const { verifier, challenge } = createPkcePair();
  const expiresAt = new Date(Date.now() + STATE_MAX_AGE_MS);
  await createOAuthTransaction({
    state,
    intent,
    nonce,
    codeVerifier: verifier,
    expiresAt,
  });
  return {
    state,
    authUrl: buildGoogleAuthUrl({ state, nonce, codeChallenge: challenge }),
  };
}

async function completeLogin(identity: GoogleIdentity, email: string): Promise<GoogleCallbackResult> {
  const byGoogleId = await findUserByGoogleId(identity.sub);
  if (byGoogleId) return { status: "login-success", user: byGoogleId };

  const byEmail = await findUserByEmail(email);
  if (byEmail) {
    if (isGoogleAccount(byEmail)) return failure("google_conflict", "login");
    return failure("google_email_registered", "login");
  }
  return failure("google_not_registered", "login");
}

async function completeSignup(identity: GoogleIdentity, email: string): Promise<GoogleCallbackResult> {
  const byGoogleId = await findUserByGoogleId(identity.sub);
  if (byGoogleId) return failure("google_signup_exists", "signup");

  const byEmail = await findUserByEmail(email);
  if (byEmail) {
    if (isGoogleAccount(byEmail)) return failure("google_conflict", "signup");
    return failure("google_email_registered", "signup");
  }

  const name = identity.name;
  const picture = sanitizeGooglePicture(identity.picture);
  const outcome = await initiateGoogleRegistration({
    name,
    email,
    googleId: identity.sub,
    ...(picture ? { profileImageUrl: picture } : {}),
  });
  switch (outcome.status) {
    case "sent":
      return { status: "signup-pending", email };
    case "existing-user":
      return failure("google_signup_exists", "signup");
    case "pending-conflict":
      return failure("google_pending_conflict", "signup");
    case "cooldown":
    case "limit":
      return failure("google_signup_rate_limited", "signup");
    case "email-failed":
      return failure("google_signup_email_failed", "signup");
  }
}

/**
 * Finish OAuth: verify browser state against the stored transaction, consume
 * it exactly once, exchange/verify Google's identity, then apply the strict
 * account policy for the transaction's fixed intent.
 *
 * Google Login only authenticates an existing user matched by stable Google
 * subject. Google Signup only stages an OTP pending registration for a new
 * identity. Only successful OTP verification creates a Google user/session.
 */
export async function completeGoogleOAuth(input: {
  code: string;
  state: string;
  storedState: string;
  providerError: string;
}): Promise<GoogleCallbackResult> {
  if (!input.state || !input.storedState || input.state !== input.storedState) {
    return failure("google_invalid_state", null);
  }

  let transaction;
  try {
    transaction = await consumeOAuthTransaction(input.state);
  } catch {
    return failure("google_invalid_state", null);
  }
  if (!transaction) return failure("google_invalid_state", null);

  const intent = transaction.intent;
  if (input.providerError || !input.code) {
    return failure(input.providerError ? "google_denied" : "google_failed", intent);
  }

  let identity: GoogleIdentity;
  try {
    const idToken = await exchangeGoogleCode(input.code, transaction.codeVerifier);
    identity = await verifyGoogleIdentity(idToken, transaction.nonce);
  } catch (err) {
    if (err instanceof GoogleIdentityError && err.reason === "unverified_email") {
      return failure("google_unverified_email", intent);
    }
    return failure("google_failed", intent);
  }

  if (
    !identity ||
    typeof identity.sub !== "string" ||
    !identity.sub.trim() ||
    typeof identity.email !== "string"
  ) {
    return failure("google_failed", intent);
  }
  if (!identity.emailVerified) return failure("google_unverified_email", intent);
  const email = identity.email.trim().toLowerCase();
  if (!isValidEmail(email)) return failure("google_failed", intent);

  try {
    if (intent === "login") return await completeLogin(identity, email);
    return await completeSignup(identity, email);
  } catch {
    return failure("google_failed", intent);
  }
}

/** Exported for tests that need the hashed state shape without a DB call. */
export { hashOAuthState };
