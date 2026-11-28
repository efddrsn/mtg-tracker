import { describe, expect, it } from 'vitest';
import { optimizePurchase } from './optimizer.mjs';

function listing(id, storeId, rawName, priceCents, patch = {}) {
  return {
    id, storeId, storeName: storeId, rawName, priceCents, quantity: 1,
    availability: 'in_stock', freshness: 'fresh', sourceUrl: `https://example.com/${storeId}/${id}`,
    ...patch,
  };
}

function card(name, quantity = 1, patch = {}) {
  return { id: name, name, quantity, ...patch };
}

describe('purchase allocation', () => {
  it('prioritizes coverage above five stores and applies a strict cap when requested', () => {
    const items = Array.from({ length: 6 }, (_, index) => card(`Card ${index}`));
    const offers = items.map(({ name }, index) => listing(name, `Store ${index}`, name, 100));
    expect(optimizePurchase(items, offers)).toMatchObject({
      requestedUnits: 6, fulfilledUnits: 6, totalCents: 600, optimal: true, coverageOptimal: true,
    });
    const capped = optimizePurchase(items, offers, { maxStores: 5 });
    expect(capped.fulfilledUnits).toBe(5);
    expect(capped.groups).toHaveLength(5);
    expect(capped.missing).toHaveLength(1);
    expect(capped.optimal).toBe(true);
  });

  it('balances price and active stores and supports price-first mode', () => {
    const items = ['A', 'B', 'C'].map((name) => card(name));
    const cheaper = items.map(({ name }) => listing(name, name, name, 100));
    const consolidated = items.map(({ name }, index) => listing(`z-${name}`, 'Z', name, index ? 1_433 : 1_434));
    expect(optimizePurchase(items, [...cheaper, ...consolidated])).toMatchObject({
      totalCents: 4_300, groups: [expect.objectContaining({ storeId: 'Z' })],
    });
    expect(optimizePurchase(items, [...cheaper, ...consolidated], { mode: 'price' }).totalCents).toBe(300);
    consolidated.forEach((offer) => { offer.priceCents = 2_100; });
    expect(optimizePurchase(items, [...cheaper, ...consolidated]).totalCents).toBe(300);
    expect(optimizePurchase(items, [...cheaper, ...consolidated], { mode: 'fewer_stores' }).totalCents)
      .toBe(6_300);
  });

  it('redistributes shared stock between filtered and general entries without exceeding quantity', () => {
    const items = [
      card('Sol Ring', 2, { id: 'any', oracleId: 'oracle' }),
      card('Sol Ring', 2, { id: 'foil', oracleId: 'oracle', filters: { finish: 'foil', language: 'en' } }),
    ];
    const foil = listing('foil-print', 'store', 'Sol Ring', 100, {
      oracleId: 'oracle', finish: 'foil', language: 'en', quantity: 2,
    });
    const plain = listing('plain-print', 'store', 'Sol Ring', 200, { oracleId: 'oracle', finish: 'nonfoil' });
    const portuguese = listing('pt-print', 'store', 'Sol Ring', 300, { oracleId: 'oracle', finish: 'foil', language: 'pt' });
    const plan = optimizePurchase(items, [foil, structuredClone(foil), plain, portuguese]);
    expect(plan.fulfilledUnits).toBe(4);
    expect(plan.totalCents).toBe(700);
    expect(plan.groups[0].allocations).toEqual([
      { offer: plain, itemId: 'any', quantity: 1 },
      { offer: portuguese, itemId: 'any', quantity: 1 },
      { offer: foil, itemId: 'foil', quantity: 2 },
    ]);
  });

  it('excludes unmatched printing IDs, uncertain data and stores outside the selected scope', () => {
    const items = [
      card('A', 4, { scryfallId: 'printing', filters: { setCode: 'set' } }),
      card('B', 1, { resolution: 'ambiguous' }),
    ];
    const base = { scryfallId: 'printing', setCode: 'set' };
    const offers = [
      listing('valid', 'yes', 'A', 100, { ...base, quantity: 2 }),
      listing('wrong-print', 'yes', 'A', 30, { ...base, scryfallId: 'wrong' }),
      listing('wrong-set', 'yes', 'A', 30, { ...base, setCode: 'other' }),
      listing('unknown-qty', 'yes', 'A', 10, { ...base, quantity: null }),
      listing('unknown-price', 'yes', 'A', null, { ...base, quantity: 10 }),
      listing('unknown-stock', 'yes', 'A', 10, { ...base, availability: 'unknown' }),
      listing('stale', 'yes', 'A', 10, { ...base, freshness: 'stale' }),
      listing('suspect', 'yes', 'A', 10, { ...base, freshness: 'suspect_missing' }),
      listing('other-store', 'no', 'A', 20, { ...base, quantity: 4 }),
      listing('ambiguous', 'yes', 'B', 10),
    ];
    const plan = optimizePurchase(items, offers, { storeIds: ['yes'] });
    expect(plan).toMatchObject({
      fulfilledUnits: 2, totalCents: 200, optimal: true,
      missing: [{ itemId: 'A', name: 'A', quantity: 2 }, { itemId: 'B', name: 'B', quantity: 1 }],
      groups: [{ storeId: 'yes', allocations: [{ offer: { id: 'valid' }, quantity: 2, itemId: 'A' }] }],
    });
    expect(optimizePurchase(items, offers, { storeIds: [] }).fulfilledUnits).toBe(0);
  });

  it('returns a reproducible feasible plan with separately proven coverage when store search is limited', () => {
    const items = Array.from({ length: 15 }, (_, index) => card(`Card ${index}`));
    const offers = items.map(({ name }, index) => listing(name, `Store ${index}`, name, 100));
    const plan = optimizePurchase(items, offers);
    expect(plan).toMatchObject({ fulfilledUnits: 15, coverageOptimal: true, optimal: false });
    expect(optimizePurchase(items, offers.toReversed())).toEqual(plan);
  });

  it('matches exhaustive assignments across small catalogs', () => {
    let seed = 317;
    const rand = (maximum) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed * maximum / 2 ** 32);
    };
    for (let example = 0; example < 100; example++) {
      const items = [
        card('A', 1 + rand(2), { id: 'any' }),
        card('A', 1 + rand(2), { id: 'foil', filters: { finish: 'foil' } }),
        card('B', 1 + rand(2)),
      ];
      const offers = Array.from({ length: 5 }, (_, index) => listing(
        String(index), String(rand(3)), rand(2) ? 'A' : 'B', 500 + rand(6) * 500,
        { quantity: 1 + rand(2), finish: rand(2) ? 'foil' : 'nonfoil' },
      ));
      const options = { maxStores: 1 + rand(3) };
      const plan = optimizePurchase(items, offers, options);
      const truth = exhaustive(items, offers, options.maxStores);
      expect(plan.optimal).toBe(true);
      expect(plan.fulfilledUnits).toBe(truth.units);
      expect(plan.totalCents + 2500 * Math.max(0, plan.groups.length - 1)).toBe(truth.score);
    }
  });
});

function exhaustive(items, offers, limit) {
  const slots = offers.flatMap((offer) => Array(offer.quantity).fill(offer));
  const demand = items.map(({ quantity }) => quantity);
  const usedStores = new Map();
  let best = { units: 0, score: 0 };
  function examine(index, units, cost) {
    if (index === slots.length) {
      const score = cost + 2500 * Math.max(0, usedStores.size - 1);
      if (units > best.units || (units === best.units && score < best.score)) best = { units, score };
      return;
    }
    const { storeId, rawName, finish, priceCents } = slots[index];
    examine(index + 1, units, cost);
    const used = usedStores.get(storeId) ?? 0;
    if (!used && usedStores.size === limit) return;
    items.forEach(({ name, filters }, item) => {
      if (!demand[item] || name !== rawName || (filters && filters.finish !== finish)) return;
      demand[item]--;
      usedStores.set(storeId, used + 1);
      examine(index + 1, units + 1, cost + priceCents);
      demand[item]++;
      if (used) usedStores.set(storeId, used);
      else usedStores.delete(storeId);
    });
  }
  examine(0, 0, 0);
  return best;
}
