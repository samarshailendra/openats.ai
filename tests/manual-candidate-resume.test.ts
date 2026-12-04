/**
 * DTR: added by DTR. The resume upload on Add candidate: the action as the
 * form posts it, down to the stored file and the contact.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasDb } from './setup';
import { createOrg } from './fixtures';
import { db } from '@/lib/db';

vi.mock('next/cache', () => ({
  revalidatePath: () => {},
  revalidateTag: () => {},
  updateTag: () => {},
  unstable_cache: (fn: () => unknown) => fn,
}));
const session = vi.hoisted(() => ({ orgId: '', userId: '' }));
vi.mock('@/lib/session', () => ({
  requireSession: async () => ({ userId: session.userId, orgId: session.orgId, accessRole: 'SUPER_ADMIN' }),
  getAuthSession: async () => null,
  isAdmin: () => true,
}));
vi.mock('@/server/scheduling', () => ({ maybeAutoSendSchedulingLink: async () => {} }));

const { createCandidateAction } = await import('@/app/(app)/actions');
const { createCandidate, ResumeReplaceError } = await import('@/server/opportunities');
const { discardResume, storeResume } = await import('@/server/resume-upload');
const { openStoredFile } = await import('@/server/storage');

const fixture = (name: string) => readFileSync(path.join(__dirname, '../src/server/text/__tests__/fixtures', name));
const resumeFile = (name = 'resume.pdf') => new File([fixture(name)], name);
const newEmail = () => `dana-${randomUUID().slice(0, 8)}@example.test`;
/** A successful action ends in redirect(), which throws. */
const saved = { digest: expect.stringContaining('NEXT_REDIRECT') };

