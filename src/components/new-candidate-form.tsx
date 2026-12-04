'use client';

import { startTransition, useActionState, useRef, useState } from 'react';
import { createCandidateAction, type CandidateFormState } from '@/app/(app)/actions';
import { Field, btnGhost, btnPrimary, btnTonal, inputClass, noAutofill } from '@/components/form-controls';
import { FormSelect } from '@/components/form-select';
import { TextSwap } from '@/components/ui/motion';
// DTR: resume upload
import { RESUME_ACCEPT } from '@/lib/resume-accept';
import { MAX_RESUME_BYTES } from '@/server/resume';

export function NewCandidateForm({
  stages,
  postings,
}: {
  stages: { id: string; name: string }[];
  postings: { id: string; title: string }[];
}) {
  const [state, formAction, pending] = useActionState<CandidateFormState, FormData>(
    createCandidateAction,
    undefined,
  );

  // DTR: resume upload state
  const formRef = useRef<HTMLFormElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [hasResume, setHasResume] = useState(false);
  const [fileProblem, setFileProblem] = useState<string | null>(null); // seen before sending
  // The answer the recruiter has moved on from: cancelled, or the email or file changed since
  const [dismissed, setDismissed] = useState<CandidateFormState>(undefined);
  const replace = !pending && state !== dismissed ? state?.replace : undefined;
  const error = state !== dismissed ? state?.error : undefined;

  // DTR: submitted by hand because a plain form action resets the fields when it
  // returns, which would wipe what was typed whenever there is an error.
  const submit = (replaceResumeId?: string) => {
    const form = formRef.current;
    if (!form || pending || fileProblem || !form.reportValidity()) return;
    const data = new FormData(form);
    if (replaceResumeId) data.set('replaceResumeId', replaceResumeId);
    startTransition(() => formAction(data));
  };

  const pickResume = () => {
    const file = fileRef.current?.files?.[0];
    setHasResume(Boolean(file));
    // Refused here: a much larger file would exceed the Server Action body limit,
    // and the server can't tell a chosen empty file from no file at all.
    setFileProblem(!file ? null : !file.size ? 'That file is empty.' : file.size > MAX_RESUME_BYTES ? 'Resume must be under 5 MB.' : null);
    setDismissed(state);
  };

  // DTR: keeping the current resume means sending none
  const cancelReplace = () => {
    if (fileRef.current) fileRef.current.value = '';
    pickResume();
  };

  return (
    <form
      ref={formRef}
      action={formAction}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex flex-col gap-4"
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="Full name">
          <input {...noAutofill} name="name" required placeholder="Dana Reyes" className={inputClass} />
        </Field>
        <Field label="Email">
          {/* DTR: required only with a resume */}
          <input
            {...noAutofill}
            name="email"
            type="email"
            required={hasResume}
            onChange={() => setDismissed(state)}
            placeholder="dana@example.com"
            className={inputClass}
          />
        </Field>
        <Field label="Headline">
          <input {...noAutofill} name="headline" placeholder="Senior Product Designer" className={inputClass} />
        </Field>
        <Field label="Location">
          <input {...noAutofill} name="location" placeholder="Brooklyn, NY" className={inputClass} />
        </Field>
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Field label="Posting">
          <FormSelect
            name="postingId"
            options={[
              { value: '', label: 'General (no posting)' },
              ...postings.map((p) => ({ value: p.id, label: p.title })),
            ]}
          />
        </Field>
        <Field label="Stage">
          <FormSelect
            name="stageId"
            defaultValue={stages[0]?.id}
            options={stages.map((s) => ({ value: s.id, label: s.name }))}
          />
        </Field>
        <Field label="Origin">
          <FormSelect
            name="origin"
            defaultValue="SOURCED"
            options={[
              { value: 'SOURCED', label: 'Sourced' },
              { value: 'APPLIED', label: 'Applied' },
              { value: 'REFERRED', label: 'Referred' },
              { value: 'AGENCY', label: 'Agency' },
              { value: 'INTERNAL', label: 'Internal' },
              { value: 'UNIVERSITY', label: 'University' },
            ]}
          />
        </Field>
        <Field label="Source">
          <input {...noAutofill} name="source" placeholder="linkedin, referral name…" className={inputClass} />
        </Field>
      </div>

      {/* DTR: optional resume upload */}
      <Field label="Resume (optional: PDF, Word, ODT, RTF or TXT, max 5 MB)" hint="Adding a resume makes the email required.">
        <input
          ref={fileRef}
          name="resume"
          type="file"
          accept={RESUME_ACCEPT}
          onChange={pickResume}
          className="text-sm text-ink-2 file:mr-3 file:h-8 file:cursor-pointer file:rounded-full file:border-0 file:bg-muted file:px-3 file:text-sm file:font-medium file:text-ink file:transition-colors hover:file:bg-recessed"
        />
      </Field>

      {fileProblem || error ? (
        <p role="alert" className="rounded-field bg-critical/10 px-3 py-2 text-sm text-critical">
          {fileProblem ?? error}
        </p>
      ) : null}

      {/* DTR: confirm before replacing a resume. Buttons are type="button", so Enter never confirms. */}
      {replace ? (
        <div role="alert" className="rounded-card bg-caution/10 p-4">
          <p className="text-sm text-ink">
            {replace.contactName} already has a resume. Replace it with this one? Nothing has been saved yet.
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => submit(replace.resumeFileId)} className={btnTonal}>
              Replace resume and add
            </button>
            <button type="button" onClick={cancelReplace} className={btnGhost}>
              Cancel and remove file
            </button>
          </div>
        </div>
      ) : null}

      <div className="flex justify-end">
        <button type="submit" disabled={pending || Boolean(fileProblem)} className={btnPrimary}>
          <TextSwap>{pending ? 'Adding…' : 'Add candidate'}</TextSwap>
        </button>
      </div>
    </form>
  );
}
