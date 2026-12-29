import { Schema, model, type Document } from "mongoose";

/**
 * Short-lived, server-side Google OAuth transactions.
 *
 * Each initiation creates a one-time transaction bound to the browser only
 * through the opaque state cookie: the database stores a SHA-256 hash of the
 * state (never the raw cookie value), the fixed intent (`login` or `signup`),
 * the expected ID-token nonce, and the PKCE code verifier. The callback
 * atomically consumes the record, so replay and intent tampering fail even if
 * a state value leaks.
 *
 * Records expire after ~10 minutes (explicit expiry check on consume + TTL
 * index only for cleanup). OAuth tokens are never stored here.
 */

export const OAUTH_TRANSACTION_INTENTS = ["login", "signup"] as const;
export type OAuthTransactionIntent = (typeof OAUTH_TRANSACTION_INTENTS)[number];

export interface IOAuthTransaction extends Document {
  stateHash: string;
  intent: OAuthTransactionIntent;
  nonce: string;
  codeVerifier: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

const oauthTransactionSchema = new Schema<IOAuthTransaction>(
  {
    stateHash: { type: String, required: true, unique: true },
    intent: { type: String, required: true, enum: OAUTH_TRANSACTION_INTENTS },
    nonce: { type: String, required: true },
    // PKCE verifier is server-only and never selected by default.
    codeVerifier: { type: String, required: true, select: false },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true },
);

oauthTransactionSchema.set("toJSON", {
  transform: (_doc, ret: any) => {
    delete ret.stateHash;
    delete ret.nonce;
    delete ret.codeVerifier;
    return ret;
  },
});
oauthTransactionSchema.set("toObject", {
  transform: (_doc, ret: any) => {
    delete ret.stateHash;
    delete ret.nonce;
    delete ret.codeVerifier;
    return ret;
  },
});

oauthTransactionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const OAuthTransaction = model<IOAuthTransaction>(
  "OAuthTransaction",
  oauthTransactionSchema,
  "oauth_transactions",
);
