# Public API & Webhooks Design

**Status:** v1 is live — reads (`/api/v1`: postings, opportunities, contacts, stages, events), writes (create opportunities/postings, stage moves, archive/unarchive, publish), and signed webhooks (HMAC `X-Source-Signature`, at-least-once, per-endpoint ordering, managed in Settings). Scopes and OAuth are next.

The API is a first-class product: everything the web app can do is available via documented REST endpoints. We deliberately mirror the *shape* of Lever's API v1 (resources, naming, expand/include patterns) so migration tooling and mental models transfer — without copying it verbatim.

## Conventions

- Base path: `/api/v1` (versioned; additive changes only within a version).
- Auth: `Authorization: Bearer <api-key>` (org-scoped keys with scopes) or OAuth 2.0 access tokens for third-party apps. Session cookies for the first-party web app hit the same endpoints.
- JSON bodies; `snake_case` fields; RFC 3339 timestamps in UTC; IDs are UUIDv7.
- Cursor pagination: `?limit=50&cursor=...` → `{ data: [...], next_cursor, has_more }`.
- Expansion: `?expand=contact,posting` inlines related objects (bounded whitelist per endpoint).
- Errors: RFC 9457 problem+json with stable `code` strings.
- Rate limits per key with standard `RateLimit-*` headers.
- Full OpenAPI 3.1 spec generated from code; published docs + generated TS SDK (`packages/sdk`, MIT).

## Resource map (Lever parity)

| Resource | Endpoints (summary) | Lever analog |
|---|---|---|
| `contacts` | CRUD, merge, `GET /contacts/:id/opportunities` | Contacts |
| `opportunities` | CRUD, `POST :id/stage`, `POST :id/archive`, `POST :id/unarchive`, notes/tags/followers subresources | Opportunities |
| `postings` | CRUD, `POST :id/publish`, apply-form subresource | Postings |
| `requisitions` | CRUD, approval actions | Requisitions |
| `interviews` | CRUD, `POST :id/cancel`, panel subresource | Interviews/Panels |
| `feedback` | List/create submissions, form-definition endpoints | Feedback |
| `offers` | CRUD, approval actions, `POST :id/send`, document download | Offers |
| `users` | CRUD, deactivate | Users |
| `stages`, `archive_reasons`, `sources`, `tags` | List/config | Same |
| `files` | Upload (multipart), download via signed URL | Files/Resumes |
| `notes`, `tasks`, `referrals` | CRUD | Same |
| `events` | `GET /events?since=...` — the audit/activity stream | (beyond Lever) |
| `webhooks` | Endpoint CRUD + delivery log | Webhooks settings |

### Public APIs

No API key. `<org>` = organization slug (the `acme` in `/careers/acme`), `<job>` = job slug (unique in the org, never changes).

| Endpoint | Notes |
|---|---|
| `GET /api/careers/<org>/postings` | Published jobs with description, plus the `apply` form settings. CORS open, cached 5 min. No single-job endpoint: use this list. |
| `POST /api/careers/<org>/postings/<job>/apply` | Takes an application (multipart: answers + resume). Server-to-server: needs `X-Apply-Secret`, no CORS, rate limited. |
| `GET /api/careers/<org>/feed.xml` | The same jobs as an XML feed for job-board aggregators. |
| `/careers/<org>/status` (page) | Candidate enters their email and gets a link to `/portal/<token>` (their application status, valid 14 days). Stays on the ATS. |

### Apply API details (company website)

A company that draws its own job pages (and keeps its own design) uses two endpoints. The hosted
careers pages keep working beside them until `HOSTED_APPLY=0` is set.

```mermaid
sequenceDiagram
  participant C as Candidate browser
  participant W as Company website (server)
  participant A as ATS
  W->>A: GET /api/careers/org/postings (cached 5 min)
  A-->>W: jobs with description + apply settings
  C->>W: opens /careers/job-slug, fills the form
  C->>W: submits (captcha token)
  W->>W: verifies the captcha, sets X-Apply-Secret
  W->>A: POST /api/careers/org/postings/job-slug/apply (multipart)
  A->>A: same checks and saving as the hosted form
  A-->>W: 201 received, or 4xx with an error code
  W-->>C: its own thank-you or error page
```

