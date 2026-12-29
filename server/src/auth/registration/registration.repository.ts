import { PendingRegistration, type IPendingRegistration } from "../../models";
import type { PendingOtpSnapshot } from "./registration.types";

export interface CreatePendingRecordInput {
  name: string;
  email: string;
  passwordHash: string;
  otpHash: string;
  otpSalt: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  resendAvailableAt: Date;
  sendCount: number;
  firstSentAt: Date;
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
  extraSet?: { name: string; passwordHash: string };
}

/**
 * Atomically rotate the OTP and claim one send slot. The filter pins the
 * exact pre-read send budget and OTP hash so concurrent resends/initiates
 * cannot both claim the same slot and an old OTP cannot overwrite a newer one.
 */
export async function rotatePendingRecord(input: RotatePendingRecordInput): Promise<boolean> {
  const rotation = {
    otpHash: input.newOtpHash,
    otpSalt: input.newOtpSalt,
    expiresAt: input.expiresAt,
    resendAvailableAt: input.resendAvailableAt,
    attempts: 0,
    ...(input.extraSet ?? {}),
  };
  const result = await PendingRegistration.updateOne(
    {
      _id: input.id,
      otpHash: input.expectedOtpHash,
      expiresAt: { $gt: input.now },
      resendAvailableAt: { $lte: input.now },
      sendCount: input.expectedSendCount,
      firstSentAt: input.expectedFirstSentAt,
    },
    input.resetSendWindow
      ? { $set: { ...rotation, sendCount: 1, firstSentAt: input.now } }
      : { $inc: { sendCount: 1 }, $set: rotation },
  ).exec();
  return result.modifiedCount === 1;
}

export async function rollbackPendingRotation(
  id: string,
  newOtpHash: string,
  snapshot: PendingOtpSnapshot,
): Promise<void> {
  await PendingRegistration.updateOne(
    { _id: id, otpHash: newOtpHash },
    {
      $set: {
        name: snapshot.name,
        passwordHash: snapshot.passwordHash,
        otpHash: snapshot.otpHash,
        otpSalt: snapshot.otpSalt,
        attempts: snapshot.attempts,
        maxAttempts: snapshot.maxAttempts,
        expiresAt: snapshot.expiresAt,
        resendAvailableAt: snapshot.resendAvailableAt,
        sendCount: snapshot.sendCount,
        firstSentAt: snapshot.firstSentAt,
      },
    },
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
  try {
    await PendingRegistration.create(snapshot);
    return true;
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return false;
    throw err;
  }
}
