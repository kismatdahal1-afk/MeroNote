import type { NextFunction, Request, Response } from "express";
import { hasValidCsrfProof } from "../security/csrf";
import { refreshCookieName, sessionCookieName } from "../security/tokens";

/**
 * Enforce CSRF proof on state-changing requests that carry credentials.
 * Mount AFTER requireAuth on authenticated routers (so dead sessions still
 * 401 first), or standalone on logout/refresh (anonymous callers pass: no
 * victim credential exists to forge).
 *
 * F4: both the session cookie and the refresh cookie count as victim
 * credentials — the skip applies only when neither is present.
 */
export function requireCsrf(req: Request, res: Response, next: NextFunction): void {
  const method = (req.method || "").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
    next();
    return;
  }
  const session: unknown = req.cookies?.[sessionCookieName()];
  const refresh: unknown = req.cookies?.[refreshCookieName()];
  const hasSession = typeof session === "string" && session.length > 0;
  const hasRefresh = typeof refresh === "string" && refresh.length > 0;
  if (!hasSession && !hasRefresh) {
    next();
    return;
  }
  if (!hasValidCsrfProof(req)) {
    res.status(403).json({ status: "error", message: "Invalid CSRF token." });
    return;
  }
  next();
}