describe.skipIf(!hasDb)('adding a candidate with a resume', () => {
  let stageId = '';

  beforeAll(async () => {
    const { org, admin, stages } = await createOrg();
    session.orgId = org.id;
    session.userId = admin.id;
    stageId = stages[0].id;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  /** The form, as the browser posts it. */
  function add(fields: { email?: string; resume?: File; replaceResumeId?: string; stageId?: string }) {
    const form = new FormData();
    form.set('name', 'Dana Testperson');
    form.set('stageId', fields.stageId ?? stageId);
    form.set('origin', 'SOURCED');
    form.set('email', fields.email ?? '');
    // An untouched file input posts an empty, nameless file
    form.set('resume', fields.resume ?? new File([], ''));
    if (fields.replaceResumeId) form.set('replaceResumeId', fields.replaceResumeId);
    return createCandidateAction(undefined, form);
  }

  const contactFor = (email: string) =>
    db.contact.findFirstOrThrow({
      where: { orgId: session.orgId, emails: { has: email } },
      include: { resumeFile: true, opportunities: true },
    });
  const counts = async () => ({
    contacts: await db.contact.count({ where: { orgId: session.orgId } }),
    opportunities: await db.opportunity.count({ where: { orgId: session.orgId } }),
    files: await db.storedFile.count({ where: { orgId: session.orgId } }),
  });

  it('still adds a candidate with neither an email nor a resume', async () => {
    const before = await counts();
    await expect(add({})).rejects.toMatchObject(saved);
    expect(await counts()).toEqual({ ...before, contacts: before.contacts + 1, opportunities: before.opportunities + 1 });
  });

  // What a browser's untouched file input arrives as: empty, but possibly named
  it.each(['', 'blob', 'undefined'])('treats an empty file named "%s" as no resume', async (name) => {
    const before = await counts();
    await expect(add({ resume: new File([], name) })).rejects.toMatchObject(saved);
    expect((await counts()).files).toBe(before.files);
  });

  it('stores the resume on a new candidate, with its text, and records who did it', async () => {
    const email = newEmail();
    await expect(add({ email, resume: resumeFile() })).rejects.toMatchObject(saved);
    const contact = await contactFor(email);
    expect(contact.resumeFile).toMatchObject({ contactId: contact.id, mime: 'application/pdf', textStatus: 'OK' });
    expect(contact.resumeText).toContain('Rowan Q. Testperson');
    expect(contact.emails).toEqual([email]); // never the addresses the resume lists
    const events = await db.event.findMany({ where: { orgId: session.orgId, subjectId: contact.id, verb: 'contact.updated' } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorId: session.userId, payload: { fields: ['resume'] } });
  });

  it.each([
    ['no email', { resume: resumeFile() }, 'Enter a valid email address to add a resume.'],
    ['a malformed email', { email: 'dana', resume: resumeFile() }, 'Enter a valid email address to add a resume.'],
    ['an oversized file', { email: newEmail(), resume: new File([new Uint8Array(5 * 1024 * 1024 + 1)], 'cv.pdf') }, 'Resume must be under 5 MB.'],
    ['a web page', { email: newEmail(), resume: new File([fixture('resume.html')], 'cv.doc') }, 'That file is a web page, not a document. Save it as a PDF or .docx and upload that.'],
    ['an image', { email: newEmail(), resume: new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'cv.pdf') }, 'Upload a PDF, Word (.doc or .docx), OpenDocument (.odt), RTF or plain-text file.'],
    ['a password-protected PDF', { email: newEmail(), resume: resumeFile('encrypted.pdf') }, 'That file is password-protected. Remove the password and try again.'],
  ])('saves nothing for %s', async (_label, fields, error) => {
    const before = await counts();
    expect(await add(fields)).toEqual({ error });
    expect(await counts()).toEqual(before);
  });

  it('attaches to an existing candidate with no resume without asking', async () => {
    const email = newEmail();
    await expect(add({ email })).rejects.toMatchObject(saved);
    await expect(add({ email: email.toUpperCase(), resume: resumeFile() })).rejects.toMatchObject(saved);
    const contact = await contactFor(email);
    expect(contact.resumeFile).not.toBeNull();
    expect(contact.opportunities).toHaveLength(2);
  });

  it('asks before replacing a resume, then replaces it and keeps the old file', async () => {
    const email = newEmail();
    await expect(add({ email, resume: resumeFile('resume.odt') })).rejects.toMatchObject(saved);
    const first = await contactFor(email);
    const before = await counts();

    const warning = await add({ email, resume: resumeFile() });
    expect(warning).toEqual({ replace: { contactName: 'Dana Testperson', resumeFileId: first.resumeFileId } });
    expect(await counts()).toEqual(before);

    await expect(add({ email, resume: resumeFile(), replaceResumeId: first.resumeFileId! })).rejects.toMatchObject(saved);
    const after = await contactFor(email);
    expect(after.id).toBe(first.id);
    expect(after.resumeFileId).not.toBe(first.resumeFileId);
    expect(after.resumeText).toContain('Staff Platform Engineer'); // resume.pdf's headline, not the ODT's
    expect(await db.storedFile.count({ where: { contactId: first.id } })).toBe(2);
  });

  it('refuses a password-protected file outright, without asking to replace', async () => {
    const email = newEmail();
    await expect(add({ email, resume: resumeFile() })).rejects.toMatchObject(saved);
    const before = await counts();
    expect(await add({ email, resume: resumeFile('encrypted.pdf') })).toEqual({
      error: 'That file is password-protected. Remove the password and try again.',
    });
    expect(await counts()).toEqual(before);
  });

  it('discards only a resume nobody owns, keeping the bytes of one that was saved', async () => {
    const input = { data: fixture('resume.pdf'), filename: 'resume.pdf' };
    const unused = await storeResume(session.orgId, input, 'manual');
    await discardResume(unused);
    expect(await db.storedFile.findUnique({ where: { id: unused.fileId } })).toBeNull();
    await expect(openStoredFile(unused.key)).rejects.toThrow();

    // As after a save that committed but reported an error
    const owned = await storeResume(session.orgId, input, 'manual');
    const contact = await db.contact.create({ data: { orgId: session.orgId, name: 'Owner' } });
    await db.storedFile.update({ where: { id: owned.fileId }, data: { contactId: contact.id } });
    await discardResume(owned);
    expect(await db.storedFile.findUnique({ where: { id: owned.fileId } })).not.toBeNull();
    await (await openStoredFile(owned.key)).cancel();
  });

  it('asks again when the confirmation names a resume that is no longer current', async () => {
    const email = newEmail();
    await expect(add({ email, resume: resumeFile() })).rejects.toMatchObject(saved);
    const contact = await contactFor(email);
    const before = await counts();
    expect(await add({ email, resume: resumeFile(), replaceResumeId: randomUUID() })).toEqual({
      replace: { contactName: 'Dana Testperson', resumeFileId: contact.resumeFileId },
    });
    expect(await counts()).toEqual(before);
  });

  it('does not overwrite a resume that arrives while the upload is being saved', async () => {
    const email = newEmail();
    await expect(add({ email })).rejects.toMatchObject(saved);
    const contact = await contactFor(email);
    const arrived = await db.storedFile.create({
      data: { orgId: session.orgId, contactId: contact.id, key: `race/${randomUUID()}`, filename: 'new.pdf', mime: 'application/pdf', size: 1 },
    });
    const before = await counts();
    // Between the first check and the save, an application gives them a resume
    // Swapped by hand: restoring a spy on the Prisma client would remove the method
    const original = db.$transaction;
    const client = db as unknown as { $transaction: unknown };
    client.$transaction = async (run: never) => {
      client.$transaction = original;
      await db.contact.update({ where: { id: contact.id }, data: { resumeFileId: arrived.id } });
      return db.$transaction(run);
    };
    expect(await add({ email, resume: resumeFile() })).toEqual({
      replace: { contactName: 'Dana Testperson', resumeFileId: arrived.id },
    });
    expect(await counts()).toEqual(before);
    expect((await contactFor(email)).resumeFileId).toBe(arrived.id);
  });

  it('leaves no file behind when the save fails after the upload', async () => {
    const before = await counts();
    await expect(
      createCandidate(
        { userId: session.userId, orgId: session.orgId, accessRole: 'SUPER_ADMIN' },
        { name: 'Dana', email: newEmail(), stageId: randomUUID(), origin: 'SOURCED', resume: { data: fixture('resume.pdf'), filename: 'resume.pdf' } },
      ),
    ).rejects.toThrow('Stage not found');
    expect(await counts()).toEqual(before);
  });

  it("never matches or replaces another organization's candidate", async () => {
    const email = newEmail();
    const other = await createOrg();
    const theirs = await db.contact.create({ data: { orgId: other.org.id, name: 'Theirs', emails: [email] } });
    await expect(add({ email, resume: resumeFile() })).rejects.toMatchObject(saved);
    expect((await contactFor(email)).id).not.toBe(theirs.id);
    expect(await db.contact.findUniqueOrThrow({ where: { id: theirs.id } })).toMatchObject({ resumeFileId: null });
  });

  it('refuses a resume without an email below the action too', async () => {
    await expect(
      createCandidate(
        { userId: session.userId, orgId: session.orgId, accessRole: 'SUPER_ADMIN' },
        { name: 'Dana', stageId, origin: 'SOURCED', resume: { data: fixture('resume.pdf'), filename: 'resume.pdf' } },
      ),
    ).rejects.not.toBeInstanceOf(ResumeReplaceError);
  });

  it.each([
    ['queues the resume for parsing when parsing is on', 'test-key', 'QUEUED'],
    ['leaves the resume unqueued when parsing is off', '', null],
  ])('%s', async (_label, key, parseStatus) => {
    // The same switch the careers flow reads; nothing is sent here, only queued
    vi.stubEnv('GROQ_API_KEY', key);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    const email = newEmail();
    await expect(add({ email, resume: resumeFile() })).rejects.toMatchObject(saved);
    expect((await contactFor(email)).resumeFile).toMatchObject({ parseStatus });
  });
});
