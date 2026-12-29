import { Router } from "express";
import { getCsrfToken, login, logout, refresh } from "../auth/controllers/auth.controller";
import { me, updateProfile } from "../auth/controllers/session.controller";
import { googleCallback, googleLoginStart, googleSignupStart } from "../auth/google/google.controller";
import { requireAdmin, requireAuth } from "../auth/middleware/authenticate";
import { requireCsrf } from "../auth/middleware/csrf";
import {
  googleLimiter,
  loginLimiter,
  refreshLimiter,
  registerInitiateLimiter,
  registerResendLimiter,
  registerVerifyLimiter,
} from "../auth/middleware/rateLimit";
import {
  initiateRegistration,
  resendRegistrationOtp,
  verifyRegistration,
} from "../auth/registration/registration.controller";
import { asyncHandler } from "../lib/api";

const router = Router();

// F3 public CSRF bootstrap: no session required, issues nothing but the
// readable CSRF cookie. Login and OTP registration stay exempt (no victim
// session exists pre-authentication); logout is CSRF-guarded (bumps sessionVersion).
router.get("/csrf", getCsrfToken);
router.post("/login", loginLimiter, asyncHandler(login));
// Manual registration is OTP-gated (public, pre-session: no victim session
// exists yet, so no requireCsrf; per-email cooldown + send budget are
// enforced atomically in MongoDB inside the service).
router.post("/register/initiate", registerInitiateLimiter, asyncHandler(initiateRegistration));
router.post("/register/resend", registerResendLimiter, asyncHandler(resendRegistrationOtp));
router.post("/register/verify", registerVerifyLimiter, asyncHandler(verifyRegistration));
// Phase 3: backend Google OAuth (public authorization-code flow) with fixed
// intent entry routes. Login only authenticates existing Google accounts;
// signup only stages OTP-gated new Google accounts. The callback is a
// cross-site GET carrying its single-use state proof, so it stays exempt from
// requireAuth/requireCsrf like password login/register.
router.get("/google/login", googleLimiter, asyncHandler(googleLoginStart));
router.get("/google/signup", googleLimiter, asyncHandler(googleSignupStart));
router.get("/google/callback", googleLimiter, asyncHandler(googleCallback));
router.post("/logout", requireCsrf, asyncHandler(logout));
// F4 refresh rotation: opaque HttpOnly cookie in, fresh access + child refresh
// out. CSRF-guarded like every cookie-authenticated mutation (its own rate
// budget; never triggers a session refresh cycle itself).
router.post("/refresh", refreshLimiter, requireCsrf, asyncHandler(refresh));
router.get("/me", requireAuth, asyncHandler(me));
// Edit Profile: name only (email immutable, ignored even if sent).
router.patch("/me", requireAuth, requireCsrf, asyncHandler(updateProfile));

// Minimal authorization probe (admin CRUD itself is a later phase).
router.get("/admin/ping", requireAuth, requireAdmin, (_req, res) => {
  res.json({ status: "ok", message: "Admin access confirmed." });
});

export default router;
