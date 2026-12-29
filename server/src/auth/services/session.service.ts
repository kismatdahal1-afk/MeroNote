import type { Response } from "express";
import { issueCsrfToken } from "../security/csrf";
import { setRefreshCookie, setSessionCookie } from "../security/cookies";
import {
  generateRefreshToken,
  hashRefreshToken,
  newRefreshFamilyId,
} from "../security/tokens";
import {
  claimActiveRefreshToken,
  createRefreshTokenRecord,
  findRefreshTokenByHash,
  findRefreshTokenOwnerId,
  markRefreshTokenReplaced,
  revokeRefreshFamilyRecords,
  revokeUserRefreshRecords,
} from "../repositories/session.repository";
import { findUserById } from "../repositories/user.repository";
import type { UserRole } from "../types/auth.types";

/**
 * Opaque refresh-token lifecycle (F4).
 *
 * Raw tokens are 256-bit random hex carried only in the HttpOnly
 * `meronote_refresh` cookie. MongoDB stores SHA-256 hashes exclusively.
 * Rotation is one-time and atomic: exactly one concurrent request can claim
 * a record (usedAt/revokedAt/expiry are part of the update filter). Any
 * later presentation of the same hash is reuse → the whole family is
 * revoked and every response stays a generic 401.
 *
 * F1 integration: each record pins the users.sessionVersion epoch at
 * issuance. A bumped epoch (logout) fails rotation even for otherwise
 * active records, so refresh can never resurrect an invalidated session.
 */

export interface IssuedRefreshToken {
  raw: string;
  expiresAt: Date;
}

export async function issueRefreshToken(input: {
  userId: string;
  familyId: string;
  sessionVersion: number;
  lifetimeDays: number;
}): Promise<IssuedRefreshToken> {
  const raw = generateRefreshToken();
  const expiresAt = new Date(Date.now() + input.lifetimeDays * 24 * 60 * 60 * 1000);
  await createRefreshTokenRecord({
    userId: input.userId,
    familyId: input.familyId,
    tokenHash: hashRefreshToken(raw),
    sessionVersion: input.sessionVersion,
    lifetimeDays: input.lifetimeDays,
    expiresAt,
  });
  return { raw, expiresAt };
}

/** Mint + attach a fresh refresh family for a new authenticated transition. */
async function attachRefreshFamily(
  res: Response,
  userId: string,
  sessionVersion: number,
  lifetimeDays: number,
): Promise<void> {
  const { raw, expiresAt } = await issueRefreshToken({
    userId,
    familyId: newRefreshFamilyId(),
    sessionVersion,
    lifetimeDays,
  });
  setRefreshCookie(res, raw, expiresAt);
}

/**
 * Issue the full MeroNote session after identity is proven (shared by
 * password login/registration and Google OAuth callback).
 *
 * Performs the existing session creation work in the existing order:
 * short-lived access JWT cookie + fresh CSRF token + fresh refresh family.
 * Throws on refresh-storage failure; callers map that to 500 without
 * claiming success (the access session stays usable on retry).
 */
export async function issueSession(
  res: Response,
  userId: string,
  role: UserRole,
  sessionVersion: number,
  lifetimeDays: number,
): Promise<void> {
  // F1: stamp the current session epoch into the access JWT.
  setSessionCookie(res, userId, role, sessionVersion);
  // Fresh CSRF token per session (rotates any pre-login value).
  issueCsrfToken(res);
  await attachRefreshFamily(res, userId, sessionVersion, lifetimeDays);
}

export type ConsumeRefreshResult =
  | {
      status: "rotated";
      userId: string;
      familyId: string;
      sessionVersion: number;
      newRaw: string;
      newExpiresAt: Date;
    }
  | { status: "rejected" };

/**
 * Atomically consume a presented refresh token.
 *
 * Winner: active + unexpired record claimed via a single conditional update,
 * user exists, issuance epoch still current → child minted in the same
 * family with a sliding lifetime. Loser (unknown hash, spent, expired, or
 * revoked record): if the hash exists anywhere the family is suspect and is
 * revoked; the response is always a generic rejection either way.
 */
export async function consumeRefreshToken(rawToken: string): Promise<ConsumeRefreshResult> {
  const now = new Date();
  const presentedHash = hashRefreshToken(rawToken);

  const claimed = await claimActiveRefreshToken(presentedHash, now);
  if (!claimed) {
    const existing = await findRefreshTokenByHash(presentedHash);
    if (existing) {
      await revokeRefreshFamily(existing.familyId);
    }
    return { status: "rejected" };
  }

  const user = await findUserById(claimed.userId);
  if (!user || (user.sessionVersion ?? 0) !== claimed.sessionVersion) {
    await revokeRefreshFamily(claimed.familyId);
    return { status: "rejected" };
  }

  const childRaw = generateRefreshToken();
  const childHash = hashRefreshToken(childRaw);
  const childExpiresAt = new Date(now.getTime() + claimed.lifetimeDays * 24 * 60 * 60 * 1000);
  await createRefreshTokenRecord({
    userId: String(claimed.userId),
    familyId: claimed.familyId,
    tokenHash: childHash,
    sessionVersion: claimed.sessionVersion,
    lifetimeDays: claimed.lifetimeDays,
    expiresAt: childExpiresAt,
  });
  await markRefreshTokenReplaced(claimed._id, childHash);

  return {
    status: "rotated",
    userId: String(claimed.userId),
    familyId: claimed.familyId,
    sessionVersion: claimed.sessionVersion,
    newRaw: childRaw,
    newExpiresAt: childExpiresAt,
  };
}

/** Revoke every record of one family (reuse response, user deletion). */
export async function revokeRefreshFamily(familyId: string): Promise<void> {
  await revokeRefreshFamilyRecords(familyId);
}

/** Revoke every refresh family of a user (logout kills all sessions). */
export async function revokeUserRefreshFamilies(userId: string): Promise<void> {
  await revokeUserRefreshRecords(userId);
}

/** Locate the owning user of a presented raw token (logout identity fallback). */
export async function findRefreshTokenOwner(rawToken: string): Promise<string | null> {
  return findRefreshTokenOwnerId(hashRefreshToken(rawToken));
}