**`GET /api/careers/<org>/postings`**: public, CORS-open, cached 5 minutes. Published postings only: a job
that is closed, draft or internal drops out, so the website treats a slug that is not in the list as gone.

```jsonc
{
  "organization": { "name": "…", "slug": "…" },
  "apply": {                                   // what the website's form should offer
    "collect_eeo": true,                       // show the voluntary EEO questions
    "network_opt_in": false,                   // show the talent-network checkbox
    "resume_max_bytes": 5242880,
    "resume_extensions": [".pdf", ".doc", ".docx", ".odt", ".rtf", ".txt"]
  },
  "postings": [{
    "id": "…", "title": "…", "slug": "platform-engineer",   // the slug never changes, and is unique in the org
    "department": null, "hiring_for": null, "location": "…",
    "workplace_type": "onsite|hybrid|remote", "commitment": "full_time|part_time|contract|internship",
    "salary_min": null, "salary_max": null, "salary_currency": null, "tags": [],
    "description": "…plain text, line breaks kept…",
    "published_at": "…", "updated_at": "…",
    "url": "/careers/<org>/<slug>"            // the hosted page; a website normally ignores it
  }]
}
```

**`POST /api/careers/<org>/postings/<slug>/apply`**: call it from the website's **server**, never the browser:

| | |
|---|---|
| Header `X-Apply-Secret` | required: the same value as the ATS setting `CAREERS_APPLY_SECRET` (setting = where the value is stored, header = how it is sent). Keep it in a server-only setting (never `NEXT_PUBLIC_`). Without it, or while the ATS has none, every request is `401`. |
| Header `X-Applicant-IP` | optional: the visitor's address, so the per-address limit counts the visitor and not the website's server |
| Body | `multipart/form-data` |
| Fields | see the table below |
| CORS | none, on purpose |

Form fields (the organization and job come from the URL, not the body; any other field is ignored):

| Field | Required | Description |
|---|---|---|
| `name` | yes | The candidate's full name. Empty gives `422 missing_fields`. |
| `email` | yes | The candidate's email. The contact is found or created by it. Not an address gives `422 invalid_email`. |
| `phone` | no | `+`, country code and number, 7 to 15 digits with no spaces (E.164), for example `+61444555666`. Drop the leading zero. Anything else gives `422 invalid_phone`. Only the format is checked. When the person already exists from another job, the latest number sent is listed first on the contact and earlier ones are kept. A repeat application to the same job (`409 already_applied`) changes nothing, the phone number included. |
| `location` | no | Where the candidate is based. Free text. |
| `linkedin` | no | The candidate's LinkedIn profile URL. Free text. |
| `coverNote` | no | A note from the candidate. Free text. |
| `resume` | no | The CV, as a file: `.pdf`, `.doc`, `.docx`, `.odt`, `.rtf` or `.txt`, up to 5 MB. Stored and read by the ATS. |
| `storeProfile` | no | `on`, `true` or `1`: the candidate agrees to keep their profile on file for future applications. Without it, everything they submit is erased once the process ends. |
| `networkOptIn` | no | `on`, `true` or `1`: the candidate agrees to be discoverable by other employers. Only offer it when `apply.network_opt_in` is true. |
| `utm_source` | no | Where the candidate came from (for example `linkedin`). Stored as the application's source. |
| `utm_medium` | no | The kind of link they came through (for example `social`). Stored with the source. |
| `utm_campaign` | no | The campaign name. Stored with the source. |
| `eeo_gender` | no | EEO (Equal Employment Opportunity): voluntary, anonymous self-identification questions used for diversity reporting; they never affect the application. Values: `Female`, `Male`, `Non-binary`, or `declined`. |
| `eeo_race` | no | EEO, as above. Values: `American Indian or Alaska Native`, `Asian`, `Black or African American`, `Hispanic or Latino`, `Native Hawaiian or Other Pacific Islander`, `White`, `Two or more races`, or `declined`. |
| `eeo_veteran` | no | EEO, as above. Values: `Protected veteran`, `Not a protected veteran`, or `declined`. |
| `eeo_disability` | no | EEO, as above. Values: `Yes, I have a disability`, `No, I do not have a disability`, or `declined`. |

