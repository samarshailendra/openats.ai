import bcrypt from 'bcryptjs';
import { describe, expect, it } from 'vitest';
import { changePassword, hasPassword, validateNewPassword, type PasswordStore } from '@/server/account';

/** A signed-in user changing their own password, against an in-memory store. */

function storeWith(users: Record<string, string | null>): PasswordStore & { users: Record<string, string | null> } {
  return {
    users,
    async getHash(id) {
      return id in users ? users[id] : undefined;
    },
    async setHash(id, hash) {
      users[id] = hash;
    },
  };
}

// Low cost keeps the test fast; changePassword itself hashes at cost 12.
const hashOf = (pw: string) => bcrypt.hashSync(pw, 4);

describe('validateNewPassword', () => {
  it('accepts 8 or more characters that differ from the current password', () => {
    expect(validateNewPassword('temp-pass', 'longenough1')).toBeNull();
    expect(validateNewPassword('temp-pass', '12345678')).toBeNull();
  });

  it('refuses fewer than 8 characters', () => {
    expect(validateNewPassword('temp-pass', '1234567')).toMatch(/at least 8/);
  });

  it('refuses the same password again', () => {
    expect(validateNewPassword('samepassword', 'samepassword')).toMatch(/different/);
  });
});

describe('changePassword', () => {
  it('replaces the temporary password with the chosen one', async () => {
    const store = storeWith({ u1: hashOf('Tmp-9xYz') });
    expect(await changePassword('u1', 'Tmp-9xYz', 'my own phrase', store)).toEqual({ ok: true });
    expect(await bcrypt.compare('my own phrase', store.users.u1!)).toBe(true);
    // The temporary password no longer works.
    expect(await bcrypt.compare('Tmp-9xYz', store.users.u1!)).toBe(false);
  });

  it('refuses a wrong current password and leaves the old one in place', async () => {
    const store = storeWith({ u1: hashOf('Tmp-9xYz') });
    const before = store.users.u1;
    expect(await changePassword('u1', 'not it', 'my own phrase', store)).toEqual({
      ok: false,
      error: 'Current password is incorrect.',
    });
    expect(store.users.u1).toBe(before);
  });

  it('refuses a weak or unchanged new password without touching the store', async () => {
    const store = storeWith({ u1: hashOf('Tmp-9xYz') });
    const before = store.users.u1;
    expect((await changePassword('u1', 'Tmp-9xYz', 'short', store)).ok).toBe(false);
    expect((await changePassword('u1', 'Tmp-9xYz', 'Tmp-9xYz', store)).ok).toBe(false);
    expect(store.users.u1).toBe(before);
  });

  it('tells a Google-only user there is no password to change', async () => {
    const store = storeWith({ g1: null });
    const result = await changePassword('g1', 'anything', 'my own phrase', store);
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/Google/) });
    expect(store.users.g1).toBeNull();
  });

  it('refuses an unknown user', async () => {
    const result = await changePassword('missing', 'x', 'my own phrase', storeWith({}));
    expect(result).toEqual({ ok: false, error: 'Account not found.' });
  });

  it('only changes the caller, never another user', async () => {
    const other = hashOf('someone else');
    const store = storeWith({ u1: hashOf('Tmp-9xYz'), u2: other });
    await changePassword('u1', 'Tmp-9xYz', 'my own phrase', store);
    expect(store.users.u2).toBe(other);
  });
});

describe('hasPassword', () => {
  it('is true for a password user, false for Google-only and unknown users', async () => {
    const store = storeWith({ u1: hashOf('x'), g1: null });
    expect(await hasPassword('u1', store)).toBe(true);
    expect(await hasPassword('g1', store)).toBe(false);
    expect(await hasPassword('missing', store)).toBe(false);
  });
});
