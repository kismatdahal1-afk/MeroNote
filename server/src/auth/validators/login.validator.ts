import { readString } from "../utils/auth.helpers";

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;
/**
 * Composition: at least one lowercase, one uppercase, one digit, and one
 * special (non-alphanumeric, non-whitespace) character. Whitespace is
 * rejected separately so its message stays specific.
 */
export const PASSWORD_STRENGTH_PATTERN = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9\s]).+$/;
export const WHITESPACE_PATTERN = /\s/;

export interface LoginInput {
  email: string;
  password: string;
  remember: boolean;
}

export function parseLoginInput(body: unknown): LoginInput {
  const remember =
    typeof body === "object" && body !== null && (body as Record<string, unknown>).remember === true;
  return {
    email: readString(body, "email").toLowerCase(),
    password: readString(body, "password"),
    remember,
  };
}

export function isValidLoginInput(input: LoginInput): boolean {
  return (
    EMAIL_PATTERN.test(input.email) &&
    input.email.length <= 254 &&
    input.password.length > 0 &&
    input.password.length <= MAX_PASSWORD_LENGTH
  );
}

export function isValidEmail(email: string): boolean {
  return EMAIL_PATTERN.test(email) && email.length <= 254;
}