About the four `eeo_*` fields: they are read only when `apply.collect_eeo` is true and the request includes `eeo_gender` (send all four together). Each one defaults to `declined`. The values are not checked against the list: any text up to 80 characters is stored, anything longer becomes `declined`, so send the hosted form's wording to keep reports consistent. The answers go into a separate table with only the organization and job, never the candidate or application.

It does exactly what the hosted form does (contact found or created by email, a new application in the first
applicant stage, consents, source, EEO row, resume stored and read, confirmation email). Success is
`201 {"data":{"status":"received"}}`. A failure is `{"error":{"code","message"}}`; the `message` is the wording the hosted
form shows, so a website can show it as it is:

| Status | `code` | When |
|---|---|---|
| 401 | `unauthorized` | the secret is missing, wrong, or not set on the ATS |
| 404 | `posting_not_found` | unknown organization or job, or the job is closed, draft or internal ("This position is no longer accepting applications.") |
| 404 | `sample_board` | a sample job board |
| 409 | `already_applied` | this email already has an application for this job; nothing is saved or changed ("You have already applied for this position.") |
| 422 | `missing_fields` | name or email empty |
| 422 | `invalid_email` | not an email address |
| 422 | `resume_too_large` | over 5 MB |
| 422 | `resume_encrypted` | a password-protected file |
| 422 | `resume_web_page` | a web page saved as .doc |
| 422 | `resume_unsupported` | not a PDF, Word, ODT, RTF or text file |
| 422 | `invalid_request` | the body is not a multipart form |
| 429 | `rate_limited` | too many; `Retry-After` says when to try again |
| 500 | `failed` | anything else; nothing was saved |

Limits (counted in memory per server process, so a restart resets them): 5 applications per email per hour,
30 per `X-Applicant-IP` per hour, and 120 in any 10 minutes overall. Applying again with the same email opens a
second application on the same contact, as on the hosted form.

The consent records the ATS writes depend on what the candidate was shown, so the website's form must use the
hosted form's wording (`src/components/apply-form.tsx`):

- `storeProfile` (ticked by default): "Save my profile to make future applications faster. Your details and
  resume stay on file so applying to other roles here is one click. Uncheck it and everything you submit is
  erased automatically once this process ends."
- `networkOptIn` (only when `apply.network_opt_in`, unticked): "Make my profile discoverable by other employers
  hiring on Source. Optional — does not affect this application. Only the details you submit here are shared,
  never interview notes or feedback. You can withdraw at any time from your application status page."
- EEO (only when `apply.collect_eeo`): "Voluntary self-identification (EEO). Entirely optional and never shown
  alongside your application — responses are stored separately with no link to your profile and reported only
  in aggregate. Answering (or declining) has no effect on your application." Four selects, each defaulting to
  `declined`: `eeo_gender` (Female, Male, Non-binary), `eeo_race` (American Indian or Alaska Native, Asian, Black
  or African American, Hispanic or Latino, Native Hawaiian or Other Pacific Islander, White, Two or more races),
  `eeo_veteran` (Protected veteran, Not a protected veteran), `eeo_disability` (Yes, I have a disability; No, I do
  not have a disability).

Settings on the ATS (`config.env`, then `azure.sh`, `vm.env`, `setup-vm.sh`):

