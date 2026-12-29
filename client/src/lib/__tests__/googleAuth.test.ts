import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_ERROR_CODES,
  GOOGLE_INTENTS,
  googleButtonLabel,
  googleErrorMessage,
  googleOAuthUrl,
} from "../googleAuth";

describe("googleOAuthUrl", () => {
  it("points at the fixed backend Google Login and Signup entry routes", () => {
    expect(GOOGLE_INTENTS).toEqual(["login", "signup"]);
    expect(googleOAuthUrl("login")).toBe("http://localhost:5000/api/auth/google/login");
    expect(googleOAuthUrl("signup")).toBe("http://localhost:5000/api/auth/google/signup");
  });

  it("uses the configured VITE_API_URL without hardcoding hosts", async () => {
    vi.stubEnv("VITE_API_URL", "https://meronote-api.onrender.com");
    vi.resetModules();
    const mod = await import("../googleAuth");
    expect(mod.googleOAuthUrl("login")).toBe("https://meronote-api.onrender.com/api/auth/google/login");
    expect(mod.googleOAuthUrl("signup")).toBe("https://meronote-api.onrender.com/api/auth/google/signup");
  });

  it("keeps intent in the route path and never puts secrets in the URL", () => {
    for (const intent of GOOGLE_INTENTS) {
      const url = googleOAuthUrl(intent);
      expect(url).not.toContain("?");
      expect(url).not.toContain("client_secret");
      expect(url).not.toContain("token");
      expect(url).not.toContain("otp");
      expect(url.endsWith(`/api/auth/google/${intent}`)).toBe(true);
    }
    expect(googleOAuthUrl("login")).not.toBe(googleOAuthUrl("signup"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
});

describe("googleButtonLabel", () => {
  it("uses distinct Login and Signup labels", () => {
    expect(googleButtonLabel("login")).toBe("Continue with Google");
    expect(googleButtonLabel("signup")).toBe("Sign up with Google");
    expect(googleButtonLabel("login")).not.toBe(googleButtonLabel("signup"));
  });

  it("shows the shared navigating state while redirecting", () => {
    expect(googleButtonLabel("login", true)).toBe("Redirecting to Google...");
    expect(googleButtonLabel("signup", true)).toBe("Redirecting to Google...");
  });
});

describe("googleErrorMessage", () => {
  it("mirrors the backend allowlist with unique codes and a message for each", () => {
    expect(GOOGLE_ERROR_CODES).toEqual([
      "google_denied",
      "google_failed",
      "google_invalid_state",
      "google_unverified_email",
      "google_email_registered",
      "google_conflict",
      "google_not_registered",
      "google_signup_exists",
      "google_pending_conflict",
      "google_signup_rate_limited",
      "google_signup_email_failed",
    ]);
    expect(new Set(GOOGLE_ERROR_CODES).size).toBe(GOOGLE_ERROR_CODES.length);
    for (const code of GOOGLE_ERROR_CODES) {
      const message = googleErrorMessage(code);
      expect(typeof message).toBe("string");
      expect(message?.length).toBeGreaterThan(0);
    }
  });

  it("explains existing accounts and guides Login vs Signup appropriately", () => {
    expect(googleErrorMessage("google_email_registered")).toBe(
      "This email is already registered. Please log in with your password.",
    );
    expect(googleErrorMessage("google_not_registered")).toContain("sign up with Google");
    expect(googleErrorMessage("google_signup_exists")).toContain("log in with Google");
    expect(googleErrorMessage("google_pending_conflict")).toContain("verification is already pending");
  });

  it("explains cancellation, invalid state, unverified email, and rate/email failures", () => {
    expect(googleErrorMessage("google_denied")).toContain("cancelled");
    expect(googleErrorMessage("google_invalid_state")).toContain("expired");
    expect(googleErrorMessage("google_unverified_email")).toContain("not verified");
    expect(googleErrorMessage("google_signup_rate_limited")).toContain("Too many verification codes");
    expect(googleErrorMessage("google_signup_email_failed")).toContain("could not send");
  });

  it("never exposes a Google subject or raw internal details on conflicts", () => {
    for (const code of ["google_conflict", "google_failed", "google_invalid_state"] as const) {
      const message = googleErrorMessage(code) ?? "";
      expect(message).not.toMatch(/\bsub\b/i);
      expect(message).not.toMatch(/google-sub|token|hash|exception/i);
      expect(message.length).toBeGreaterThan(0);
    }
  });

  it("ignores unknown, null, and empty codes", () => {
    expect(googleErrorMessage("google_invented")).toBeNull();
    expect(googleErrorMessage(null)).toBeNull();
    expect(googleErrorMessage("")).toBeNull();
  });
});
