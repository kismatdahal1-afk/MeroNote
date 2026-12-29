import type { Request, Response } from "express";
import { env } from "../../config/env";
import { createUser, findUserByEmail, findUserByGoogleId } from "../repositories/user.repository";
import { issueSession } from "../services/session.service";
import { isValidEmail } from "../validators/login.validator";
import {
  buildGoogleAuthUrl,
  clearOAuthState,
  exchangeGoogleCode,
  googleOAuthEnabled,
  issueOAuthState,
  readOAuthState,
  verifyGoogleIdentity,
} from "./google.oauth";

/**
 * Google OAuth (Step 4: backend authorization-code flow).
 *
 * Google only proves identity. Afterwards the SAME MeroNote session is
 * issued via `issueSession` — no parallel session system, no Google token
 * stored/logged/returned.
 */

/** Allowlisted failure codes for the `?error=` login redirect (no open redirect). */
const GOOGLE_FAILURE_CODES = [
  "google_denied",
  "google_failed",
  "google_invalid_state",
  "google_unverified_email",
  "google_email_registered",
  "google_conflict",
] as const;

type GoogleFailureCode = (typeof GOOGLE_FAILURE_CODES)[number];

function frontendBase(): string {
  return env.clientUrl.replace(/\/+$/, "");
}

function googleFail(res: Response, code: GoogleFailureCode): void {
  res.redirect(302, `${frontendBase()}/login?error=${code}`);
}

function googlePicture(value: string | undefined): string | undefined {
  if (!value || value.length > 2048) return undefined;
  try {
    if (new URL(value).protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return value;
}

/**
 * GET /api/auth/google — start the OAuth flow (public).
 *
 * Validates configuration, binds a fresh single-use state to this browser
 * via cookie, and redirects to Google. Requests only openid/email/profile.
 */
export function googleAuth(_req: Request, res: Response): void {
  if (!googleOAuthEnabled()) {
    res.status(503).json({ status: "error", message: "Google sign-in is not available right now." });
    return;
  }
  const state = issueOAuthState(res);
  res.redirect(302, buildGoogleAuthUrl(state));
}

/**
 * GET /api/auth/google/callback — finish the OAuth flow (public, no
 * requireAuth/requireCsrf: Google redirects here cross-site without any
 * MeroNote credential, and the single-use state cookie is the CSRF proof).
 */
export async function googleCallback(req: Request, res: Response): Promise<void> {
  const denied = typeof req.query.error === "string" && req.query.error ? req.query.error : "";
  if (denied) {
    // User denied access (or Google refused): state is spent, never reused.
    clearOAuthState(res);
    googleFail(res, "google_denied");
    return;
  }

  const code = typeof req.query.code === "string" ? req.query.code : "";
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const stored = readOAuthState(req);
  // Single-use: consume before anything else, so a replay finds no state.
  clearOAuthState(res);
  if (!code || !state || !stored || state !== stored) {
    googleFail(res, "google_invalid_state");
    return;
  }

  let identity;
  try {
    identity = await verifyGoogleIdentity(await exchangeGoogleCode(code));
  } catch {
    googleFail(res, "google_failed");
    return;
  }

  const email = identity.email.trim().toLowerCase();
  if (!identity.emailVerified || !isValidEmail(email)) {
    googleFail(res, "google_unverified_email");
    return;
  }

  // Case A — stable Google identity already known: authenticate, no duplicate.
  const byGoogleId = await findUserByGoogleId(identity.sub);
  if (byGoogleId) {
    try {
      await issueSession(res, String(byGoogleId._id), byGoogleId.role, byGoogleId.sessionVersion ?? 0, env.jwtExpiresDays);
    } catch {
      res.status(500).json({ status: "error", message: "Internal server error." });
      return;
    }
    res.redirect(302, `${frontendBase()}/`);
    return;
  }

  const byEmail = await findUserByEmail(email);
  if (byEmail) {
    // Case C — password account: never link/convert. Case D — Google account
    // with a different sub: never reassign the ID. Reject, account untouched.
    googleFail(res, byEmail.googleId ? "google_conflict" : "google_email_registered");
    return;
  }

  // Case B — new Google user: one normal MeroNote document, no password.
  const fallbackName = email.split("@")[0] ?? "";
  const name = (identity.name.trim() || fallbackName || "Student").slice(0, 80);
  const picture = googlePicture(identity.picture);
  let user;
  try {
    user = await createUser({
      name,
      email,
      authProvider: "google",
      googleId: identity.sub,
      ...(picture ? { profileImageUrl: picture } : {}),
      role: "USER",
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      // Lost a creation race (same sub or same email): re-resolve by the
      // stable Google identity instead of creating a duplicate.
      const raced = await findUserByGoogleId(identity.sub);
      if (raced && raced.email === email) {
        try {
          await issueSession(res, String(raced._id), raced.role, raced.sessionVersion ?? 0, env.jwtExpiresDays);
        } catch {
          res.status(500).json({ status: "error", message: "Internal server error." });
          return;
        }
        res.redirect(302, `${frontendBase()}/`);
        return;
      }
      googleFail(res, "google_conflict");
      return;
    }
    throw err;
  }

  try {
    await issueSession(res, String(user._id), user.role, user.sessionVersion ?? 0, env.jwtExpiresDays);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  res.redirect(302, `${frontendBase()}/`);
}
