import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { config } from '../../config';
import { db } from '../../db/client';
import { operatorSetupTokens, users } from '../../db/schema';
import { badRequest, conflict, HttpError, unauthorized } from '../../http/errors';
import { BCRYPT_ROUNDS, toPublic, type PublicUser } from './auth.service';

function hashSetupToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function operatorExists(): Promise<boolean> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.isOperator, true)).limit(1);
  return Boolean(row);
}

export async function isOperator(userId: string): Promise<boolean> {
  const [row] = await db.select({ isOperator: users.isOperator }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.isOperator ?? false;
}

/**
 * Mints a one-time operator setup token while the server has no operator.
 * Every startup mints its own, and each stays valid until it expires or the
 * operator is created, so the token printed by any instance works.
 */
export async function issueOperatorSetupToken(): Promise<string | null> {
  if (await operatorExists()) return null;
  await db.delete(operatorSetupTokens).where(lte(operatorSetupTokens.expiresAt, sql`now()`));
  const token = randomBytes(24).toString('base64url');
  await db.insert(operatorSetupTokens).values({
    tokenHash: hashSetupToken(token),
    expiresAt: new Date(Date.now() + config.operatorSetupTtlMs),
  });
  return token;
}

export interface OperatorSetupInput {
  token: string;
  email: string;
  password: string;
  /** Needed only when no account has this email yet. */
  username?: string;
}

/**
 * Makes an account the server operator with a setup token: an existing
 * account when the email and password match one, otherwise a new account.
 * Consumes every outstanding setup token.
 */
export async function completeOperatorSetup(
  input: OperatorSetupInput
): Promise<{ user: PublicUser; created: boolean }> {
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended('operator_setup', 0))`);
    const [operator] = await tx.select({ id: users.id }).from(users).where(eq(users.isOperator, true)).limit(1);
    if (operator) throw conflict('operator_exists', 'This server already has an operator');

    const [valid] = await tx
      .select({ id: operatorSetupTokens.id })
      .from(operatorSetupTokens)
      .where(and(eq(operatorSetupTokens.tokenHash, hashSetupToken(input.token)), gt(operatorSetupTokens.expiresAt, sql`now()`)))
      .limit(1);
    if (!valid) throw new HttpError(403, 'invalid_setup_token', 'The setup token is wrong or has expired');

    const [existing] = await tx.select().from(users).where(eq(users.email, input.email)).limit(1);
    let user;
    if (existing) {
      if (!(await bcrypt.compare(input.password, existing.passwordHash))) {
        throw unauthorized('Invalid email or password');
      }
      [user] = await tx
        .update(users)
        .set({ isOperator: true, updatedAt: new Date() })
        .where(eq(users.id, existing.id))
        .returning();
    } else {
      const username = input.username?.trim();
      if (!username) throw badRequest('invalid_input', 'A new operator account needs a username');
      const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.username, username)).limit(1);
      if (taken) throw conflict('username_taken', 'Username is already taken');
      [user] = await tx
        .insert(users)
        .values({ email: input.email, username, passwordHash, isOperator: true })
        .returning();
    }
    await tx.delete(operatorSetupTokens);
    return { user: toPublic(user!), created: !existing };
  });
}
