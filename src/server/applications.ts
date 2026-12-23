import { db } from '@/lib/db';
import { capName } from '@/lib/utils';
import { emitEvent } from '@/server/events';
import { sendEmail } from '@/server/email';
import { uniqueLinks } from '@/server/resume';
// DTR: the resume steps are shared with the Add candidate form
import { attachResume, discardResume, storeResume } from '@/server/resume-upload';
import { invalidateContactCounts, invalidatePipelineCounts } from '@/server/lists/cache';

export type ApplicationInput = {
  orgSlug: string;
  postingSlug: string;
  name: string;
  email: string;
  /** E.164, already checked by the caller. */
  phone?: string;
  location?: string;
  linkedin?: string;
  coverNote?: string;
  networkOptIn?: boolean;
  storeProfile?: boolean;
  /** No MIME: the type is read from the bytes, never taken from the browser. */
  resume?: { data: Buffer; filename: string };
  /** Campaign attribution captured from the careers-page URL. */
  utm?: { source?: string; medium?: string; campaign?: string };
  /** Voluntary EEO self-ID — stored with NO candidate linkage (aggregate only). */
  eeo?: { gender?: string; race?: string; veteran?: string; disability?: string };
};

/** The person already has an application on this posting. Nothing was saved. */
export class AlreadyAppliedError extends Error {
  constructor() {
    super('Already applied');
    this.name = 'AlreadyAppliedError';
  }
}

/**
 * Public apply flow — no session. The applicant lands in the org's first
 * applicant-type stage (falling back to the earliest stage). Contacts are
 * deduped by email. Applying to a second posting opens a new opportunity on
 * the same contact; applying again to the same posting throws
 * AlreadyAppliedError and changes nothing (not even the phone number).
 * Throws EncryptedDocumentError for a resume that needs a password to open.
 */
