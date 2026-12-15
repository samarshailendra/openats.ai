'use server';

import { redirect } from 'next/navigation';
import { headers } from 'next/headers';
import { processApplication } from '@/server/apply-submission';
import { hostedApplyClosedMessage, hostedApplyEnabled } from '@/lib/hosted-apply';
// DTR: the parse kick is shared with the Add candidate form
import { kickParseAfterResponse } from '@/server/resume-upload';
import { requestPortalLink } from '@/server/portal';

export type ApplyFormState = { error?: string } | undefined;

export async function applyAction(_prev: ApplyFormState, formData: FormData): Promise<ApplyFormState> {
  // DTR: with HOSTED_APPLY=0 the company website takes applications. Checked here, not
  // only where the form is drawn: a server action can be posted from any page.
  if (!hostedApplyEnabled()) return { error: hostedApplyClosedMessage() };

  const orgSlug = String(formData.get('orgSlug') ?? '');
  const postingSlug = String(formData.get('postingSlug') ?? '');

  // DTR: the checks and the submission are shared with the apply API (src/server/apply-submission.ts)
  const result = await processApplication(formData, { orgSlug, postingSlug });
  if (!result.ok) return { error: result.message };

  // DTR: read the resume once the applicant has their answer
  if (result.hasResume) kickParseAfterResponse();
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
