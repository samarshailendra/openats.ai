import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { MAX_RESUME_BYTES } from '@/server/resume';
import { RESUME_ACCEPT } from '@/lib/resume-accept';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

/** The description inside a posting's `content` JSON; empty when there is none. */
function postingDescription(content: unknown): string {
  return content && typeof content === 'object' && 'description' in content
    ? String((content as { description?: string }).description ?? '')
    : '';
}

export function OPTIONS() {
  return new NextResponse(null, { headers: CORS });
}

/**
 * Public postings feed for careers-page embeds (docs/02 §3 "Embeddable
 * postings"): fetch this from your own site and render open roles, linking
 * back to the hosted apply flow. Unauthenticated, published postings only,
 * CORS-open by design.
 *
 * DTR: for a company website that draws its own job pages and takes applications
 * through the apply route next to this one, each posting also carries its
 * `description` and `updated_at`, and the response has an `apply` block telling
 * the website's form what the organization asks for. Additions only: every field
 * that was here is unchanged.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ org: string }> }) {
  const { org: orgSlug } = await params;
  const org = await db.organization.findUnique({ where: { slug: orgSlug } });
  if (!org) return NextResponse.json({ error: 'not found' }, { status: 404, headers: CORS });

  const postings = await db.posting.findMany({
    where: { orgId: org.id, state: 'PUBLISHED' },
    orderBy: { createdAt: 'desc' },
    include: { department: true, clientCompany: true },
  });

  return NextResponse.json(
    {
      organization: { name: org.name, slug: org.slug },
      // DTR: what the apply form should offer, from the organization's settings
      apply: {
        collect_eeo: org.collectEeo,
        network_opt_in: org.talentNetworkEnabled,
        resume_max_bytes: MAX_RESUME_BYTES,
        resume_extensions: RESUME_ACCEPT.split(',').filter((t) => t.startsWith('.')),
      },
      postings: postings.map((p) => ({
        id: p.id,
        title: p.title,
        slug: p.slug,
        department: p.department?.name ?? null,
        hiring_for: p.clientCompany?.name ?? null,
        location: p.location,
        workplace_type: p.workplaceType.toLowerCase(),
        commitment: p.commitment.toLowerCase(),
        salary_min: p.salaryMin,
        salary_max: p.salaryMax,
        salary_currency: p.salaryCurrency,
        tags: p.tags,
        url: `/careers/${org.slug}/${p.slug}`,
        published_at: p.createdAt.toISOString(),
        // DTR: the job text, as the hosted job page and the RSS feed show it
        description: postingDescription(p.content),
        updated_at: p.updatedAt.toISOString(),
      })),
    },
    { headers: { ...CORS, 'Cache-Control': 'public, max-age=300' } },
  );
}
