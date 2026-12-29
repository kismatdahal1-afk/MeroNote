import { readString } from "../utils/auth.helpers";
import {
  EMAIL_PATTERN,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PASSWORD_STRENGTH_PATTERN,
  WHITESPACE_PATTERN,
} from "./login.validator";

export interface RegistrationInput {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
}

export function parseRegistrationInput(body: unknown): RegistrationInput {
  return {
    name: readString(body, "name"),
    email: readString(body, "email").toLowerCase(),
    password: readString(body, "password"),
    confirmPassword: readString(body, "confirmPassword"),
  };
}

/**
 * Manual-registration field validation shared by legacy `register` and the
 * OTP initiation flow, so neither can drift weaker than the other. Returns
 * the 400 message or null when valid.
 */
export function validateRegistrationFields(input: RegistrationInput): string | null {
  if (!input.name) {
    return "Name cannot be empty.";
  }
  if (input.name.length > 80) {
    return "Name must be at most 80 characters.";
  }
  if (!EMAIL_PATTERN.test(input.email) || input.email.length > 254) {
    return "Enter a valid email address.";
  }
  if (input.password.length < MIN_PASSWORD_LENGTH || input.password.length > MAX_PASSWORD_LENGTH) {
    return "Password must be at least 8 characters.";
  }
  if (WHITESPACE_PATTERN.test(input.password)) {
    return "Password must not contain spaces.";
  }
  if (!PASSWORD_STRENGTH_PATTERN.test(input.password)) {
    return "Password must include an uppercase letter, a lowercase letter, a number, and a special character.";
  }
  if (input.password !== input.confirmPassword) {
    return "Passwords do not match.";
  }
  return null;
}
