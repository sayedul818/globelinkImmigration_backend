import { createClerkClient, verifyToken } from '@clerk/express';
import type { AppConfig } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import { resolveAllowedOrigins } from '../middleware/cors.js';

/* =====================================================================
   Clerk sign-in. The browser signs in with Clerk, then sends its Clerk
   session token here once; we check it with Clerk and find the
   Globelink account with the same verified email. After that the usual
   Globelink session (access token + refresh cookie) takes over, so
   roles and permissions still come from our own database.
   ===================================================================== */

export type ClerkIdentity = {
  clerkUserId: string;
  email: string;
  firstName: string;
  lastName: string;
};

type ClerkClient = ReturnType<typeof createClerkClient>;
let client: { key: string; value: ClerkClient } | null = null;

function clerkClient(secretKey: string): ClerkClient {
  if (client?.key !== secretKey) client = { key: secretKey, value: createClerkClient({ secretKey }) };
  return client.value;
}

export function clerkEnabled(config: AppConfig): boolean {
  return config.CLERK_SECRET_KEY.length > 0;
}

/** Reads the bearer token from the request header. */
export function bearerToken(header: string | undefined): string {
  const match = /^Bearer\s+(\S+)$/i.exec(header?.trim() ?? '');
  return match?.[1] ?? '';
}

/**
 * Checks a Clerk session token and returns who it belongs to. Only a verified email
 * counts: that is what proves the person owns the Globelink account with that email.
 */
export async function clerkIdentity(token: string, config: AppConfig): Promise<ClerkIdentity> {
  let userId: string;
  try {
    const payload = await verifyToken(token, {
      secretKey: config.CLERK_SECRET_KEY,
      // Tokens must come from our own website (Clerk puts the page's origin in "azp").
      authorizedParties: [...resolveAllowedOrigins(config.CORS_ORIGINS, config.NODE_ENV)],
    });
    userId = payload.sub;
  } catch {
    throw new AppError('Your sign-in could not be confirmed. Please sign in again.', 401);
  }
  if (!userId) throw new AppError('Your sign-in could not be confirmed. Please sign in again.', 401);

  let user: Awaited<ReturnType<ClerkClient['users']['getUser']>>;
  try {
    user = await clerkClient(config.CLERK_SECRET_KEY).users.getUser(userId);
  } catch {
    throw new AppError('Clerk could not be reached. Please try again in a moment.', 503);
  }
  const verified = user.emailAddresses.filter((address) => address.verification?.status === 'verified');
  const email = (verified.find((address) => address.id === user.primaryEmailAddressId) ?? verified[0])?.emailAddress;
  if (!email) throw new AppError('Add and verify an email address in your account, then sign in again.', 403);

  return {
    clerkUserId: user.id,
    email: email.trim().toLowerCase(),
    firstName: user.firstName?.trim() ?? '',
    lastName: user.lastName?.trim() ?? '',
  };
}

/**
 * Deletes the Clerk sign-in(s) for this email, so the person can create a new account
 * with it. Returns false when Clerk could not be reached (nothing else depends on it).
 */
export async function removeClerkAccounts(config: AppConfig, email: string, clerkUserId?: string | null): Promise<boolean> {
  if (!clerkEnabled(config)) return true;
  try {
    const clerk = clerkClient(config.CLERK_SECRET_KEY);
    const { data } = await clerk.users.getUserList({ emailAddress: [email], limit: 10 });
    const ids = new Set(data.map((user) => user.id));
    if (clerkUserId) ids.add(clerkUserId);
    for (const id of ids) {
      await clerk.users.deleteUser(id).catch((error: { status?: number }) => {
        if (error?.status !== 404) throw error;
      });
    }
    return true;
  } catch (error) {
    console.error('Could not remove the Clerk account', error);
    return false;
  }
}
