import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasDb } from './setup';
import { createOrg } from './fixtures';
import { db } from '@/lib/db';
import { GET as listPostings } from '@/app/api/careers/[org]/postings/route';
import { POST as applyRoute } from '@/app/api/careers/[org]/postings/[posting]/apply/route';

/**
 * The careers API a company website uses: the postings list (now with each job's
 * description and the form's settings) and the apply route its server posts to.
 */

const SECRET = 'test-apply-secret-0123456789';
const fixture = (name: string) => readFileSync(path.join(__dirname, '../src/server/text/__tests__/fixtures', name));

let orgSlug = '';
let orgId = '';
const open = 'platform-engineer';

type Overrides = { fields?: Record<string, string>; resume?: File | null; headers?: Record<string, string | null>; org?: string; posting?: string };

/** Post an application the way the website's server does. Each call uses a fresh email unless one is given. */
async function apply({ fields = {}, resume, headers = {}, org = orgSlug, posting = open }: Overrides = {}) {
  const form = new FormData();
  form.set('name', 'Rowan Testperson');
  form.set('email', `rowan-${randomUUID().slice(0, 10)}@example.test`);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  if (resume) form.set('resume', resume);
  const sent: Record<string, string> = { 'x-apply-secret': SECRET };
  for (const [k, v] of Object.entries(headers)) {
    if (v === null) delete sent[k];
    else sent[k] = v;
  }
  const res = await applyRoute(new Request('http://ats.test/apply', { method: 'POST', headers: sent, body: form }), {
    params: Promise.resolve({ org, posting }),
  });
  return { res, body: (await res.json()) as { data?: { status: string }; error?: { code: string; message: string } } };
}

/** A new published job, for a test that applies to several jobs with one email (one application per job is allowed). */
async function newJob() {
  const slug = `job-${randomUUID().slice(0, 8)}`;
  await db.posting.create({ data: { orgId, slug, title: 'Extra Job', state: 'PUBLISHED' } });
  return slug;
}

