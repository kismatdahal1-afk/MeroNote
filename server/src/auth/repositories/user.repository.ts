import { Types } from "mongoose";
import { User, type IUser } from "../../models";

export interface CreateUserInput {
  name: string;
  email: string;
  passwordHash?: string;
  authProvider?: "password" | "google";
  googleId?: string;
  profileImageUrl?: string;
  role?: "USER" | "ADMIN";
}

export function findUserByEmail(email: string): Promise<IUser | null> {
  return User.findOne({ email }).exec();
}

/** Login-only lookup: explicitly includes the otherwise hidden passwordHash. */
export function findUserByEmailForLogin(email: string): Promise<IUser | null> {
  return User.findOne({ email }).select("+passwordHash").exec();
}

export function findUserById(id: string | Types.ObjectId): Promise<IUser | null> {
  return User.findById(id).exec();
}

export function findUserByGoogleId(googleId: string): Promise<IUser | null> {
  return User.findOne({ googleId }).exec();
}

export async function createUser(input: CreateUserInput): Promise<IUser> {
  return User.create(input);
}

export function updateUserName(id: string, name: string): Promise<IUser | null> {
  return User.findByIdAndUpdate(
    id,
    { $set: { name } },
    { returnDocument: "after", runValidators: true },
  ).exec();
}

export function bumpSessionVersion(id: string): Promise<unknown> {
  return User.updateOne({ _id: id }, { $inc: { sessionVersion: 1 } }).exec();
}
