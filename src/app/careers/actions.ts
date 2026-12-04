'use server';

import { redirect } from 'next/navigation';
import { isSampleSlug } from '@/server/sample-boards';
import { headers } from 'next/headers';
import { submitApplication } from '@/server/applications';
// DTR: file checks and the parse kick are shared with the Add candidate form
import { kickParseAfterResponse, readResumeFile, type ResumeProblem } from '@/server/resume-upload';
import { requestPortalLink } from '@/server/portal';
import { EncryptedDocumentError } from '@/server/text/types';

export type ApplyFormState = { error?: string } | undefined;

const PASSWORD_PROTECTED = 'That file is password-protected. Remove the password and try again.';

// DTR: the applicant-facing wording for each reason a file is turned away
const RESUME_PROBLEMS: Record<ResumeProblem, string> = {
  too_large: 'Resume must be under 5 MB.',
  encrypted: PASSWORD_PROTECTED,
  web_page: 'That file is a web page, not a document. Open it in Word, save it as a PDF or .docx, and upload that.',
  unsupported: 'Upload your resume as a PDF, Word (.doc or .docx), OpenDocument (.odt), RTF or plain-text file.',
};

export async function applyAction(_prev: ApplyFormState, formData: FormData): Promise<ApplyFormState> {
  const orgSlug = String(formData.get('orgSlug') ?? '');
  const postingSlug = String(formData.get('postingSlug') ?? '');
  const name = String(formData.get('name') ?? '').trim();
  const email = String(formData.get('email') ?? '').trim();

  if (isSampleSlug(orgSlug)) return { error: 'This is a sample job board; applying is off.' };
  if (!name || !email) return { error: 'Name and email are required.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Enter a valid email address.' };

  let resume: { data: Buffer; filename: string } | undefined;
  const file = formData.get('resume');
  if (file instanceof File && file.size > 0) {
    // DTR: checks moved to src/server/resume-upload.ts, unchanged
    const read = await readResumeFile(file);
    if ('problem' in read) return { error: RESUME_PROBLEMS[read.problem] };
    resume = read.resume;
  }

  try {
    await submitApplication({
      orgSlug,
      postingSlug,
      name,
      email,
      location: String(formData.get('location') ?? '').trim() || undefined,
      linkedin: String(formData.get('linkedin') ?? '').trim() || undefined,
      coverNote: String(formData.get('coverNote') ?? '').trim() || undefined,
      networkOptIn: formData.get('networkOptIn') === 'on',
      storeProfile: formData.get('storeProfile') === 'on',
      resume,
      utm: {
        source: String(formData.get('utm_source') ?? '').trim() || undefined,
        medium: String(formData.get('utm_medium') ?? '').trim() || undefined,
        campaign: String(formData.get('utm_campaign') ?? '').trim() || undefined,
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
    if (err instanceof EncryptedDocumentError) return { error: PASSWORD_PROTECTED };
    return { error: 'Something went wrong submitting your application. Please try again.' };
  }

  // DTR: read the resume once the applicant has their answer
  if (resume) kickParseAfterResponse();
  redirect(`/careers/${orgSlug}/${postingSlug}?applied=1`);
}

export async function requestPortalLinkAction(
  _prev: ApplyFormState,
  formData: FormData,
): Promise<ApplyFormState> {
  const orgSlug = String(formData.get('orgSlug') ?? '');
  const email = String(formData.get('email') ?? '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Enter a valid email address.' };

  const h = await headers();
  const proto = h.get('x-forwarded-proto') ?? 'http';
  const host = h.get('host') ?? 'localhost:3000';
  await requestPortalLink(orgSlug, email, `${proto}://${host}`);

  redirect(`/careers/${orgSlug}/status?sent=1`);
}
