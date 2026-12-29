import { PendingRegistration, type AuthProvider, type IPendingRegistration } from "../../models";
import type { PendingOtpSnapshot } from "./registration.types";

export interface CreatePendingRecordInput {
  name: string;
  email: string;
  authProvider: AuthProvider;
  passwordHash?: string;
  googleId?: string;
  profileImageUrl?: string;
  otpHash: string;
  otpSalt: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  resendAvailableAt: Date;
  sendCount: number;
  firstSentAt: Date;
}

export interface PendingRotationExtra {
  name: string;
  passwordHash?: string;
  profileImageUrl?: string | null;
}

export function findPendingByEmailWithSecrets(email: string): Promise<IPendingRegistration | null> {
  return PendingRegistration.findOne({ email })
    .select("+passwordHash +otpHash +otpSalt")
    .exec();
}

export function findPendingForRecheck(id: string): Promise<IPendingRegistration | null> {
  return PendingRegistration.findById(id).select("attempts maxAttempts expiresAt").exec();
}

export function findPendingExpiryByEmail(email: string): Promise<IPendingRegistration | null> {
  return PendingRegistration.findOne({ email }).select("expiresAt").exec();
}

export function createPendingRecord(input: CreatePendingRecordInput): Promise<IPendingRegistration> {
  return PendingRegistration.create(input);
}

export async function deletePendingByOtpHash(id: string, otpHash: string): Promise<void> {
  await PendingRegistration.deleteOne({ _id: id, otpHash }).exec();
}

export async function deleteExpiredPendingById(id: string, now: Date): Promise<boolean> {
  const result = await PendingRegistration.deleteOne({
    _id: id,
    expiresAt: { $lte: now },
  }).exec();
  return result.deletedCount === 1;
}

export interface RotatePendingRecordInput {
  id: string;
  now: Date;
  newOtpHash: string;
  newOtpSalt: string;
  expiresAt: Date;
  resendAvailableAt: Date;
  expectedOtpHash: string;
  expectedResendAvailableAt: Date;
  expectedSendCount: number;
  expectedFirstSentAt: Date;
  resetSendWindow: boolean;
  extraSet?: PendingRotationExtra;
}

/**
 * Atomically rotate the OTP and claim one send slot. The filter pins the
 * exact pre-read send budget and OTP hash so concurrent resends/initiates
 * cannot both claim the same slot and an old OTP cannot overwrite a newer one.
 * Provider identity fields (authProvider/googleId) are never rewritten here.
 */
export async function rotatePendingRecord(input: RotatePendingRecordInput): Promise<boolean> {
  const set: Record<string, unknown> = {
    otpHash: input.newOtpHash,
    otpSalt: input.newOtpSalt,
    expiresAt: input.expiresAt,
    resendAvailableAt: input.resendAvailableAt,
    attempts: 0,
  };
  const unset: Record<string, 1> = {};
  if (input.extraSet) {
    set.name = input.extraSet.name;
    if (input.extraSet.passwordHash !== undefined) set.passwordHash = input.extraSet.passwordHash;
    if (input.extraSet.profileImageUrl === null) unset.profileImageUrl = 1;
    else if (input.extraSet.profileImageUrl !== undefined) set.profileImageUrl = input.extraSet.profileImageUrl;
  }
  if (input.resetSendWindow) {
    set.sendCount = 1;
    set.firstSentAt = input.now;
  }
  const update: Record<string, unknown> = { $set: set };
  if (!input.resetSendWindow) update.$inc = { sendCount: 1 };
  if (Object.keys(unset).length > 0) update.$unset = unset;

  const result = await PendingRegistration.updateOne(
    {
      _id: input.id,
      otpHash: input.expectedOtpHash,
      expiresAt: { $gt: input.now },
      resendAvailableAt: { $lte: input.now },
      sendCount: input.expectedSendCount,
      firstSentAt: input.expectedFirstSentAt,
    },
    update,
  ).exec();
  return result.modifiedCount === 1;
}

export async function rollbackPendingRotation(
  id: string,
  newOtpHash: string,
  snapshot: PendingOtpSnapshot,
): Promise<void> {
  const set: Record<string, unknown> = {
    name: snapshot.name,
    authProvider: snapshot.authProvider,
    otpHash: snapshot.otpHash,
    otpSalt: snapshot.otpSalt,
    attempts: snapshot.attempts,
    maxAttempts: snapshot.maxAttempts,
    expiresAt: snapshot.expiresAt,
    resendAvailableAt: snapshot.resendAvailableAt,
    sendCount: snapshot.sendCount,
    firstSentAt: snapshot.firstSentAt,
  };
  const unset: Record<string, 1> = {};
  if (snapshot.passwordHash !== undefined) set.passwordHash = snapshot.passwordHash;
  else unset.passwordHash = 1;
  if (snapshot.googleId !== undefined) set.googleId = snapshot.googleId;
  else unset.googleId = 1;
  if (snapshot.profileImageUrl !== undefined) set.profileImageUrl = snapshot.profileImageUrl;
  else unset.profileImageUrl = 1;

  await PendingRegistration.updateOne(
    { _id: id, otpHash: newOtpHash },
    { $set: set, $unset: unset },
  ).exec();
}

export function incrementPendingAttempts(
  id: string,
  expectedOtpHash: string,
  maxAttempts: number,
  now: Date,
): Promise<IPendingRegistration | null> {
  return PendingRegistration.findOneAndUpdate(
    {
      _id: id,
      otpHash: expectedOtpHash,
      attempts: { $lt: maxAttempts },
      expiresAt: { $gt: now },
    },
    { $inc: { attempts: 1 } },
    { returnDocument: "after" },
  )
    .select("attempts maxAttempts")
    .exec();
}

export async function deletePendingOnOtpMatch(input: {
  id: string;
  expectedOtpHash: string;
  maxAttempts: number;
  now: Date;
}): Promise<boolean> {
  const result = await PendingRegistration.deleteOne({
    _id: input.id,
    otpHash: input.expectedOtpHash,
    attempts: { $lt: input.maxAttempts },
    expiresAt: { $gt: input.now },
  }).exec();
  return result.deletedCount === 1;
}

export async function restorePendingSnapshot(snapshot: PendingOtpSnapshot): Promise<boolean> {
  const doc: Record<string, unknown> = {
    name: snapshot.name,
    email: snapshot.email,
    authProvider: snapshot.authProvider,
    otpHash: snapshot.otpHash,
    otpSalt: snapshot.otpSalt,
    attempts: snapshot.attempts,
    maxAttempts: snapshot.maxAttempts,
    expiresAt: snapshot.expiresAt,
    resendAvailableAt: snapshot.resendAvailableAt,
    sendCount: snapshot.sendCount,
    firstSentAt: snapshot.firstSentAt,
  };
  if (snapshot.passwordHash !== undefined) doc.passwordHash = snapshot.passwordHash;
  if (snapshot.googleId !== undefined) doc.googleId = snapshot.googleId;
  if (snapshot.profileImageUrl !== undefined) doc.profileImageUrl = snapshot.profileImageUrl;
  try {
    await PendingRegistration.create(doc);
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}
