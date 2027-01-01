import { sql } from 'drizzle-orm';
import { boolean, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  /** The server operator, the first account; at most one. */
  isOperator: boolean('is_operator').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex('users_one_operator').on(t.isOperator).where(sql`${t.isOperator}`)]);

export type User = typeof users.$inferSelect;

/**
 * One-time tokens for creating the operator account, printed in the server
 * log while no operator exists. Only the hash is stored; all are deleted once
 * the operator exists.
 */
export const operatorSetupTokens = pgTable('operator_setup_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/** GitHub-style roles, ordered from least to most access; each includes everything below it. */
export const REPOSITORY_ROLES = ['read', 'write', 'maintain', 'admin', 'owner'] as const;
export type RepositoryRole = (typeof REPOSITORY_ROLES)[number];

export type InvitableRole = Exclude<RepositoryRole, 'owner'>;
