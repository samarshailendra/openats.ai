/**
 * DTR: added by DTR. Editing a profile can't give a candidate an email that
 * another candidate in the organization already has.
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { hasDb } from './setup';
import { createOrg } from './fixtures';
import { db } from '@/lib/db';
import type { SessionContext } from '@/lib/session';

vi.mock('next/cache', () => ({ revalidateTag: () => {}, updateTag: () => {}, unstable_cache: (fn: () => unknown) => fn }));
vi.mock('@/lib/session', () => ({ isAdmin: () => true }));

const { updateContactDetails, ContactDetailsError } = await import('@/server/contacts');

describe.skipIf(!hasDb)('editing a candidate’s email', () => {
  let ctx: SessionContext;

  beforeAll(async () => {
    const { org, admin } = await createOrg();
    ctx = { userId: admin.id, orgId: org.id, accessRole: 'SUPER_ADMIN' };
  });

  const newEmail = () => `dana-${randomUUID().slice(0, 8)}@example.test`;
  const person = (name: string, emails: string[], orgId = ctx.orgId) => db.contact.create({ data: { orgId, name, emails } });
  const reload = (id: string) => db.contact.findUniqueOrThrow({ where: { id } });

  it.each([
    ['as stored', (e: string) => e],
    ['in capitals, with spaces', (e: string) => `  ${e.toUpperCase()} `],
  ])('refuses another candidate’s email %s, changing nothing', async (_label, typed) => {
    const taken = newEmail();
    const own = newEmail();
    await person('Dana Reyes', [taken]);
    const other = await person('Sam Other', [own]);

    const attempt = updateContactDetails(ctx, other.id, { emails: [own, typed(taken)], location: 'Sydney' });
    await expect(attempt).rejects.toThrow(`Dana Reyes already has ${taken}. Edit that profile instead.`);
    await expect(attempt).rejects.toBeInstanceOf(ContactDetailsError);
    expect(await reload(other.id)).toMatchObject({ emails: [own], location: null });
    expect(await db.event.count({ where: { orgId: ctx.orgId, subjectId: other.id } })).toBe(0);
  });

  it('saves an unused email, and re-saving the candidate’s own', async () => {
    const own = newEmail();
    const added = newEmail();
    const contact = await person('Sam Other', [own]);
    await updateContactDetails(ctx, contact.id, { emails: [own, added] });
    await updateContactDetails(ctx, contact.id, { emails: [own, added] });
    expect((await reload(contact.id)).emails).toEqual([own, added]);
  });

  it("allows an email only another organization's candidate has", async () => {
    const email = newEmail();
    const elsewhere = await createOrg();
    await person('Theirs', [email], elsewhere.org.id);
    const contact = await person('Ours', []);
    await updateContactDetails(ctx, contact.id, { emails: [email] });
    expect((await reload(contact.id)).emails).toEqual([email]);
  });

  it('leaves a record that already shares an email editable', async () => {
    const shared = newEmail();
    await person('First', [shared]);
    const second = await person('Second', [shared]);
    const added = newEmail();
    await updateContactDetails(ctx, second.id, { phones: ['+61 400 000 000'] });
    await updateContactDetails(ctx, second.id, { emails: [shared, added] });
    expect(await reload(second.id)).toMatchObject({ emails: [shared, added], phones: ['+61 400 000 000'] });
    await updateContactDetails(ctx, second.id, { emails: [added] }); // and the shared one can be removed
    expect((await reload(second.id)).emails).toEqual([added]);
  });
});
