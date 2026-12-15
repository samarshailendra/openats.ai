import bcrypt from 'bcryptjs';
import { db } from '@/lib/db';

/**
 * A signed-in user changing their own password, for example from the
 * temporary one an admin handed them. Only ever touches the caller's own row.
 */

export const MIN_PASSWORD_LENGTH = 8;

/** What changePassword needs from the database (a fake in tests). */
export type PasswordStore = {
  getHash(userId: string): Promise<string | null | undefined>; // undefined = no such user
  setHash(userId: string, hash: string): Promise<void>;
};

const prismaStore: PasswordStore = {
  async getHash(userId) {
    const user = await db.user.findUnique({ where: { id: userId }, select: { passwordHash: true } });
    return user ? user.passwordHash : undefined;
  },
  async setHash(userId, hash) {
    await db.user.update({ where: { id: userId }, data: { passwordHash: hash } });
  },
};

/** Whether this user has a password at all (Google-only accounts do not). */
export async function hasPassword(userId: string, store: PasswordStore = prismaStore): Promise<boolean> {
  return Boolean(await store.getHash(userId));
}

/** Checks that need no database. Returns the message to show, or null. */
export function validateNewPassword(current: string, next: string): string | null {
  if (next.length < MIN_PASSWORD_LENGTH) return `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (next === current) return 'New password must be different from the current one.';
  return null;
}

export async function changePassword(
  userId: string,
  current: string,
  next: string,
  store: PasswordStore = prismaStore,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const invalid = validateNewPassword(current, next);
  if (invalid) return { ok: false, error: invalid };

  const hash = await store.getHash(userId);
  if (hash === undefined) return { ok: false, error: 'Account not found.' };
  if (!hash) return { ok: false, error: 'You sign in with Google, so there is no password to change.' };
  if (!(await bcrypt.compare(current, hash))) return { ok: false, error: 'Current password is incorrect.' };

  // Same cost as sign-up (12); invites use a lighter 10 for the temporary one.
  await store.setHash(userId, await bcrypt.hash(next, 12));
  return { ok: true };
}
