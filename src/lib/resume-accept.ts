/**
 * DTR: added by DTR. The `accept` list for resume file inputs, shared by the
 * careers apply form and the Add candidate form so the two can't drift. It
 * only filters the browser's file picker: the server reads the type from the
 * bytes (src/server/resume-upload.ts).
 */
export const RESUME_ACCEPT =
  '.pdf,.doc,.docx,.odt,.rtf,.txt,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.oasis.opendocument.text,application/rtf,text/rtf,text/plain';
