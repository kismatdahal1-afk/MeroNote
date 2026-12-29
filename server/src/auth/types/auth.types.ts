export type UserRole = "USER" | "ADMIN";

export interface SafeUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  /** Google profile image URL when the account has one; omitted otherwise. */
  profileImageUrl?: string;
}

/** Authenticated identity attached by requireAuth. Minimal by design. */
export interface AuthIdentity {
  id: string;
  role: UserRole;
}

export interface SessionClaims {
  sub: string;
  role: UserRole;
  /** F1 session epoch, stamped at issuance from users.sessionVersion. */
  v: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthIdentity;
    }
  }
}
