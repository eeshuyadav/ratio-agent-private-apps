import { createHash } from 'node:crypto';

export const LISTING_CATEGORIES = ['Analytics', 'Communication', 'Finance', 'Marketing', 'Other', 'Payments', 'Productivity', 'Sales', 'Support'] as const;
export type ListingCategory = (typeof LISTING_CATEGORIES)[number];

export const LISTING_ICONS = ['gift', 'tag', 'megaphone', 'chart', 'chat', 'cart', 'truck', 'star', 'bolt', 'sparkle', 'shield', 'clock'] as const;
export type ListingIcon = (typeof LISTING_ICONS)[number];

export interface Listing {
  readonly displayName: string;
  readonly tagline: string;
  readonly description: string;
  readonly category: ListingCategory;
  readonly keywords: readonly string[];
  readonly icon: ListingIcon;
  readonly accent: string;
}

export class ListingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingError';
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} &'+\-.]{1,38}[\p{L}\p{N}.)]$/u;

export function validateListing(raw: unknown): Listing {
  if (!raw || typeof raw !== 'object') throw new ListingError('listing must be an object');
  const l = raw as Record<string, unknown>;
  const str = (k: string) => (typeof l[k] === 'string' ? (l[k] as string).trim() : '');
  const displayName = str('displayName');
  if (!NAME.test(displayName)) throw new ListingError('displayName must be 3 to 40 letters, digits, spaces or & \' + - .');
  if (/\b[0-9a-z]{12}\b/.test(displayName)) throw new ListingError('displayName must not contain a store id');
  const tagline = str('tagline');
  if (tagline.length < 10 || tagline.length > 160) throw new ListingError('tagline must be 10 to 160 characters');
  const description = str('description');
  if (description.length < 40 || description.length > 4000) throw new ListingError('description must be 40 to 4000 characters of markdown');
  if (/<\s*script|javascript:/i.test(description)) throw new ListingError('description must be plain markdown');
  const category = str('category') as ListingCategory;
  if (!LISTING_CATEGORIES.includes(category)) throw new ListingError(`category must be one of ${LISTING_CATEGORIES.join(', ')}`);
  const keywords = Array.isArray(l.keywords) ? l.keywords.filter((k): k is string => typeof k === 'string').map((k) => k.trim().toLowerCase()).filter((k) => /^[a-z0-9-]{2,30}$/.test(k)) : [];
  if (keywords.length < 2 || keywords.length > 12) throw new ListingError('keywords must be 2 to 12 short lowercase words');
  const icon = str('icon') as ListingIcon;
  if (!LISTING_ICONS.includes(icon)) throw new ListingError(`icon must be one of ${LISTING_ICONS.join(', ')}`);
  const accent = str('accent');
  if (!HEX.test(accent)) throw new ListingError('accent must be a #rrggbb colour');
  return { displayName, tagline, description, category, keywords: [...new Set(keywords)], icon, accent };
}

