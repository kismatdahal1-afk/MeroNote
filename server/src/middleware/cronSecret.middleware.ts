import crypto from "crypto";
import type { NextFunction, Request, Response } from "express";

/**
 * Shared-secret gate for external keep-alive pings (cron-job.org).
 * Header: `x-uptime-secret-key` (Express lowercases incoming header names).
 * Secret: `CRON_SECRET_KEY` from the environment; never logged.
 * Missing header → 401; wrong/misconfigured secret → 403 (fail closed).
 */

const CRON_SECRET_HEADER = "x-uptime-secret-key";

function secretsMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function requireCronSecret(req: Request, res: Response, next: NextFunction): void {
  const startedNs = process.hrtime.bigint();
  const expected = process.env.CRON_SECRET_KEY ?? "";
  if (expected.trim() === "") {
    res.status(403).json({ status: "error", message: "Forbidden." });
    return;
  }
  const provided: unknown = req.headers[CRON_SECRET_HEADER];
  if (typeof provided !== "string" || !provided) {
    res.status(401).json({ status: "error", message: "Unauthorized." });
    return;
  }
  if (!secretsMatch(provided, expected)) {
    res.status(403).json({ status: "error", message: "Forbidden." });
    return;
  }
  res.locals.keepaliveStartedNs = startedNs;
  next();
}
