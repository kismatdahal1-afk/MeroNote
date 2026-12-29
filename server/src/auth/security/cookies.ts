import type { Response } from "express";
import { env } from "../../config/env";
import type { UserRole } from "../types/auth.types";
import { accessTokenMinutes, refreshCookieName, sessionCookieName, signSessionToken } from "./tokens";

function sameSite(): "none" | "lax" {
  return env.nodeEnv === "production" ? "none" : "lax";
}

export function setSessionCookie(
  res: Response,
  userId: string,
  role: UserRole,
  version: number,
): void {
  const token = signSessionToken({ sub: userId, role, v: version }, accessTokenMinutes());
  res.cookie(sessionCookieName(), token, {
    httpOnly: true,
    sameSite: sameSite(),
    secure: env.nodeEnv === "production",
    path: "/",
    maxAge: accessTokenMinutes() * 60 * 1000,
  });
}

export function setRefreshCookie(res: Response, rawToken: string, expiresAt: Date): void {
  res.cookie(refreshCookieName(), rawToken, {
    httpOnly: true,
    sameSite: sameSite(),
    secure: env.nodeEnv === "production",
    path: "/",
    maxAge: Math.max(0, expiresAt.getTime() - Date.now()),
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(sessionCookieName(), {
    httpOnly: true,
    sameSite: sameSite(),
    secure: env.nodeEnv === "production",
    path: "/",
  });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(refreshCookieName(), {
    httpOnly: true,
    sameSite: sameSite(),
    secure: env.nodeEnv === "production",
    path: "/",
  });
}
