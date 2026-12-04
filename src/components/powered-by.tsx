import Link from 'next/link';
import { cn } from '@/lib/utils';

/** The DreamTurnsReality logo (public/brand), in the light or dark file to match the theme. */
export function SourceLockup({ href, className }: { href?: string; className?: string }) {
  const art = (
    <>
      {/* eslint-disable-next-line @next/next/no-img-element -- a static SVG */}
      <img src="/brand/dtr-logo-light.svg" alt="DreamTurnsReality" width={200} height={23} className="h-auto w-[200px] dark:hidden" />
      {/* eslint-disable-next-line @next/next/no-img-element -- a static SVG */}
      <img src="/brand/dtr-logo-dark.svg" alt="DreamTurnsReality" width={200} height={23} className="hidden h-auto w-[200px] dark:block" />
    </>
  );
  return href ? (
    <Link href={href} className={cn('inline-flex shrink-0', className)}>
      {art}
    </Link>
  ) : (
    <span className={cn('inline-flex shrink-0', className)}>{art}</span>
  );
}

/**
 * "Powered by" and the logo, for pages candidates and clients see: careers
 * pages, the candidate portal, offers, scheduling and share links. Opens our
 * site in a new tab so nobody loses their place.
 */
export function PoweredBySource({ className }: { className?: string }) {
  return (
    <a
      href="/"
      target="_blank"
      rel="noopener"
      className={cn('inline-flex items-center gap-2.5 text-xs text-ink-2 transition-colors hover:text-ink', className)}
    >
      Powered by
      <SourceLockup />
    </a>
  );
}
