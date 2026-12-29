import { OAuthTransaction, type IOAuthTransaction } from "../../models";
import type { GoogleIntent } from "./google.types";
import { hashOAuthState } from "./google.oauth";

export interface CreateOAuthTransactionInput {
  state: string;
  intent: GoogleIntent;
  nonce: string;
  codeVerifier: string;
  expiresAt: Date;
}

/** Store only the hashed state and hidden PKCE verifier server-side. */
export function createOAuthTransaction(input: CreateOAuthTransactionInput): Promise<IOAuthTransaction> {
  return OAuthTransaction.create({
    stateHash: hashOAuthState(input.state),
    intent: input.intent,
    nonce: input.nonce,
    codeVerifier: input.codeVerifier,
    expiresAt: input.expiresAt,
  });
}

/**
 * Atomically consume a one-time transaction by state + unexpired deadline.
 * `findOneAndDelete` ensures only one callback (or replay) can ever win.
 */
export function consumeOAuthTransaction(
  state: string,
  now: Date = new Date(),
): Promise<IOAuthTransaction | null> {
  return OAuthTransaction.findOneAndDelete({
    stateHash: hashOAuthState(state),
    expiresAt: { $gt: now },
  })
    .select("+codeVerifier")
    .exec();
}