export function fallbackListing(o: { name?: string; slug: string; summary?: string }): Listing {
  const words = o.slug.split('-').filter(Boolean);
  const displayName = (o.name && NAME.test(o.name.trim()) ? o.name.trim() : words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')).slice(0, 40);
  const tagline = (o.summary ?? `${displayName}, built for your store.`).slice(0, 160);
  return {
    displayName,
    tagline: tagline.length >= 10 ? tagline : `${displayName} for your store.`,
    description: `## ${displayName}\n\n${tagline}\n\nBuilt for your store with Ratio App Builder.`,
    category: 'Other',
    keywords: words.length >= 2 ? words.slice(0, 12) : [...words, 'store'],
    icon: 'sparkle',
    accent: '#5b5bd6',
  };
}

export function listingHash(l: Listing): string {
  return createHash('sha256').update(JSON.stringify(l)).digest('hex');
}

export function portalDescription(l: Listing, storeName?: string): string {
  const by = storeName ? `Built for ${storeName} with Ratio App Builder.` : 'Built for your store with Ratio App Builder.';
  return `${l.description.trim()}\n\n---\n\n${by}`.slice(0, 10000);
}

const GLYPHS: Record<ListingIcon, string> = {
  gift: '<rect x="-34" y="-12" width="68" height="46" rx="6"/><rect x="-40" y="-26" width="80" height="18" rx="5"/><rect x="-5" y="-26" width="10" height="60" fill-opacity="0.35" fill="#000"/><path d="M0 -26 C -10 -44 -30 -44 -26 -32 C -24 -26 -10 -26 0 -26 Z M0 -26 C 10 -44 30 -44 26 -32 C 24 -26 10 -26 0 -26 Z"/>',
  tag: '<path d="M-38 -10 L-10 -38 L34 -38 L38 -34 L38 10 L10 38 Z" transform="rotate(0)"/><circle cx="20" cy="-20" r="7" fill-opacity="0.35" fill="#000"/>',
  megaphone: '<path d="M-36 -12 L10 -32 L10 32 L-36 12 Z"/><rect x="-44" y="-12" width="10" height="24" rx="3"/><path d="M-26 12 L-18 36 L-6 36 L-12 14 Z"/><path d="M20 -14 Q32 0 20 14" stroke="#fff" stroke-width="6" fill="none" stroke-linecap="round"/>',
  chart: '<rect x="-36" y="6" width="16" height="30" rx="3"/><rect x="-8" y="-12" width="16" height="48" rx="3"/><rect x="20" y="-34" width="16" height="70" rx="3"/>',
  chat: '<path d="M-38 -30 H38 a6 6 0 0 1 6 6 V14 a6 6 0 0 1 -6 6 H-6 L-24 36 L-22 20 H-38 a6 6 0 0 1 -6 -6 V-24 a6 6 0 0 1 6 -6 Z"/>',
  cart: '<path d="M-44 -32 H-30 L-20 14 H30 L40 -18 H-26" stroke="#fff" stroke-width="8" fill="none" stroke-linejoin="round" stroke-linecap="round"/><circle cx="-14" cy="30" r="7"/><circle cx="24" cy="30" r="7"/>',
  truck: '<rect x="-44" y="-26" width="52" height="42" rx="4"/><path d="M8 -12 H28 L42 4 V16 H8 Z"/><circle cx="-26" cy="22" r="9"/><circle cx="26" cy="22" r="9"/>',
  star: '<path d="M0 -42 L12 -14 L42 -12 L19 8 L26 38 L0 22 L-26 38 L-19 8 L-42 -12 L-12 -14 Z"/>',
  bolt: '<path d="M8 -44 L-30 6 H-2 L-10 44 L30 -8 H2 Z"/>',
  sparkle: '<path d="M0 -42 C4 -14 14 -4 42 0 C14 4 4 14 0 42 C-4 14 -14 4 -42 0 C-14 -4 -4 -14 0 -42 Z"/><circle cx="30" cy="-30" r="6"/><circle cx="-30" cy="30" r="4"/>',
  shield: '<path d="M0 -42 L36 -28 V2 C36 22 20 36 0 44 C-20 36 -36 22 -36 2 V-28 Z"/>',
  clock: '<circle cx="0" cy="0" r="40"/><path d="M0 -24 V0 L16 12" stroke-opacity="0.45" stroke="#000" stroke-width="8" fill="none" stroke-linecap="round"/>',
};

function shade(hex: string, amt: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v + amt * 255)));
  return `#${[(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => c(v).toString(16).padStart(2, '0')).join('')}`;
}

export function iconSvg(l: Listing, size = 512): string {
  const a = l.accent;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${shade(a, 0.12)}"/><stop offset="1" stop-color="${shade(a, -0.14)}"/></linearGradient><radialGradient id="h" cx="0.3" cy="0.2" r="0.8"><stop offset="0" stop-color="#fff" stop-opacity="0.28"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient></defs><rect width="256" height="256" rx="56" fill="url(#g)"/><rect width="256" height="256" rx="56" fill="url(#h)"/><g transform="translate(128 128) scale(1.35)" fill="#fff">${GLYPHS[l.icon]}</g></svg>`;
}

export async function iconPng(l: Listing, size = 512): Promise<Uint8Array> {
  const { Resvg } = await import('@resvg/resvg-js');
  return new Resvg(iconSvg(l, size), { fitTo: { mode: 'width', value: size } }).render().asPng();
}
