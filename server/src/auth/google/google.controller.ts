import type { Request, Response } from "express";
import { env } from "../../config/env";
import { clearRefreshCookie, clearSessionCookie } from "../security/cookies";
import { clearCsrfCookie } from "../security/csrf";
import { issueSession } from "../services/session.service";
import { clearOAuthState, googleOAuthEnabled, issueOAuthStateCookie, readOAuthState } from "./google.oauth";
import { completeGoogleOAuth, startGoogleOAuth } from "./google.service";
import type { GoogleCallbackResult, GoogleFailureCode, GoogleIntent } from "./google.types";

/**
 * Google OAuth HTTP entry points (Phase 3).
 *
 * Login and Signup have separate fixed-intent entry routes. The callback
 * consumes the server-side transaction created by that route, then either
 * authenticates an existing Google identity (Login) or sends an OTP to finish
 * creating a new Google account (Signup). Google only proves identity; the
 * normal MeroNote session is issued via `issueSession`.
 */

function frontendBase(): string {
  return env.clientUrl.replace(/\/+$/, "");
}

function failurePage(code: GoogleFailureCode, intent: GoogleIntent | null): "login" | "register" {
  if (
    code === "google_not_registered" ||
    (intent === "login" && code !== "google_signup_exists")
  ) {
    return "login";
  }
  if (
    code === "google_signup_exists" ||
    code === "google_pending_conflict" ||
    code === "google_signup_rate_limited" ||
    code === "google_signup_email_failed"
  ) {
    return "register";
  }
  return intent === "signup" ? "register" : "login";
}

function redirectFailure(res: Response, code: GoogleFailureCode, intent: GoogleIntent | null): void {
  res.redirect(302, `${frontendBase()}/${failurePage(code, intent)}?error=${code}`);
}

function redirectLoginFailure(res: Response, code: GoogleFailureCode): void {
  res.redirect(302, `${frontendBase()}/login?error=${code}`);
}

async function startGoogle(req: Request, res: Response, intent: GoogleIntent): Promise<void> {
  void req;
  if (!googleOAuthEnabled()) {
    res.status(503).json({ status: "error", message: "Google sign-in is not available right now." });
    return;
  }
  try {
    const { state, authUrl } = await startGoogleOAuth(intent);
    issueOAuthStateCookie(res, state);
    res.redirect(302, authUrl);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
  }
}

/** GET /api/auth/google/login — start Google Login (existing accounts only). */
export function googleLoginStart(req: Request, res: Response): Promise<void> {
  return startGoogle(req, res, "login");
}

/** GET /api/auth/google/signup — start Google Signup (new accounts only). */
export function googleSignupStart(req: Request, res: Response): Promise<void> {
  return startGoogle(req, res, "signup");
}

/**
 * GET /api/auth/google/callback — finish the OAuth flow (public, no
 * requireAuth/requireCsrf: Google redirects here cross-site without any
 * MeroNote credential, and the single-use state cookie + transaction are the
 * CSRF/replay proof).
 */
export async function googleCallback(req: Request, res: Response): Promise<void> {
  const providerError = typeof req.query.error === "string" && req.query.error ? req.query.error : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const stored = readOAuthState(req);
  // Single-use: consume the browser cookie before any exchange or lookup.
  clearOAuthState(res);

  let result: GoogleCallbackResult;
  try {
    result = await completeGoogleOAuth({
      code,
      state,
      storedState: stored,
      providerError,
    });
  } catch {
    result = { status: "failure", code: "google_failed", intent: null };
  }

  if (result.status === "failure") {
    redirectFailure(res, result.code, result.intent);
    return;
  }

  if (result.status === "signup-pending") {
    res.redirect(302, `${frontendBase()}/register/verify?email=${encodeURIComponent(result.email)}`);
    return;
  }

  const user = result.user;
  try {
    await issueSession(
      res,
      String(user._id),
      user.role,
      user.sessionVersion ?? 0,
      env.jwtExpiresDays,
    );
  } catch {
    clearSessionCookie(res);
    clearRefreshCookie(res);
    clearCsrfCookie(res);
    redirectLoginFailure(res, "google_failed");
    return;
  }
  res.redirect(302, `${frontendBase()}/`);
}
