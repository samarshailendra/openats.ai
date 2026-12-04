/**
 * Orb identity data, kept out of the 'use client' orb module so server
 * components can read it (a value imported from a client module arrives as
 * a client reference, not the object).
 */

/** Ink (shadow tone) and paper (lit tone) per identity, shades of the DTR navy and teal. */
export const ORB_PALETTES = {
  ember: { ink: '#102a41', paper: '#8fd0d0' },
  lavender: { ink: '#102a41', paper: '#c5d6e6' },
  iris: { ink: '#0b1f33', paper: '#8fb4d6' },
  prism: { ink: '#14464a', paper: '#a8dede' },
  glacier: { ink: '#102a41', paper: '#59a9aa' },
  sage: { ink: '#1f5557', paper: '#e2f1f1' },
} as const;

export type OrbPalette = keyof typeof ORB_PALETTES;
const PALETTE_KEYS = Object.keys(ORB_PALETTES) as OrbPalette[];

function hash(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic palette + light angle for a seed. */
export function orbFor(seed: string): { palette: OrbPalette; angle: number } {
  const h = hash(seed || 'source');
  return { palette: PALETTE_KEYS[h % PALETTE_KEYS.length], angle: (h >>> 8) % 360 };
}
