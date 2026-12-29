import type { IUser } from "../../models";
import { AuthServiceError } from "../errors/auth.errors";
import { findUserByEmailForLogin } from "../repositories/user.repository";
import { verifyPassword } from "../security/password";

export async function authenticateWithPassword(email: string, password: string): Promise<IUser> {
  const user = await findUserByEmailForLogin(email);
  if (!user || user.authProvider === "google" || !user.passwordHash) {
    throw new AuthServiceError(401, "Invalid email or password.");
  }
  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    throw new AuthServiceError(401, "Invalid email or password.");
  }
  return user;
}
