/**
 * DTR: added by DTR. The steps every uploaded resume goes through, whether the
 * candidate sends it from the careers page (src/server/applications.ts) or a
 * recruiter adds it with a new candidate (src/server/opportunities.ts). The
 * code was moved here from the careers flow so both follow the same rules.
 */
import type { Prisma } from '@prisma/client';
import { after } from 'next/server';
import { db } from '@/lib/db';
import { extractSignals, MAX_RESUME_BYTES } from '@/server/resume';
import { kickResumeParse, parseQueueFields, resumeParsingOn } from '@/server/resume-parse';
import { deleteStoredFileBytes, storeFile } from '@/server/storage';
import { extractText, FORMAT_EXT, FORMAT_MIME, RESUME_UPLOAD_FORMATS, sniffFormat, textFields, type ExtractResult } from '@/server/text';
import { EncryptedDocumentError } from '@/server/text/types';

export type ResumeFile = { data: Buffer; filename: string };

/** Why a file is turned away. Each caller words it for its own reader. */
export type ResumeProblem = 'too_large' | 'encrypted' | 'web_page' | 'unsupported';

/** The checks made on the bytes before anything is stored. */
export async function readResumeFile(file: File): Promise<{ resume: ResumeFile } | { problem: ResumeProblem }> {
  if (file.size > MAX_RESUME_BYTES) return { problem: 'too_large' };
  const data = Buffer.from(await file.arrayBuffer());
  // The bytes decide the type: browsers guess MIME types from the extension, or send none.
  const { format, reason } = sniffFormat(data);
  // Office files show it here; a PDF only once it's opened, in storeResume.
  if (reason === 'encrypted') return { problem: 'encrypted' };
  // Resume builders and Word's "Web Page" export save HTML under a .doc name.
  if (format === 'html') return { problem: 'web_page' };
  if (!format || !RESUME_UPLOAD_FORMATS.includes(format)) return { problem: 'unsupported' };
  return { resume: { data, filename: file.name } };
}

export type StoredResume = {
  fileId: string;
  key: string;
  extracted: ExtractResult;
  /** Links and phones read from the text; null when there is no text. */
  signals: { links: string[]; phones: string[] } | null;
};

/**
 * Read and store a resume. Call it before the transaction (slow I/O stays
 * outside). Extraction never throws: a file it can't read is still stored, and
 * the resume-text cron retries what failed. One that needs a password is
 * turned away before it is stored (EncryptedDocumentError): recruiters
 * couldn't open it either.
 *
 * `beforeStore` runs once the file is known to open, and may throw to stop
 * anything being stored.
 */
export async function storeResume(
  orgId: string,
  input: ResumeFile,
  source: 'apply' | 'manual',
  beforeStore?: () => Promise<void>,
): Promise<StoredResume> {
  const extracted = await extractText({ data: input.data, source, timeoutMs: 5000 });
  if (extracted.status === 'ENCRYPTED') throw new EncryptedDocumentError();
  await beforeStore?.();
  const { format } = extracted;
  const stored = await storeFile({
    orgId,
    filename: format ? withExtension(input.filename, FORMAT_EXT[format]) : input.filename,
    mime: format ? FORMAT_MIME[format] : 'application/octet-stream',
    data: input.data,
  });
  const signals = extracted.text
    ? extractSignals(extracted.text, extracted.links, { targetsInText: extracted.format !== 'pdf' })
    : null;
  return { fileId: stored.id, key: stored.key, extracted, signals };
}

/**
 * Make a stored resume the contact's current one, inside the caller's
 * transaction. Older files stay the contact's, so anonymization still deletes
 * them. `contact` is the row as it was before this resume.
 */
export async function attachResume(
  tx: Prisma.TransactionClient,
  contact: { id: string; resumeFileId: string | null },
  resume: StoredResume,
  org: { id: string; slug: string },
) {
  // The file is theirs (anonymization deletes it with them), and its text
  // status tells the resume-text cron whether another try is worth it.
  await tx.storedFile.update({
    where: { id: resume.fileId },
    data: { contactId: contact.id, ...textFields(resume.extracted, new Date()), ...parseQueueFields(resume.extracted.status, org) },
  });
  // A fresh resume for an existing contact: point them at it
  if (contact.resumeFileId !== resume.fileId) {
    // Resumes stored before files had an owner would be orphaned here,
    // out of reach of anonymization; the one being replaced becomes theirs.
    if (contact.resumeFileId) {
      await tx.storedFile.updateMany({
        where: { id: contact.resumeFileId, contactId: null },
        data: { contactId: contact.id },
      });
    }
    await tx.contact.update({
      where: { id: contact.id },
      data: { resumeFileId: resume.fileId, resumeText: resume.extracted.text },
    });
  }
}

/**
 * Remove a stored resume that never got an owner, because the save that was
 * meant to use it failed. Best effort: the caller's own error matters more, so
 * a failure here is logged and swallowed.
 *
 * The row goes first, and only while it has no owner. A save can report an
 * error after it committed (a dropped connection), and the bytes of a resume
 * someone now owns must stay. The worst case is an unused file left behind.
 */
export async function discardResume(resume: StoredResume): Promise<void> {
  try {
    const { count } = await db.storedFile.deleteMany({ where: { id: resume.fileId, contactId: null } });
    if (count) await deleteStoredFileBytes(resume.key);
  } catch (err) {
    console.error('[resume-upload] could not remove an unused resume', resume.fileId, err);
  }
}

/** Read the resume once the request has its answer (src/server/resume-parse). */
export function kickParseAfterResponse() {
  if (!resumeParsingOn()) return;
  try {
    after(() => kickResumeParse().catch(() => undefined));
  } catch {
    // No request scope to run after: the resume-parse cron picks it up.
  }
}

/** "cv.docx" that is really a PDF is stored as "cv.pdf", so the download opens in the right app. */
function withExtension(filename: string, ext: string): string {
  return (filename.replace(/\.[^.]*$/, '') || 'resume') + ext;
}
