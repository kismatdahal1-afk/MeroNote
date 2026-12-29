import { validateRegistrationPassword } from "./passwordRules";

/**
 * UI-side mirror of the backend registration parser/validator.
 * The server remains authoritative; normalizing here keeps the pending email
 * used for navigation/display identical to what the API stores and verifies.
 */

export interface RegistrationFields {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_NAME_LENGTH = 80;

export const REGISTRATION_NAME_REQUIRED_MESSAGE = "Name cannot be empty.";
export const REGISTRATION_NAME_TOO_LONG_MESSAGE = "Name must be at most 80 characters.";
export const REGISTRATION_EMAIL_MESSAGE = "Enter a valid email address.";

export function normalizeRegistrationEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Trim every field exactly like backend `readString`, lowercasing email. */
export function normalizeRegistrationFields(input: RegistrationFields): RegistrationFields {
  return {
    name: input.name.trim(),
    email: normalizeRegistrationEmail(input.email),
    password: input.password.trim(),
    confirmPassword: input.confirmPassword.trim(),
  };
}

export function validateRegistrationFields(input: RegistrationFields): string | null {
  const fields = normalizeRegistrationFields(input);
  if (!fields.name) return REGISTRATION_NAME_REQUIRED_MESSAGE;
  if (fields.name.length > MAX_NAME_LENGTH) return REGISTRATION_NAME_TOO_LONG_MESSAGE;
  if (fields.email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(fields.email)) {
    return REGISTRATION_EMAIL_MESSAGE;
  }
  return validateRegistrationPassword(fields.password, fields.confirmPassword);
}
