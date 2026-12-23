import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { fallbackListing, iconPng, ListingError, validateListing } from '../src/listing.ts';
import { publishPrivate } from '../src/pipeline.ts';
import { type Harness, harness, input, MID } from './helpers.ts';

const GOOD = {
  displayName: 'Thank-you Coupon',
  tagline: 'Thank shoppers after checkout with a coupon for their next order.',
  description: '## Bring shoppers back\n\nShow a thank-you note and a coupon code on the order confirmation page.',
  category: 'Marketing',
  keywords: ['coupon', 'thank-you', 'repeat-orders'],
  icon: 'gift',
  accent: '#e8590c',
};

test('a good listing passes and bad ones are refused with a reason', () => {
  assert.equal(validateListing(GOOD).displayName, 'Thank-you Coupon');
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ displayName: 'thankyou-coupon-19v4an5c5p45' }, /store id/],
    [{ displayName: 'X' }, /displayName/],
    [{ tagline: 'short' }, /tagline/],
    [{ description: '<script>alert(1)</script>'.padEnd(60, '.') }, /plain markdown/],
    [{ category: 'Games' }, /category/],
    [{ keywords: ['one'] }, /keywords/],
    [{ icon: 'rocket' }, /icon/],
    [{ accent: 'orange' }, /accent/],
  ];
  for (const [patch, re] of bad) assert.throws(() => validateListing({ ...GOOD, ...patch }), (e: unknown) => e instanceof ListingError && re.test((e as Error).message));
});

test('the fallback listing is readable and valid', () => {
  const l = fallbackListing({ slug: 'order-notes' });
  assert.equal(l.displayName, 'Order Notes');
  assert.doesNotThrow(() => validateListing(l));
});

test('the icon renders as a PNG', async () => {
  const png = await iconPng(validateListing(GOOD), 256);
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

test('publish keeps the unique slug, shows the display name, sets the listing and icon once', async () => {
  const listing = validateListing(GOOD);
  await publishPrivate(input({ listing, storeName: 'Plix Kids' }), h.deps());
  const app = [...h.mock.apps.values()][0]!;
  assert.equal(app.name, 'Thank-you Coupon');
  assert.equal(app.slug, `banner-${MID}`);
  assert.equal(app.listing?.shortDescription, GOOD.tagline);
  assert.match(String(app.listing?.description), /Built for Plix Kids with Ratio App Builder/);
  assert.deepEqual(app.listing?.categoryIds, ['44444444-4444-4444-8444-444444444444']);
  assert.ok((app.iconBytes ?? 0) > 100);
  assert.equal(h.mock.calls('PATCH', /^\/applications\/[^/]+$/), 1);

  await publishPrivate(input({ listing, version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000002' }), h.deps());
  assert.equal(h.mock.calls('PATCH', /^\/applications\/[^/]+$/), 1, 'an unchanged listing is not sent again');
  assert.equal(h.mock.calls('POST', /^\/applications$/), 1, 'the renamed app is found again, not recreated');
});
