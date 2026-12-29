import type { Request, Response } from "express";
import { env } from "../../config/env";
import { AuthServiceError } from "../errors/auth.errors";
import {
  bumpSessionVersion,
  findUserById,
} from "../repositories/user.repository";
import { clearRefreshCookie, clearSessionCookie, setRefreshCookie, setSessionCookie } from "../security/cookies";
import { clearCsrfCookie, issueCsrfToken } from "../security/csrf";
import {
  refreshCookieName,
  rememberMeDays,
  sessionCookieName,
  verifySessionToken,
} from "../security/tokens";
import { authenticateWithPassword } from "../services/authentication.service";
import {
  consumeRefreshToken,
  findRefreshTokenOwner,
  issueSession,
  revokeUserRefreshFamilies,
} from "../services/session.service";
import type { SessionClaims } from "../types/auth.types";
import { toSafeUser } from "../utils/auth.helpers";
import { isValidLoginInput, parseLoginInput } from "../validators/login.validator";

/**
 * Auth endpoints: login / logout / refresh / csrf bootstrap.
 *
 * F4 lifecycle: the session cookie holds a short-lived access JWT (minutes);
 * login duration lives in the rotating opaque refresh token (HttpOnly
 * `meronote_refresh` cookie, SHA-256 hashes in MongoDB). Login/register mint
 * a fresh family; refresh rotates one-time-use records; logout bumps the F1
 * epoch AND revokes every family, so neither credential can resurrect the
 * session.
 *
 * Conventions:
 * - Login failures return one generic message (no user enumeration).
 * - passwordHash is never selected except for the login comparison and is
 *   never present in any response. Passwords/tokens are never logged.
 * - Raw refresh tokens never appear in JSON, logs, or the database.
 */

export async function login(req: Request, res: Response): Promise<void> {
  const input = parseLoginInput(req.body);

  const fail = (): void => {
    res.status(401).json({ status: "error", message: "Invalid email or password." });
  };

  if (!isValidLoginInput(input)) {
    fail();
    return;
  }

  let user;
  try {
    user = await authenticateWithPassword(input.email, input.password);
  } catch (err) {
    if (err instanceof AuthServiceError) {
      res.status(err.statusCode).json({ status: "error", message: err.message });
      return;
    }
    throw err;
  }

  // F1: stamp the current session epoch into the access JWT.
  // Long-lived duration lives here: normal login 7d, remember-me 30d. Same
  // hang/success honesty as register on storage failure.
  try {
    await issueSession(
      res,
      String(user._id),
      user.role,
      user.sessionVersion ?? 0,
      input.remember ? rememberMeDays() : env.jwtExpiresDays,
    );
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  res.json({ status: "ok", data: toSafeUser(user) });
}

/**
 * POST /api/auth/refresh — rotate the refresh token (CSRF-guarded route).
 *
 * 1. Read the opaque token from its HttpOnly cookie (generic 401 if absent).
 * 2. Atomically consume it: exactly one concurrent request can win.
 * 3. Reuse/expiry/unknown hash → family revoked where applicable, generic 401.
 * 4. Winner with live user + current F1 epoch → fresh short-lived access JWT
 *    + child refresh token, SafeUser body. No raw token ever in JSON.
 */
export async function refresh(req: Request, res: Response): Promise<void> {
  const denied = (): void => {
    res.status(401).json({ status: "error", message: "Authentication required." });
  };
  const raw: unknown = req.cookies?.[refreshCookieName()];
  if (typeof raw !== "string" || !raw) {
    denied();
    return;
  }
  let result;
  try {
    result = await consumeRefreshToken(raw);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  if (result.status !== "rotated") {
    denied();
    return;
  }
  let user;
  try {
    user = await findUserById(result.userId);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }
  if (!user) {
    denied();
    return;
  }
  // F1: the rotated access JWT carries the live session epoch.
  setSessionCookie(res, String(user._id), user.role, user.sessionVersion ?? 0);
  setRefreshCookie(res, result.newRaw, result.newExpiresAt);
  res.json({ status: "ok", data: toSafeUser(user) });
}

export async function logout(req: Request, res: Response): Promise<void> {
  const clearAll = (): void => {
    clearSessionCookie(res);
    clearRefreshCookie(res);
    clearCsrfCookie(res);
  };

  // Identify the session owner: live access claims first, refresh record as
  // fallback (expired access must still revoke its refresh family — otherwise
  // an orphaned active record would linger until expiry).
  const sessionToken: unknown = req.cookies?.[sessionCookieName()];
  let claims: SessionClaims | null = null;
  if (typeof sessionToken === "string" && sessionToken) {
    try {
      claims = verifySessionToken(sessionToken);
    } catch {
      claims = null;
    }
  }

  let userId: string | null = claims ? claims.sub : null;
  if (!userId) {
    const refreshRaw: unknown = req.cookies?.[refreshCookieName()];
    if (typeof refreshRaw === "string" && refreshRaw) {
      try {
        userId = await findRefreshTokenOwner(refreshRaw);
      } catch {
        userId = null;
      }
    }
  }

  if (!userId) {
    // No identifiable credential: nothing server-side to invalidate.
    clearAll();
    res.json({ status: "ok", message: "Logged out." });
    return;
  }

  // F1: kill every access JWT of this user on every device — including ones
  // issued before this request's access JWT expired (owner resolved via the
  // refresh record above). A DB failure must not pretend success while old
  // tokens stay valid — no cookie is cleared.
  try {
    await bumpSessionVersion(userId);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }

  // F4: kill every refresh family of this user. Same failure safety: a live
  // refresh token could otherwise mint a fresh access JWT after logout.
  try {
    await revokeUserRefreshFamilies(userId);
  } catch {
    res.status(500).json({ status: "error", message: "Internal server error." });
    return;
  }

  clearAll();
  res.json({ status: "ok", message: "Logged out." });
}

/**
 * GET /api/auth/csrf — public CSRF bootstrap (no session required).
 *
 * Sets the readable `meronote_csrf` cookie and returns its value. Clients
 * read the cookie per mutating request; this endpoint covers first-ever
 * visits, cleared cookies, and sessions created before this rollout.
 * Issues no session and authenticates nothing.
 */
export function getCsrfToken(_req: Request, res: Response): void {
  const csrfToken = issueCsrfToken(res);
  res.json({ status: "ok", data: { csrfToken } });
}
