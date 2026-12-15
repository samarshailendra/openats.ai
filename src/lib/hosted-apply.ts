/**
 * DTR: added by DTR. The switch that closes the hosted apply form on the
 * careers pages once the company's own website takes applications through
 * POST /api/careers/[org]/postings/[posting]/apply.
 *
 *   HOSTED_APPLY unset or anything but "0"  the hosted form works as before
 *   HOSTED_APPLY=0                          the form is hidden and applyAction
 *                                           refuses, wherever it is posted from
 *
 * WEBSITE_URL is the company website's ADDRESS ONLY (https://www.example.com: no path,
 * no trailing slash); the careers path is added here and in provision/nginx.conf, so
 * never put /careers in it or the links become /careers/careers. docker-compose.yml
 * defaults it, which only decides where this refusal message points: the nginx
 * redirect is switched on by provision/setup-vm.sh only when WEBSITE_URL is set
 * in config.env.
 */
export function hostedApplyEnabled(): boolean {
  return (process.env.HOSTED_APPLY ?? '').trim() !== '0';
}

/** The company website, without a trailing slash; null when WEBSITE_URL is unset. */
export function websiteUrl(): string | null {
  const url = (process.env.WEBSITE_URL ?? '').trim().replace(/\/+$/, '');
  return url || null;
}

/** The website's careers page, where applications are taken; null when WEBSITE_URL is unset. */
export function websiteCareersUrl(): string | null {
  const site = websiteUrl();
  return site ? `${site}/careers` : null;
}

/** The sentence shown instead of the hosted form. */
export function hostedApplyClosedMessage(): string {
  const careers = websiteCareersUrl();
  return careers ? `Applications are accepted on our website: ${careers}` : 'Applications are accepted on our website.';
}
