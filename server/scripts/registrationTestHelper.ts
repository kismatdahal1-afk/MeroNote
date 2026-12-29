import { PendingRegistration } from "../src/models";
import { hashPassword } from "../src/auth/security/password";
import { createPendingRegistration } from "../src/auth/registration/otp.service";

/**
 * Script-only registration fixtures for the OTP-gated account flow.
 *
 * Verification scripts may not send real emails, so they seed a valid pending
 * registration (bcrypt hash + HMAC OTP) and complete the REAL public verify
 * endpoint. This still exercises OTP consumption, User creation, and normal
 * session issuance over HTTP.
 */

export interface ScriptRegistrationInput {
  name: string;
  email: string;
  password: string;
  confirmPassword?: string;
}

export interface ScriptFetchResult {
  status: number;
  json: any;
  setCookie: string | null;
}

export async function registerViaOtp(
  baseUrl: string,
  input: ScriptRegistrationInput,
): Promise<ScriptFetchResult> {
  const email = input.email.trim().toLowerCase();
  await PendingRegistration.deleteOne({ email }).exec();
  const passwordHash = await hashPassword(input.password);
  const { otp } = await createPendingRegistration({
    name: input.name.trim(),
    email,
    passwordHash,
  });

  const res = await fetch(`${baseUrl}/api/auth/register/verify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, otp }),
  });
  return {
    status: res.status,
    json: await res.json().catch(() => null),
    setCookie: res.headers.get("set-cookie"),
  };
}