export async function submitApplication(input: ApplicationInput) {
  const org = await db.organization.findUnique({ where: { slug: input.orgSlug } });
  if (!org) throw new Error('Organization not found');

  const posting = await db.posting.findFirst({
    where: { orgId: org.id, slug: input.postingSlug, state: 'PUBLISHED' },
  });
  if (!posting) throw new Error('Posting not found');

  const stage =
    (await db.stage.findFirst({
      where: { orgId: org.id, type: 'APPLICANT' },
      orderBy: { order: 'asc' },
    })) ??
    (await db.stage.findFirst({ where: { orgId: org.id }, orderBy: { order: 'asc' } }));
  if (!stage) throw new Error('Organization has no pipeline stages');

  const email = input.email.toLowerCase().trim();
  const links = input.linkedin?.trim() ? [input.linkedin.trim()] : [];

  // DTR: one application per person per posting. Checked before the resume is
  // stored so a refused request leaves nothing behind; checked again inside the
  // transaction for two requests arriving together.
  const appliedAlready = async (client: Pick<typeof db, 'contact' | 'opportunity'>) => {
    const person = await client.contact.findFirst({
      where: { orgId: org.id, emails: { has: email } },
      select: { id: true },
    });
    if (!person) return false;
    return (await client.opportunity.count({ where: { orgId: org.id, contactId: person.id, postingId: posting.id } })) > 0;
  };
  if (await appliedAlready(db)) throw new AlreadyAppliedError();

  // DTR: read + store through the shared steps (src/server/resume-upload.ts),
  // before the transaction. Throws EncryptedDocumentError.
  const resume = input.resume ? await storeResume(org.id, input.resume, 'apply') : null;
  const signals = resume?.signals ?? null;
  const resumeFileId = resume?.fileId ?? null;
  const resumeText = resume?.extracted.text ?? null;

  const save = () => db.$transaction(async (tx) => {
    if (await appliedAlready(tx)) throw new AlreadyAppliedError();
    let contact = await tx.contact.findFirst({
      where: { orgId: org.id, emails: { has: email } },
    });
    if (!contact) {
      contact = await tx.contact.create({
        data: {
          orgId: org.id,
          name: capName(input.name.trim()),
          location: input.location?.trim() || null,
          // Only the typed address: emails are the key for dedupe and the
          // status portal, and a resume lists other people's (references).
          emails: [email],
          links: uniqueLinks([...links, ...(signals?.links ?? [])]),
          // New contact: save the typed number. The resume's numbers are used only if none was typed.
          phones: input.phone ? [input.phone] : (signals?.phones ?? []),
          resumeFileId,
          resumeText,
        },
      });
      await emitEvent(tx, {
        orgId: org.id,
        actorType: 'candidate',
        verb: 'contact.created',
        subjectType: 'contact',
        subjectId: contact.id,
        payload: { name: contact.name },
      });
    } else if (input.phone) {
      // The latest typed number goes first (it is the one shown); older ones stay.
      const others = contact.phones.filter((p) => p.replace(/[^\d+]/g, '') !== input.phone);
      await tx.contact.update({ where: { id: contact.id }, data: { phones: [input.phone, ...others].slice(0, 10) } });
    }

    const opportunity = await tx.opportunity.create({
      data: {
        orgId: org.id,
        contactId: contact.id,
        postingId: posting.id,
        stageId: stage.id,
        origin: 'APPLIED',
        source: input.utm?.source?.trim() || 'careers site',
        customFields: {
          ...(input.coverNote?.trim() ? { coverNote: input.coverNote.trim() } : {}),
          ...(input.utm && (input.utm.source || input.utm.medium || input.utm.campaign)
            ? { utm: { source: input.utm.source, medium: input.utm.medium, campaign: input.utm.campaign } }
            : {}),
        },
      },
    });
    await tx.stageTransition.create({
      data: { opportunityId: opportunity.id, toStageId: stage.id },
    });
    // Consent to process the application itself (GDPR basis, auditable)
    await tx.consentRecord.create({
      data: { orgId: org.id, contactId: contact.id, purpose: 'APPLICATION' },
    });
    if (input.networkOptIn && org.talentNetworkEnabled) {
      const existing = await tx.consentRecord.findFirst({
        where: {
          orgId: org.id,
          contactId: contact.id,
          purpose: 'NETWORK_DISCOVERY',
          withdrawnAt: null,
        },
      });
      if (!existing) {
        await tx.consentRecord.create({
          data: { orgId: org.id, contactId: contact.id, purpose: 'NETWORK_DISCOVERY' },
        });
        await emitEvent(tx, {
          orgId: org.id,
          actorType: 'candidate',
          verb: 'consent.granted',
          subjectType: 'contact',
          subjectId: contact.id,
          payload: { purpose: 'NETWORK_DISCOVERY' },
        });
      }
    }
    // Profile storage choice: latest application wins. Granted keeps the
    // profile for future applications; declined flags it for anonymization
    // once every process ends (enforced by the retention cron).
    const activeStorage = await tx.consentRecord.findFirst({
      where: { orgId: org.id, contactId: contact.id, purpose: 'PROFILE_STORAGE', withdrawnAt: null },
    });
    if (input.storeProfile) {
      if (!activeStorage) {
        await tx.consentRecord.create({
          data: { orgId: org.id, contactId: contact.id, purpose: 'PROFILE_STORAGE' },
        });
      }
    } else {
      if (activeStorage) {
        await tx.consentRecord.updateMany({
          where: { orgId: org.id, contactId: contact.id, purpose: 'PROFILE_STORAGE', withdrawnAt: null },
          data: { withdrawnAt: new Date() },
        });
      } else {
        // Explicit refusal marker so the retention cron can tell "declined"
        // apart from "never asked" (pre-feature applications).
        await tx.consentRecord.create({
          data: {
            orgId: org.id,
            contactId: contact.id,
            purpose: 'PROFILE_STORAGE',
            withdrawnAt: new Date(),
          },
        });
      }
    }

    await emitEvent(tx, {
      orgId: org.id,
      actorType: 'candidate',
      verb: 'application.received',
      subjectType: 'opportunity',
      subjectId: opportunity.id,
      payload: { contactName: contact.name, postingTitle: posting.title, stageName: stage.name },
    });
    // DTR: a re-application with a fresh resume replaces the contact's current one
    if (resume) await attachResume(tx, contact, resume, org);
    return { ...opportunity, contactName: contact.name, contactId: contact.id };
  });

  // DTR: a failed application must not leave a resume that belongs to nobody,
  // which anonymization would never reach
  let opportunity: Awaited<ReturnType<typeof save>>;
  try {
    opportunity = await save();
  } catch (err) {
    if (resume) await discardResume(resume);
    throw err;
  }
  invalidatePipelineCounts(org.id);
  invalidateContactCounts(org.id);

  // EEO self-ID: written OUTSIDE the application transaction and without any
  // contact/opportunity id — the segregation is structural, not access-based.
  if (org.collectEeo && input.eeo) {
    const clean = (v?: string) => (v && v.length <= 80 ? v : 'declined');
    await db.eeoResponse.create({
      data: {
        orgId: org.id,
        postingId: posting.id,
        gender: clean(input.eeo.gender),
        race: clean(input.eeo.race),
        veteran: clean(input.eeo.veteran),
        disability: clean(input.eeo.disability),
      },
    });
  }

  // Automated confirmation email (org setting; template seeded at signup)
  if (org.autoConfirmTemplateId) {
    const template = await db.emailTemplate.findFirst({
      where: { id: org.autoConfirmTemplateId, orgId: org.id },
    });
    if (template) {
      await sendEmail({
        orgId: org.id,
        contactId: opportunity.contactId,
        opportunityId: opportunity.id,
        templateId: template.id,
        toEmail: email,
        subject: template.subject,
        body: template.body,
        vars: {
          candidate_name: opportunity.contactName,
          first_name: opportunity.contactName.split(' ')[0] ?? opportunity.contactName,
          job_title: posting.title,
          company_name: org.name,
        },
      });
    }
  }

  return opportunity;
}