describe.skipIf(!hasDb)('careers API for a company website', () => {
  beforeAll(async () => {
    vi.stubEnv('CAREERS_APPLY_SECRET', SECRET);
    process.env.AUTH_SECRET ||= 'test-secret';
    const { org } = await createOrg();
    orgSlug = org.slug;
    orgId = org.id;
    await db.organization.update({ where: { id: org.id }, data: { collectEeo: true, talentNetworkEnabled: true } });
    const base = { orgId: org.id };
    await db.posting.create({ data: { ...base, slug: open, title: 'Platform Engineer', state: 'PUBLISHED', content: { description: 'Build the platform.' } } });
    await db.posting.create({ data: { ...base, slug: 'old-role', title: 'Old Role', state: 'CLOSED' } });
    await db.posting.create({ data: { ...base, slug: 'next-role', title: 'Next Role', state: 'DRAFT' } });
    await db.posting.create({ data: { ...base, slug: 'staff-only', title: 'Staff Only', state: 'INTERNAL' } });
  });

  afterAll(() => vi.unstubAllEnvs());

  describe('GET /api/careers/<org>/postings', () => {
    const list = async (org = orgSlug) =>
      listPostings(new Request('http://ats.test/x'), { params: Promise.resolve({ org }) });

    it('lists only published jobs, each with its description and update time, and keeps the fields it always had', async () => {
      const res = await list();
      const body = await res.json();
      expect(body.postings.map((p: { slug: string }) => p.slug)).toEqual([open]);
      expect(body.postings[0]).toMatchObject({
        title: 'Platform Engineer',
        slug: open,
        description: 'Build the platform.',
        url: `/careers/${orgSlug}/${open}`,
        workplace_type: 'onsite',
        commitment: 'full_time',
      });
      expect(Date.parse(body.postings[0].updated_at)).not.toBeNaN();
      expect(Date.parse(body.postings[0].published_at)).not.toBeNaN();
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
    });

    it('gives an empty description to a job that has none, and says what the form should ask', async () => {
      const { org } = await createOrg();
      await db.posting.create({ data: { orgId: org.id, slug: 'bare', title: 'Bare', state: 'PUBLISHED' } });
      const body = await (await list(org.slug)).json();
      expect(body.postings[0].description).toBe('');
      expect(body.apply).toMatchObject({ collect_eeo: false, network_opt_in: false, resume_max_bytes: 5 * 1024 * 1024 });
      expect(body.apply.resume_extensions).toEqual(['.pdf', '.doc', '.docx', '.odt', '.rtf', '.txt']);

      const mine = await (await list()).json();
      expect(mine.apply).toMatchObject({ collect_eeo: true, network_opt_in: true });
    });

    it('is a 404 for an unknown organization', async () => {
      expect((await list('no-such-org')).status).toBe(404);
    });
  });

  describe('POST …/apply: who may call it', () => {
    it('refuses a missing or wrong secret', async () => {
      for (const headers of [{ 'x-apply-secret': null }, { 'x-apply-secret': 'wrong' }, { 'x-apply-secret': '' }]) {
        const { res, body } = await apply({ headers });
        expect(res.status).toBe(401);
        expect(body.error?.code).toBe('unauthorized');
      }
    });

    it('refuses everyone while CAREERS_APPLY_SECRET is not set', async () => {
      vi.stubEnv('CAREERS_APPLY_SECRET', '');
      try {
        const { res, body } = await apply();
        expect(res.status).toBe(401);
        expect(body.error?.code).toBe('unauthorized');
      } finally {
        vi.stubEnv('CAREERS_APPLY_SECRET', SECRET);
      }
    });

    it('sends no CORS headers, so a browser cannot call it', async () => {
      const { res } = await apply();
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });
  });

  describe('POST …/apply: taking an application', () => {
    it('does what the hosted form does: contact, application in the first stage, consents, source and note', async () => {
      const email = `Avery-${randomUUID().slice(0, 8)}@Example.test`;
      const { res, body } = await apply({
        fields: {
          email,
          name: 'Avery Quinn',
          location: 'Melbourne, AU',
          linkedin: 'https://www.linkedin.com/in/avery-quinn',
          coverNote: 'Keen to help.',
          storeProfile: 'on',
          utm_source: 'linkedin',
          utm_medium: 'social',
        },
        resume: new File([fixture('links.pdf')], 'cv.pdf', { type: 'application/pdf' }),
      });
      expect(res.status).toBe(201);
      expect(body).toEqual({ data: { status: 'received' } });

      const contact = await db.contact.findFirstOrThrow({
        where: { orgId, emails: { has: email.toLowerCase() } },
        include: { resumeFile: true, opportunities: { include: { stage: true, posting: true } } },
      });
      expect(contact.name).toBe('Avery Quinn');
      expect(contact.location).toBe('Melbourne, AU');
      expect(contact.links).toContain('https://www.linkedin.com/in/avery-quinn');
      expect(contact.resumeFile).toMatchObject({ mime: 'application/pdf', textStatus: 'OK' });
      expect(contact.opportunities).toHaveLength(1);
      const [opp] = contact.opportunities;
      expect(opp).toMatchObject({ origin: 'APPLIED', source: 'linkedin' });
      expect(opp.stage.type).toBe('APPLICANT');
      expect(opp.posting?.slug).toBe(open);
      expect(opp.customFields).toMatchObject({ coverNote: 'Keen to help.', utm: { source: 'linkedin', medium: 'social' } });

      const consents = await db.consentRecord.findMany({ where: { contactId: contact.id } });
      expect(consents.map((c) => c.purpose).sort()).toEqual(['APPLICATION', 'PROFILE_STORAGE']);
      expect(consents.every((c) => c.withdrawnAt === null)).toBe(true);
    });

    it('records the optional consents and EEO answers only when asked to, and only when the org collects them', async () => {
      const email = `eeo-${randomUUID().slice(0, 8)}@example.test`;
      const before = await db.eeoResponse.count({ where: { orgId } });
      const { res } = await apply({
        fields: { email, networkOptIn: 'true', eeo_gender: 'Female', eeo_race: 'Asian', eeo_veteran: 'declined', eeo_disability: 'declined' },
      });
      expect(res.status).toBe(201);
      const contact = await db.contact.findFirstOrThrow({ where: { orgId, emails: { has: email } } });
      const purposes = (await db.consentRecord.findMany({ where: { contactId: contact.id } })).map((c) => `${c.purpose}${c.withdrawnAt ? ':withdrawn' : ''}`).sort();
      // storeProfile was not sent: recorded as an explicit refusal, as the hosted form does
      expect(purposes).toEqual(['APPLICATION', 'NETWORK_DISCOVERY', 'PROFILE_STORAGE:withdrawn']);
      expect(await db.eeoResponse.count({ where: { orgId } })).toBe(before + 1);
    });

    it('opens a second application on the same contact when the same email applies to another job', async () => {
      const email = `again-${randomUUID().slice(0, 8)}@example.test`;
      expect((await apply({ fields: { email } })).res.status).toBe(201);
      expect((await apply({ fields: { email }, posting: await newJob() })).res.status).toBe(201);
      const contacts = await db.contact.findMany({ where: { orgId, emails: { has: email } }, include: { opportunities: true } });
      expect(contacts).toHaveLength(1);
      expect(contacts[0].opportunities).toHaveLength(2);
    });

    it('says 409 already_applied for the same email on the same job, and changes nothing, not even the phone', async () => {
      const email = `dup-${randomUUID().slice(0, 8)}@example.test`;
      expect((await apply({ fields: { email, phone: '+61444555666' } })).res.status).toBe(201);
      const eeoBefore = await db.eeoResponse.count({ where: { orgId } });
      const { res, body } = await apply({ fields: { email: email.toUpperCase(), phone: '+919876543210', eeo_gender: 'Female' } });
      expect([res.status, body.error?.code]).toEqual([409, 'already_applied']);
      const contact = await db.contact.findFirstOrThrow({ where: { orgId, emails: { has: email } }, include: { opportunities: true } });
      expect(contact.opportunities).toHaveLength(1);
      expect(contact.phones).toEqual(['+61444555666']);
      expect(await db.eeoResponse.count({ where: { orgId } })).toBe(eeoBefore);
    });

    it('on a new job, lists the latest typed phone first, keeps older ones once, and ignores the resume\'s when one is typed', async () => {
      const email = `ph-${randomUUID().slice(0, 8)}@example.test`;
      const phones = async () => (await db.contact.findFirstOrThrow({ where: { orgId, emails: { has: email } } })).phones;
      const resume = new File(['Rowan Testperson\nPhone: +61 400 000 000\n'], 'cv.txt');
      await apply({ fields: { email, phone: '+61444555666' }, resume });
      expect(await phones()).toEqual(['+61444555666']);
      await apply({ fields: { email, phone: '+919876543210' }, posting: await newJob() });
      expect(await phones()).toEqual(['+919876543210', '+61444555666']);
      await apply({ fields: { email, phone: '+61444555666' }, posting: await newJob() });
      await apply({ fields: { email }, posting: await newJob() });
      expect(await phones()).toEqual(['+61444555666', '+919876543210']);
    });
  });

  describe('POST …/apply: what it turns away', () => {
    it.each([
      ['an unknown job', { posting: 'no-such-job' }],
      ['a closed job', { posting: 'old-role' }],
      ['a draft', { posting: 'next-role' }],
      ['an internal job', { posting: 'staff-only' }],
      ['an unknown organization', { org: 'no-such-org' }],
    ])('says 404 posting_not_found for %s, and saves nothing', async (_name, target) => {
      const email = `nf-${randomUUID().slice(0, 8)}@example.test`;
      const { res, body } = await apply({ ...target, fields: { email } });
      expect(res.status).toBe(404);
      expect(body.error).toMatchObject({ code: 'posting_not_found', message: 'This position is no longer accepting applications.' });
      expect(await db.contact.count({ where: { emails: { has: email } } })).toBe(0);
    });

    it('says 404 sample_board for a sample board', async () => {
      const { res, body } = await apply({ org: 'sample-employer' });
      expect(res.status).toBe(404);
      expect(body.error?.code).toBe('sample_board');
    });

    it('says 422 for a missing name or email, and a bad email', async () => {
      const noName = await apply({ fields: { name: '  ' } });
      expect([noName.res.status, noName.body.error?.code]).toEqual([422, 'missing_fields']);
      const noEmail = await apply({ fields: { email: '' } });
      expect([noEmail.res.status, noEmail.body.error?.code]).toEqual([422, 'missing_fields']);
      const bad = await apply({ fields: { email: 'not-an-email' } });
      expect([bad.res.status, bad.body.error?.code, bad.body.error?.message]).toEqual([422, 'invalid_email', 'Enter a valid email address.']);
    });

    it('says 422 invalid_phone for a phone not in E.164, and saves nothing', async () => {
      for (const phone of ['0444555666', '+61 444 555 666', '+123456', '+1234567890123456', 'call me']) {
        const email = `bad-${randomUUID().slice(0, 8)}@example.test`;
        const { res, body } = await apply({ fields: { email, phone } });
        expect([res.status, body.error?.code]).toEqual([422, 'invalid_phone']);
        expect(await db.contact.count({ where: { emails: { has: email } } })).toBe(0);
      }
    });

    it('says 422 for a request that is not a form', async () => {
      const res = await applyRoute(
        new Request('http://ats.test/apply', { method: 'POST', headers: { 'x-apply-secret': SECRET, 'content-type': 'application/json' }, body: '{}' }),
        { params: Promise.resolve({ org: orgSlug, posting: open }) },
      );
      expect(res.status).toBe(422);
      expect((await res.json()).error.code).toBe('invalid_request');
    });

    it.each([
      ['a resume over 5 MB', () => new File([Buffer.alloc(5 * 1024 * 1024 + 1, 0x61)], 'big.txt'), 'resume_too_large'],
      ['a password-protected PDF', () => new File([fixture('encrypted.pdf')], 'locked.pdf'), 'resume_encrypted'],
      ['a web page saved as .doc', () => new File([Buffer.from('<!DOCTYPE html><html><body>cv</body></html>')], 'cv.doc'), 'resume_web_page'],
      ['a file that is not a document', () => new File([Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 255, 254])], 'cv.exe'), 'resume_unsupported'],
    ])('says 422 for %s, with the hosted form\'s wording, and saves nothing', async (_name, makeFile, code) => {
      const email = `rf-${randomUUID().slice(0, 8)}@example.test`;
      const { res, body } = await apply({ fields: { email }, resume: makeFile() });
      expect(res.status).toBe(422);
      expect(body.error?.code).toBe(code);
      expect(body.error?.message.length).toBeGreaterThan(10);
      expect(await db.contact.count({ where: { emails: { has: email } } })).toBe(0);
    });
  });

  describe('POST …/apply: rate limits', () => {
    it('says 429 with Retry-After when one email applies more than 5 times in an hour', async () => {
      const email = `flood-${randomUUID().slice(0, 8)}@example.test`;
      const statuses: number[] = [];
      let last: Awaited<ReturnType<typeof apply>> | undefined;
      for (let i = 0; i < 6; i++) {
        last = await apply({ fields: { email }, posting: await newJob() });
        statuses.push(last.res.status);
      }
      expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
      expect(last!.body.error?.code).toBe('rate_limited');
      expect(Number(last!.res.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('counts a visitor address from X-Applicant-IP, and does not mix up two addresses', async () => {
      const ip = `203.0.113.${Math.floor(Math.random() * 200)}`;
      // Empty forms are refused before anything is saved, but they still count.
      const statuses: number[] = [];
      for (let i = 0; i < 31; i++) statuses.push((await apply({ fields: { name: '', email: '' }, headers: { 'x-applicant-ip': ip } })).res.status);
      expect(statuses.slice(0, 30).every((s) => s === 422)).toBe(true);
      expect(statuses[30]).toBe(429);
      const other = await apply({ fields: { name: '', email: '' }, headers: { 'x-applicant-ip': '198.51.100.9' } });
      expect(other.res.status).toBe(422);
    });
  });
});
