import type { SafeUser, UserRole } from "../types/auth.types";

export function readString(body: unknown, field: string): string {
  if (typeof body !== "object" || body === null) return "";
  const value = (body as Record<string, unknown>)[field];
  return typeof value === "string" ? value.trim() : "";
}

export function toSafeUser(user: {
  _id: unknown;
  name: string;
  email: string;
  role: UserRole;
  profileImageUrl?: string;
}): SafeUser {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    ...(user.profileImageUrl ? { profileImageUrl: user.profileImageUrl } : {}),
  };
}
