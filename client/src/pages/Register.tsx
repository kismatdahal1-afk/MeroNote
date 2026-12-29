import { useEffect, useState, type FormEvent } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { useToast } from "../state/ToastProvider";
import { useUser } from "../state/UserProvider";
import { AuthError } from "../lib/authApi";
import { googleErrorMessage } from "../lib/googleAuth";
import { normalizeRegistrationFields, validateRegistrationFields } from "../lib/registrationRules";
import { saveOtpIssuedAt, savePendingEmail } from "../lib/otpFlow";
import { AuthField, AuthFormError, AuthSubmit, PasswordField } from "../components/auth/AuthFields";

export default function Register() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [error, setError] = useState("");
  const [accountExists, setAccountExists] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast } = useToast();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { status, user, initiateRegister } = useUser();

  // Consume a backend Google OAuth Signup `?error=` redirect exactly once,
  // show it in the existing form-error UI, then drop only that query param.
  useEffect(() => {
    const code = searchParams.get("error");
    const message = googleErrorMessage(code);
    if (!message) return;
    if (
      code === "google_signup_exists" ||
      code === "google_email_registered" ||
      code === "google_pending_conflict"
    ) {
      setAccountExists(true);
    }
    setError(message);
    const cleaned = new URLSearchParams(searchParams);
    cleaned.delete("error");
    setSearchParams(cleaned, { replace: true });
  }, []);

  if (status === "authed" && user) {
    return <Navigate to={user.role === "ADMIN" ? "/admin" : "/dashboard"} replace />;
  }

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const fields = normalizeRegistrationFields({ name, email, password, confirmPassword });
    const validationError = validateRegistrationFields(fields);
    if (validationError) {
      setAccountExists(false);
      setError(validationError);
      return;
    }
    setAccountExists(false);
    setError("");
    setBusy(true);
    try {
      // Initiation sends the OTP and creates no account/session. Only the
      // normalized email (non-sensitive routing context) leaves this page;
      // the password stays in component memory and is dropped on unmount.
      await initiateRegister(fields.name, fields.email, fields.password, fields.confirmPassword);
      savePendingEmail(fields.email);
      saveOtpIssuedAt();
      toast("Verification code sent. Check your email.");
      navigate("/register/verify", { state: { email: fields.email } });
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.status === 409) setAccountExists(true);
        setError(err.message);
      } else {
        setError("Registration failed. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="mb-6">
        <h1 className="text-2xl font-bold tracking-tight text-foreground">Create Your Account</h1>
        <p className="mt-1.5 text-sm font-medium text-muted-foreground">
          Join Mero Note and organize your study resources.
        </p>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <AuthField
          id="register-name"
          label="Full Name"
          type="text"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Your name"
        />

        <AuthField
          id="register-email"
          label="Email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@example.com"
        />

        <PasswordField
          id="register-password"
          label="Password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="8+ characters: upper, lower, number & symbol"
          showPassword={showPassword}
          onTogglePassword={() => setShowPassword((v) => !v)}
        />

        <PasswordField
          id="register-confirm"
          label="Confirm password"
          autoComplete="new-password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          placeholder="Repeat your password"
          showPassword={showConfirmPassword}
          onTogglePassword={() => setShowConfirmPassword((v) => !v)}
        />

        <AuthFormError message={error} />

        {accountExists && (
          <p className="text-center text-sm font-medium text-muted-foreground">
            Already have an account?{" "}
            <Link to="/login" className="font-semibold text-primary hover:underline">
              Login
            </Link>
          </p>
        )}

        <AuthSubmit busy={busy} busyLabel="Sending code..." disabled={busy || status === "loading"}>
          Create Account
        </AuthSubmit>
      </form>
    </>
  );
}
