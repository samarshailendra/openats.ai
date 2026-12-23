/**
 * DTR: added by DTR. The apply form's checks and submission, shared by the
 * hosted careers form (applyAction in src/app/careers/actions.ts) and the
 * public apply API (/api/careers/[org]/postings/[posting]/apply), so a rule
 * added for one reaches the other. The two only differ in how they answer:
 * the form redirects, the API returns JSON. The checks and their order are
 * the ones applyAction always made. The one difference: an application for a posting
 * that is no longer published (a tab left open) now says so, where it used to give
 * the generic "something went wrong".
 */
import { isSampleSlug } from '@/server/sample-boards';
import { AlreadyAppliedError, submitApplication } from '@/server/applications';
import { readResumeFile, type ResumeProblem } from '@/server/resume-upload';
import { EncryptedDocumentError } from '@/server/text/types';

/** Why an application was not taken. Stable: the apply API returns these as `error.code`. */
export type ApplyErrorCode =
  | 'sample_board'
  | 'missing_fields'
  | 'invalid_email'
  | 'invalid_phone'
  | 'resume_too_large'
  | 'resume_encrypted'
  | 'resume_web_page'
  | 'resume_unsupported'
  | 'posting_not_found'
  | 'already_applied'
  | 'failed';

const PASSWORD_PROTECTED = 'That file is password-protected. Remove the password and try again.';

/** The applicant-facing wording for each reason, as the hosted form has always shown it. */
export const APPLY_ERROR_MESSAGES: Record<ApplyErrorCode, string> = {
  sample_board: 'This is a sample job board; applying is off.',
  missing_fields: 'Name and email are required.',
  invalid_email: 'Enter a valid email address.',
  invalid_phone: 'Enter a valid phone number, including the country code.',
  resume_too_large: 'Resume must be under 5 MB.',
  resume_encrypted: PASSWORD_PROTECTED,
  resume_web_page:
    'That file is a web page, not a document. Open it in Word, save it as a PDF or .docx, and upload that.',
  resume_unsupported: 'Upload your resume as a PDF, Word (.doc or .docx), OpenDocument (.odt), RTF or plain-text file.',
  posting_not_found: 'This position is no longer accepting applications.',
  already_applied: 'You have already applied for this position.',
  failed: 'Something went wrong submitting your application. Please try again.',
};

const RESUME_PROBLEM_CODES: Record<ResumeProblem, ApplyErrorCode> = {
  too_large: 'resume_too_large',
  encrypted: 'resume_encrypted',
  web_page: 'resume_web_page',
  unsupported: 'resume_unsupported',
};

export type ApplyResult =
  | { ok: true; hasResume: boolean }
  | { ok: false; code: ApplyErrorCode; message: string };

const fail = (code: ApplyErrorCode): ApplyResult => ({ ok: false, code, message: APPLY_ERROR_MESSAGES[code] });

/** A checkbox: the browser sends "on"; API callers may send "true" or "1". */
const flag = (v: FormDataEntryValue | null) => v === 'on' || v === 'true' || v === '1';

/** The text of a field, trimmed; undefined when empty. */
const text = (formData: FormData, name: string) => String(formData.get(name) ?? '').trim() || undefined;

/** The applicant's email as typed (trimmed), for callers that rate-limit by address. */
export function applicantEmail(formData: FormData): string {
  return String(formData.get('email') ?? '').trim();
}

/**
 * Check the form and take the application. Never throws: every outcome is an
 * ApplyResult. The caller starts resume parsing after it has answered the
 * applicant (kickParseAfterResponse), when `hasResume` is true.
 */
export async function processApplication(
  formData: FormData,
  target: { orgSlug: string; postingSlug: string },
): Promise<ApplyResult> {
  const { orgSlug, postingSlug } = target;
  const name = String(formData.get('name') ?? '').trim();
  const email = applicantEmail(formData);

  if (isSampleSlug(orgSlug)) return fail('sample_board');
  if (!name || !email) return fail('missing_fields');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail('invalid_email');
  const phone = text(formData, 'phone');
  // Format only (E.164): the website checks it against the country.
  if (phone && !/^\+[1-9]\d{6,14}$/.test(phone)) return fail('invalid_phone');

  let resume: { data: Buffer; filename: string } | undefined;
  const file = formData.get('resume');
  if (file instanceof File && file.size > 0) {
    const read = await readResumeFile(file);
    if ('problem' in read) return fail(RESUME_PROBLEM_CODES[read.problem]);
    resume = read.resume;
  }

  try {
    await submitApplication({
      orgSlug,
      postingSlug,
      name,
      email,
      phone,
      location: text(formData, 'location'),
      linkedin: text(formData, 'linkedin'),
      coverNote: text(formData, 'coverNote'),
      networkOptIn: flag(formData.get('networkOptIn')),
      storeProfile: flag(formData.get('storeProfile')),
      resume,
      utm: {
        source: text(formData, 'utm_source'),
        medium: text(formData, 'utm_medium'),
        campaign: text(formData, 'utm_campaign'),
      },
      eeo: formData.has('eeo_gender')
        ? {
            gender: String(formData.get('eeo_gender') ?? 'declined'),
            race: String(formData.get('eeo_race') ?? 'declined'),
            veteran: String(formData.get('eeo_veteran') ?? 'declined'),
            disability: String(formData.get('eeo_disability') ?? 'declined'),
          }
        : undefined,
    });
  } catch (err) {
    if (err instanceof EncryptedDocumentError) return fail('resume_encrypted');
    if (err instanceof AlreadyAppliedError) return fail('already_applied');
    // submitApplication throws plain errors for an unknown organization or a posting that is not PUBLISHED.
    if (err instanceof Error && (err.message === 'Posting not found' || err.message === 'Organization not found')) {
      return fail('posting_not_found');
    }
    // Only the kind of error: a database message can carry the applicant's own values.
    console.error(`[apply] unexpected failure: ${err instanceof Error ? err.name : typeof err}`, (err as { code?: string })?.code ?? '');
    return fail('failed');
  }

  return { ok: true, hasResume: Boolean(resume) };
}
