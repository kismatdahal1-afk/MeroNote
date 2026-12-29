import { describe, expect, it } from "vitest";
import * as authApi from "../authApi";
import {
  REGISTRATION_EMAIL_MESSAGE,
  REGISTRATION_NAME_REQUIRED_MESSAGE,
  REGISTRATION_NAME_TOO_LONG_MESSAGE,
  normalizeRegistrationEmail,
  normalizeRegistrationFields,
  validateRegistrationFields,
} from "../registrationRules";
import {
  PASSWORD_MISMATCH_MESSAGE,
  PASSWORD_STRENGTH_MESSAGE,
  PASSWORD_TOO_LONG_MESSAGE,
  PASSWORD_TOO_SHORT_MESSAGE,
  PASSWORD_WHITESPACE_MESSAGE,
} from "../passwordRules";

const VALID = {
  name: "Manual",
  email: "User@Example.COM",
  password: "Kismat12@",
  confirmPassword: "Kismat12@",
};

describe("registration field rules", () => {
  it("normalizes email and trims all fields like the backend parser", () => {
    expect(normalizeRegistrationEmail("  MiXeD@Example.COM ")).toBe("mixed@example.com");
    expect(
      normalizeRegistrationFields({
        name: "  Manual  ",
        email: "  User@Example.COM ",
        password: "  Kismat12@  ",
        confirmPassword: "  Kismat12@  ",
      }),
    ).toEqual({
      name: "Manual",
      email: "user@example.com",
      password: "Kismat12@",
      confirmPassword: "Kismat12@",
    });
  });

  it("accepts a fully valid registration", () => {
    expect(validateRegistrationFields(VALID)).toBeNull();
    expect(validateRegistrationFields({ ...VALID, name: "  Manual  " })).toBeNull();
    expect(
      validateRegistrationFields({ ...VALID, password: "  Kismat12@  ", confirmPassword: "  Kismat12@  " }),
    ).toBeNull();
  });

  it("rejects missing and overlong names", () => {
    expect(validateRegistrationFields({ ...VALID, name: "" })).toBe(REGISTRATION_NAME_REQUIRED_MESSAGE);
    expect(validateRegistrationFields({ ...VALID, name: "   " })).toBe(REGISTRATION_NAME_REQUIRED_MESSAGE);
    expect(validateRegistrationFields({ ...VALID, name: "n".repeat(81) })).toBe(
      REGISTRATION_NAME_TOO_LONG_MESSAGE,
    );
    expect(validateRegistrationFields({ ...VALID, name: "n".repeat(80) })).toBeNull();
  });

  it("rejects malformed and overlong emails", () => {
    for (const email of ["", "not-an-email", "a@b", "a b@example.com", "@example.com", "user@example"]) {
      expect(validateRegistrationFields({ ...VALID, email })).toBe(REGISTRATION_EMAIL_MESSAGE);
    }
    expect(validateRegistrationFields({ ...VALID, email: `${"a".repeat(250)}@x.io` })).toBe(
      REGISTRATION_EMAIL_MESSAGE,
    );
  });

  it("delegates password rules with normalized values", () => {
    expect(validateRegistrationFields({ ...VALID, password: "short", confirmPassword: "short" })).toBe(
      PASSWORD_TOO_SHORT_MESSAGE,
    );
    expect(
      validateRegistrationFields({ ...VALID, password: `Aa1!${"x".repeat(125)}`, confirmPassword: `Aa1!${"x".repeat(125)}` }),
    ).toBe(PASSWORD_TOO_LONG_MESSAGE);
    expect(validateRegistrationFields({ ...VALID, password: "Kismat 12@", confirmPassword: "Kismat 12@" })).toBe(
      PASSWORD_WHITESPACE_MESSAGE,
    );
    expect(validateRegistrationFields({ ...VALID, password: "kismat12@", confirmPassword: "kismat12@" })).toBe(
      PASSWORD_STRENGTH_MESSAGE,
    );
    expect(validateRegistrationFields({ ...VALID, confirmPassword: "Kismat12!" })).toBe(
      PASSWORD_MISMATCH_MESSAGE,
    );
  });

  it("does not expose the removed legacy immediate-registration client call", () => {
    expect("registerRequest" in authApi).toBe(false);
  });
});
