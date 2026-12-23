# Known issues

## An application does not record which resume it was sent with

**Status:** open, to be fixed when we need it.

A resume belongs to the contact, not the application. `Contact.resumeFileId` and `Contact.resumeText` hold the latest one. Older files stay in `StoredFile`, but nothing says which application each came with. So when a candidate applies to another job with a new resume, their earlier applications appear to have the new one too.

Applications received before the fix will stay unrecorded. Do not guess from upload times.

### Fix

- Add an optional `Opportunity.resumeFileId` pointing to `StoredFile.id` (`onDelete: SetNull`, indexed), with a migration.
- Set it when the application is created: `src/server/applications.ts`, and `src/server/opportunities.ts` (recruiter adds a candidate with a resume).

The column only records the file. Each place below still needs its own change.

### What else to update

| Where | Today | Should |
|---|---|---|
| **AI evaluation** (`src/server/ai.ts`) | Scores with the latest resume | **Always score with the resume sent with that application.** Text is kept only for the latest resume, so older files need their text read again or stored |
| Candidate profile (`src/components/candidate-profile.tsx`) | Shows the latest | Show the application's resume |
| Interview page (`src/app/(app)/interviews/[id]/page.tsx`) | Shows the latest | Show the application's resume |
| Shared candidate view (`src/components/candidate-presentation.tsx`) | Shows the latest, including to clients | Show the application's resume |
| AI search (`src/server/ai.ts`) | Searches the latest only | Can stay as is |

Merging contacts, erasing a candidate and the data-access export need no change.

### Later: candidate logins

If candidates can pick an earlier resume when applying, the backend must check that the file belongs to them and is a resume, not another attachment.
