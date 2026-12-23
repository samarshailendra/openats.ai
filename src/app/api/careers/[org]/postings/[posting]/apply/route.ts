import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { apiError } from '@/lib/api';
import { createRateLimiter } from '@/lib/rate-limit';
import { applicantEmail, processApplication, type ApplyErrorCode } from '@/server/apply-submission';
import { kickParseAfterResponse } from '@/server/resume-upload';

/**
 * DTR: added by DTR. The public apply API for a company website that draws its
 * own job pages (docs/05-api-design.md): the website's SERVER posts the apply
 * form here as multipart, with the shared secret in `X-Apply-Secret`.
 *
 *   POST /api/careers/<org>/postings/<posting slug>/apply
 *
 *   X-Apply-Secret: CAREERS_APPLY_SECRET     required
 *   X-Applicant-IP: <visitor's address>      optional; the website sets it so the
 *                                            per-address limit counts the visitor,
 *                                            not the website's server
 *   fields: name, email, phone, location, linkedin, coverNote, resume (file),
 *           storeProfile, networkOptIn, utm_source, utm_medium, utm_campaign,
 *           eeo_gender, eeo_race, eeo_veteran, eeo_disability
 *
 *   201 { data: { status: "received" } }
 *   4xx { error: { code, message } }   code: unauthorized | rate_limited | invalid_request
 *                                           | sample_board | posting_not_found | already_applied | missing_fields
 *                                           | invalid_email | invalid_phone
 *                                           | resume_too_large | resume_encrypted
 *                                           | resume_web_page | resume_unsupported
 *
 * It does exactly what the hosted form does (src/server/apply-submission.ts).
 * No CORS headers: only a server may call it, so a browser never can. It
 * refuses every request while CAREERS_APPLY_SECRET is unset.
 */

// Counted in memory per server process (src/lib/rate-limit.ts): enough to slow a flood.
const HOUR = 60 * 60_000;
const byEmail = createRateLimiter(HOUR, 5); // one person applying again and again
const byAddress = createRateLimiter(HOUR, 30); // one visitor address
const overall = createRateLimiter(10 * 60_000, 120); // everything, however the secret was obtained

const STATUS: Record<ApplyErrorCode, number> = {
  sample_board: 404,
  posting_not_found: 404,
  already_applied: 409,
  missing_fields: 422,
  invalid_email: 422,
  invalid_phone: 422,
  resume_too_large: 422,
  resume_encrypted: 422,
  resume_web_page: 422,
  resume_unsupported: 422,
  failed: 500,
};

/** Compare the header with the secret in constant time (hashing first equalizes the lengths). */
function secretMatches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const digest = (v: string) => createHash('sha256').update(v).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

function tooMany(limiter: ReturnType<typeof createRateLimiter>, key: string) {
  const res = apiError(429, 'rate_limited', 'Too many applications. Please try again later.');
  res.headers.set('Retry-After', String(limiter.retryAfterSeconds(key)));
  return res;
}

export async function POST(request: Request, { params }: { params: Promise<{ org: string; posting: string }> }) {
  const { org: orgSlug, posting: postingSlug } = await params;

  const expected = (process.env.CAREERS_APPLY_SECRET ?? '').trim();
  if (!expected) {
    console.error('[careers-apply] refused: CAREERS_APPLY_SECRET is not set');
    return apiError(401, 'unauthorized', 'Missing or invalid X-Apply-Secret.');
  }
  if (!secretMatches(request.headers.get('x-apply-secret'), expected)) {
    console.warn('[careers-apply] refused: wrong or missing secret');
    return apiError(401, 'unauthorized', 'Missing or invalid X-Apply-Secret.');
  }

  if (overall.hit('all')) return tooMany(overall, 'all');
  const address = (request.headers.get('x-applicant-ip') ?? '').trim().slice(0, 64);
  if (address && byAddress.hit(address)) return tooMany(byAddress, address);

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return apiError(422, 'invalid_request', 'Send the application as multipart/form-data.');
  }

  const email = applicantEmail(formData).toLowerCase();
  if (email && byEmail.hit(email)) return tooMany(byEmail, email);

  const result = await processApplication(formData, { orgSlug, postingSlug });
  if (!result.ok) {
    // The code only: never the applicant's name or email in a log line.
    console.warn(`[careers-apply] not taken: ${result.code} (org ${orgSlug}, posting ${postingSlug})`);
    return apiError(STATUS[result.code], result.code, result.message);
  }

  // Read the resume once the website has its answer (src/server/resume-upload.ts).
  if (result.hasResume) kickParseAfterResponse();
  return NextResponse.json({ data: { status: 'received' } }, { status: 201 });
}
