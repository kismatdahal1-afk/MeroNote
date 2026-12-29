import { Types } from "mongoose";
import { RefreshToken, type IRefreshToken } from "../../models";

export interface CreateRefreshTokenRecordInput {
  userId: string;
  familyId: string;
  tokenHash: string;
  sessionVersion: number;
  lifetimeDays: number;
  expiresAt: Date;
}

export async function createRefreshTokenRecord(input: CreateRefreshTokenRecordInput): Promise<void> {
  await RefreshToken.create({
    userId: new Types.ObjectId(input.userId),
    familyId: input.familyId,
    tokenHash: input.tokenHash,
    sessionVersion: input.sessionVersion,
    lifetimeDays: input.lifetimeDays,
    expiresAt: input.expiresAt,
  });
}

/** Atomically claim an active, unexpired record; null for spent/revoked/expired/unknown. */
export function claimActiveRefreshToken(tokenHash: string, now: Date): Promise<IRefreshToken | null> {
  return RefreshToken.findOneAndUpdate(
    { tokenHash, usedAt: null, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
    { returnDocument: "after" },
  ).exec();
}

export async function findRefreshTokenByHash(tokenHash: string): Promise<{ familyId: string } | null> {
  const record = await RefreshToken.findOne({ tokenHash }).select("familyId").lean().exec();
  return record ? { familyId: record.familyId } : null;
}

export async function markRefreshTokenReplaced(id: Types.ObjectId, replacedBy: string): Promise<void> {
  await RefreshToken.updateOne({ _id: id }, { $set: { replacedBy } }).exec();
}

export async function revokeRefreshFamilyRecords(familyId: string): Promise<void> {
  await RefreshToken.updateMany({ familyId, revokedAt: null }, { $set: { revokedAt: new Date() } }).exec();
}

export async function revokeUserRefreshRecords(userId: string): Promise<void> {
  await RefreshToken.updateMany(
    { userId: new Types.ObjectId(userId), revokedAt: null },
    { $set: { revokedAt: new Date() } },
  ).exec();
}

export async function findRefreshTokenOwnerId(tokenHash: string): Promise<string | null> {
  const record = await RefreshToken.findOne({ tokenHash }).select("userId").lean().exec();
  return record ? String(record.userId) : null;
}
