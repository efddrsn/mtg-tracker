const PREFERRED_STORES = 5;
const MAX_MATCH_CHECKS = 1_000_000;
const MAX_MATCH_EDGES = 50_000;
const MAX_FLOW_WORK = 3_000_000;
const MAX_STORE_SETS = 4_096;
const FILTERS = ['setCode', 'collectorNumber', 'language', 'condition', 'finish'];
const STORE_PENALTIES = { balanced: 2_500, price: 0, fewer_stores: 5_000 };

function compareText(first, second) {
  if (first < second) return -1;
  if (first > second) return 1;
  return 0;
}

function normalize(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKD').replace(/\p{M}/gu, '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

function findCandidates(items, offers, scope) {
  const itemsByIdentity = new Map();
  items.forEach((item, index) => {
    if (item.resolution === 'ambiguous' || item.resolution === 'invalid') return;
    const name = normalize(item.name);
    const keys = item.scryfallId
      ? [`printing:${item.scryfallId}`]
      : item.oracleId
        ? [`oracle:${item.oracleId}`, `unmapped:${name}`]
        : [`name:${name}`];
    for (const key of keys) {
      if (!itemsByIdentity.has(key)) itemsByIdentity.set(key, []);
      itemsByIdentity.get(key).push(index);
    }
  });

  const usable = offers.filter((offer) => (
    (!scope || scope.has(offer.storeId))
    && offer.freshness === 'fresh'
    && offer.availability === 'in_stock'
    && Number.isSafeInteger(offer.quantity) && offer.quantity > 0
    && Number.isSafeInteger(offer.priceCents) && offer.priceCents >= 0
    && (!offer.currency || offer.currency === 'BRL')
  )).sort((first, second) => (
    first.priceCents - second.priceCents
    || compareText(first.storeId, second.storeId)
    || compareText(first.sourceOfferKey ?? first.id, second.sourceOfferKey ?? second.id)
  ));

  const candidates = [];
  const seen = new Set();
  let checks = 0;
  let edges = 0;
  for (const offer of usable) {
    const key = JSON.stringify([offer.storeId, offer.sourceOfferKey ?? offer.id]);
    if (seen.has(key)) continue;
    seen.add(key);
    const name = normalize(offer.rawName);
    const keys = [`name:${name}`, `printing:${offer.scryfallId}`];
    keys.push(offer.oracleId ? `oracle:${offer.oracleId}` : `unmapped:${name}`);
    const itemIndexes = [];
    for (const identity of keys) {
      for (const index of itemsByIdentity.get(identity) ?? []) {
        if (++checks > MAX_MATCH_CHECKS) return { candidates, complete: false };
        const filters = items[index].filters;
        if (filters && FILTERS.some((field) => {
          if (filters[field] == null) return false;
          const expected = normalize(filters[field]);
          return expected !== normalize(offer[field])
            && (field !== 'setCode' || expected !== normalize(offer.rawSet));
        })) continue;
        if (++edges > MAX_MATCH_EDGES) return { candidates, complete: false };
        itemIndexes.push(index);
      }
    }
    if (itemIndexes.length) candidates.push({ offer, itemIndexes });
  }
  return { candidates, complete: true };
}

function summarize(items, assignments, candidates) {
  const groups = new Map();
  const missing = [];
  let requestedUnits = 0;
  let fulfilledUnits = 0;
  let totalCents = 0;
  items.forEach((item, index) => {
    requestedUnits += item.quantity;
    let allocated = 0;
    for (const [candidateIndex, quantity] of assignments[index] ?? []) {
      const { offer } = candidates[candidateIndex];
      if (!groups.has(offer.storeId)) {
        groups.set(offer.storeId, {
          storeId: offer.storeId,
          storeName: offer.storeName,
          subtotalCents: 0,
          units: 0,
          allocations: [],
        });
      }
      const group = groups.get(offer.storeId);
      const cents = quantity * offer.priceCents;
      group.subtotalCents += cents;
      group.units += quantity;
      group.allocations.push({ offer, itemId: item.id, quantity });
      allocated += quantity;
      totalCents += cents;
    }
    fulfilledUnits += allocated;
    if (allocated < item.quantity) {
      missing.push({ itemId: item.id, name: item.name, quantity: item.quantity - allocated });
    }
  });
  if (!Number.isSafeInteger(totalCents) || !Number.isSafeInteger(requestedUnits)) {
    throw new RangeError('Purchase totals exceed the supported integer range');
  }
  return {
    requestedUnits,
    fulfilledUnits,
    missing,
    totalCents,
    groups: [...groups.values()].sort((first, second) => compareText(first.storeId, second.storeId)),
  };
}

function flowPlan(items, candidates, offerIndexes, budget) {
  const assignments = items.map(() => new Map());
  const demand = items.map((item) => item.quantity);
  const visitedItems = new Int32Array(items.length);
  const visitedOffers = new Int32Array(candidates.length);
  const itemParents = new Int32Array(items.length);
  const offerParents = new Int32Array(candidates.length);
  const queue = new Int32Array(candidates.length);
  let attempt = 0;
  let outstanding = demand.reduce((total, quantity) => total + quantity, 0);
  let complete = true;

  function findOpenItem(start) {
    queue[0] = start;
    visitedOffers[start] = ++attempt;
    let length = 1;
    for (let cursor = 0; cursor < length; cursor++) {
      const current = queue[cursor];
      for (const item of candidates[current].itemIndexes) {
        if (--budget.work < 0) return -1;
        if (visitedItems[item] === attempt) continue;
        visitedItems[item] = attempt;
        itemParents[item] = current;
        if (demand[item] > 0) return item;
        for (const previousOffer of assignments[item].keys()) {
          if (--budget.work < 0) return -1;
          if (visitedOffers[previousOffer] === attempt) continue;
          visitedOffers[previousOffer] = attempt;
          offerParents[previousOffer] = item;
          queue[length++] = previousOffer;
        }
      }
    }
    return -1;
  }

  // Process supplies by increasing unit price. Each offer can reroute earlier
  // assignments to fill more demand without changing the earlier quantities used.
  // This maximizes coverage of every price prefix, hence minimizes total price.
  forward: for (const index of offerIndexes) {
    if (!outstanding) break;
    let remaining = candidates[index].offer.quantity;
    while (remaining > 0 && outstanding > 0) {
      const target = findOpenItem(index);
      if (budget.work < 0) {
        complete = false;
        break forward;
      }
      if (target < 0) break;

      let quantity = Math.min(remaining, demand[target]);
      for (let item = target; itemParents[item] !== index; ) {
        const previousOffer = itemParents[item];
        item = offerParents[previousOffer];
        quantity = Math.min(quantity, assignments[item].get(previousOffer));
      }
      for (let item = target; ; ) {
        const offer = itemParents[item];
        assignments[item].set(offer, (assignments[item].get(offer) ?? 0) + quantity);
        if (offer === index) break;
        item = offerParents[offer];
        const unused = assignments[item].get(offer) - quantity;
        if (unused) assignments[item].set(offer, unused);
        else assignments[item].delete(offer);
      }
      demand[target] -= quantity;
      remaining -= quantity;
      outstanding -= quantity;
    }
  }
  return { plan: summarize(items, assignments, candidates), complete };
}

function score(plan, penalty, preferredStores) {
  const used = plan.groups.length;
  return [
    -plan.fulfilledUnits,
    BigInt(plan.totalCents) + BigInt(penalty) * BigInt(Math.max(0, used - 1)),
    Math.max(0, used - preferredStores),
    plan.totalCents,
    used,
  ];
}

function better(first, second) {
  for (let index = 0; index < first.length; index++) {
    if (first[index] !== second[index]) return first[index] < second[index];
  }
  return false;
}

function* storeSubsets(stores, limit) {
  for (let size = 2; size <= limit; size++) {
    const positions = Array.from({ length: size }, (_, index) => index);
    while (true) {
      yield positions.map((index) => stores[index]);
      let cursor = size - 1;
      while (cursor >= 0 && positions[cursor] === stores.length - size + cursor) cursor--;
      if (cursor < 0) break;
      positions[cursor]++;
      for (let index = cursor + 1; index < size; index++) {
        positions[index] = positions[index - 1] + 1;
      }
    }
  }
}

export function optimizePurchase(items, offers, preferences = {}) {
  if (items.some((item) => !Number.isSafeInteger(item.quantity) || item.quantity <= 0)) {
    throw new RangeError('Purchase quantities must be positive safe integers');
  }
  const scope = preferences.storeIds == null ? null : new Set(preferences.storeIds);
  const preferred = preferences.preferredStores ?? PREFERRED_STORES;
  if (!Number.isSafeInteger(preferred) || preferred < 1) {
    throw new RangeError('Preferred stores must be a positive safe integer');
  }
  if (preferences.maxStores != null
    && (!Number.isSafeInteger(preferences.maxStores) || preferences.maxStores < 0)) {
    throw new RangeError('Maximum stores must be a non-negative safe integer');
  }
  const mode = Object.hasOwn(STORE_PENALTIES, preferences.mode) ? preferences.mode : 'balanced';
  const penalty = STORE_PENALTIES[mode];
  const matched = findCandidates(items, offers, scope);
  const { candidates } = matched;
  const offersByStore = new Map();
  candidates.forEach(({ offer }, index) => {
    if (!offersByStore.has(offer.storeId)) offersByStore.set(offer.storeId, []);
    offersByStore.get(offer.storeId).push(index);
  });
  const allStores = [...offersByStore.keys()].sort(compareText);
  const limit = Math.min(preferences.maxStores ?? allStores.length, allStores.length);
  let best = summarize(items, [], candidates);
  let bestScore = score(best, penalty, preferred);
  const budget = { work: MAX_FLOW_WORK };
  const evaluated = new Map();
  let unfinished = false;

  function evaluate(storeIds) {
    const key = JSON.stringify([...storeIds].sort(compareText));
    if (evaluated.has(key)) return evaluated.get(key);
    if (budget.work < 0 || evaluated.size >= MAX_STORE_SETS) {
      unfinished = true;
      return null;
    }
    const offerIndexes = storeIds.flatMap((id) => offersByStore.get(id)).sort((a, b) => a - b);
    const result = flowPlan(items, candidates, offerIndexes, budget);
    if (!result.complete) unfinished = true;
    const { plan } = result;
    if (plan.groups.length <= limit) {
      const candidateScore = score(plan, penalty, preferred);
      if (better(candidateScore, bestScore)) {
        best = plan;
        bestScore = candidateScore;
      }
    }
    // Upper bounds and ranking only need summary counts after score comparison.
    const summary = { complete: result.complete, units: plan.fulfilledUnits, cents: plan.totalCents };
    evaluated.set(key, summary);
    return summary;
  }

  if (limit === 0 || best.requestedUnits === 0 || !candidates.length) {
    const exact = limit === 0 || best.requestedUnits === 0 || matched.complete;
    return { ...best, optimal: exact, coverageOptimal: exact, evaluatedStoreSets: 0 };
  }

  // Establish the unconstrained coverage bound. Singletons and the highest
  // coverage stores are evaluated early so limited searches still compare plans.
  const fullScope = evaluate(allStores);
  const ranked = [];
  for (const id of allStores) {
    const result = evaluate([id]);
    if (!result) break;
    ranked.push({ id, ...result });
  }
  ranked.sort((a, b) => b.units - a.units || a.cents - b.cents || compareText(a.id, b.id));
  const ordered = ranked.map(({ id }) => id);
  for (const count of new Set([Math.min(preferred, limit), limit])) {
    if (count > 1 && ordered.length >= count) evaluate(ordered.slice(0, count));
  }
  if (!unfinished) {
    for (const subset of storeSubsets(ordered, limit)) {
      if (!evaluate(subset) || unfinished) break;
    }
  }
  // Any feasible plan's store set is evaluated for minimum price at maximum
  // coverage. Its resulting subset uses no more stores than the allowed set.
  const optimal = matched.complete && !unfinished;
  const coverageOptimal = optimal || best.fulfilledUnits === best.requestedUnits
    || (matched.complete && fullScope.complete && best.fulfilledUnits === fullScope.units);
  return { ...best, optimal, coverageOptimal, evaluatedStoreSets: evaluated.size };
}