| Setting | Effect |
|---|---|
| `CAREERS_APPLY_SECRET` | turns the apply API on; `azure.sh` generates it into `config.env` (`=auto`) and copies it to `vm.env`; give the same value to the website's server |
| `WEBSITE_URL` | the website's address only, e.g. `https://dreamturnsreality.com` (no path, no trailing slash; `/careers` is added for you). The hosted job list goes to `<site>/careers` and a job page to `<site>/careers/<slug>`, with `301` (any query string is kept). The container defaults it to `https://dreamturnsreality.com`, which only sets where the closed hosted form points; the redirect itself needs it set in `config.env`. |
| `HOSTED_APPLY=0` | the hosted apply form is hidden and its server action refuses, wherever it is posted from |

## Example shapes

```jsonc
// GET /api/v1/opportunities/:id?expand=contact
{
  "id": "0197a3…",
  "contact": { "id": "0197a1…", "name": "Dana Reyes", "emails": ["dana@…"] },
  "posting_id": "01979f…",
  "stage_id": "stage_phone_screen",
  "status": "active",
  "origin": "applied",
  "source": "linkedin",
  "owner_id": "user_…",
  "tags": ["senior", "referral-bonus"],
  "custom_fields": { "visa_status": "citizen" },
  "created_at": "2026-07-01T18:03:22Z",
  "stage_changed_at": "2026-07-06T09:15:00Z"
}
```

```
POST /api/v1/opportunities/:id/stage        { "stage_id": "stage_onsite" }
POST /api/v1/opportunities/:id/archive      { "archive_reason_id": "…", "send_rejection_template_id": "…" }
```

## API key scopes

`read:candidates write:candidates read:postings write:postings read:interviews write:interviews read:offers write:offers read:analytics admin:org webhooks:manage` — least-privilege keys per integration; confidential postings require an extra `confidential` scope.

## Webhooks

- **Events** (initial set): `contact.created`, `opportunity.created`, `opportunity.stage_changed`, `opportunity.archived`, `opportunity.hired`, `application.received`, `interview.scheduled`, `interview.canceled`, `feedback.submitted`, `offer.created`, `offer.signed`, `posting.published`, `contact.anonymized`.
- **Delivery**: JSON POST, `X-Source-Signature: t=<ts>, v1=<hmac-sha256>` (timestamped to block replay), at-least-once, exponential backoff (1m→1h, 24h max), auto-disable after sustained failure with admin notification, delivery log with redelivery button.
- **Payload**: envelope `{ id, type, occurred_at, org_id, data: { <resource snapshot> } }` — snapshot included (Lever-style thin payloads considered; snapshots chosen to reduce read-back traffic; sensitive fields excluded by default).

## Non-goals for v1

- GraphQL (may come later; REST + expand covers the 90% case).
- Per-field ACL granularity in API responses beyond role + confidential flags.

## Appendix: using the public APIs on a company website

- Jobs: call `GET /api/careers/<org>/postings` from your server and cache it; build the list and job pages from it. A slug not in the list is gone (404).
- Secret: the ATS owner gives you one value, the ATS's `CAREERS_APPLY_SECRET`. Store it in a server-only setting on the website (any name you like, e.g. `ATS_APPLY_SECRET`; never `NEXT_PUBLIC_`).
- Apply: post the form from your **server** to `.../postings/<job>/apply` with the header `X-Apply-Secret: <that value>` (and `X-Applicant-IP` = the visitor's address). Never call it from the browser. Missing or wrong value: `401`.
- Show the API's `error.message` as it is. `201` = received. On `429`, wait `Retry-After`.
- Use the consent and EEO wording in "Apply API details", and honour `apply`: EEO questions only if `apply.collect_eeo`, the network checkbox only if `apply.network_opt_in`, and enforce `resume_max_bytes` and `resume_extensions`.
- Status: link the thank-you page and the footer to `https://<ats-host>/careers/<org>/status`. The apply API and its confirmation email do not give the candidate that link.
- Do not redirect or proxy `/portal/…`, `/schedule/…` or `/offer/…`: they stay on the ATS.
