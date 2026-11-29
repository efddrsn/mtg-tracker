const cards = [
  ['Sol Ring', '2ed', '270', 'e07f656c-97b5-4147-821a-edbb49f34e19'],
  ['Lightning Bolt', '2ed', '162', 'ff1b8fc5-604a-4449-a73d-861e53642a70'],
  ['Shock', '10e', '232', '334ad39a-4088-4530-8f3c-d34e7cc99fae'],
  ['Counterspell', '2ed', '55', '7c666b4b-c4ff-40ca-9d16-c76aafebaa83'],
  ['Dark Ritual', '2ed', '99', 'c4d24ff3-315d-44cd-8c27-d8ad6972e027'],
  ['Brainstorm', '2xm', '338', 'dd595e2f-65e4-46e8-9d28-f94ac308b275'],
  ['Opt', 'dom', '60', '25f2e4d0-effd-4e83-b7aa-1a0d8f120951'],
  ['Island', '10e', '368', 'b74648fc-587c-4d20-9432-58465bd7dca9'],
  ['Forest', '10e', '380', 'd99d5685-538d-4e6a-809b-3ebeab634363'],
  ['Mountain', '10e', '376', 'a7aae748-27d8-48f8-beb2-8e0192d7cc5c'],
  ['Swamp', '10e', '372', 'f6497c73-4bbb-4923-8151-8234c98ca6d4'],
  ['Plains', '10e', '364', '7cfd53b2-3991-4a57-81b5-46618aecce4a'],
  ['Ponder', 'c18', '96', '91382955-bcfc-4fb6-8cce-dc107e5b4c32'],
];
export const demoCardNames = cards.map(([name]) => name);
const stores = [
  { id: 'fixture-a', name: 'Loja demonstrativa A [FIXTURE]', enabled: true },
  { id: 'fixture-b', name: 'Loja demonstrativa B [FIXTURE]', enabled: true },
];

export function createFixtureCatalog(now = Date.now) {
  const offers = cards.map(([name, setCode, collectorNumber, scryfallId], index) => {
    const store = stores[index < 11 ? 0 : 1];
    return { id: scryfallId, scryfallId, rawName: name, setCode, collectorNumber, storeId: store.id, storeName: store.name,
      language: 'en', condition: 'nm', finish: 'nonfoil', priceCents: 125 + index, currency: 'BRL', quantity: 10,
      availability: 'in_stock', freshness: 'fresh', lastVerifiedAt: new Date(now()).toISOString(),
      imageUrl: `https://cards.scryfall.io/normal/front/${scryfallId[0]}/${scryfallId[1]}/${scryfallId}.jpg`,
      sourceUrl: `https://example.com/?fixture=${encodeURIComponent(name)}` };
  });
  const match = (offer, filter) => Object.entries(filter ?? {}).every(([key, value]) => offer[key] === value);
  return {
    close() {},
    listStores: (query) => stores.filter(({ name }) => !query || name.toLowerCase().includes(query.toLowerCase())),
    resolveCards(name, filters) {
      const offer = offers.find((offer) => offer.rawName.toLowerCase() === name.toLowerCase() && match(offer, filters));
      const card = offer ? { scryfallId: offer.scryfallId, name: offer.rawName, setCode: offer.setCode,
        collectorNumber: offer.collectorNumber, language: offer.language, imageUrl: offer.imageUrl } : null;
      return { status: card ? 'resolved' : 'unmatched', card, candidates: card ? [card] : [] };
    },
    searchOffers(items, { storeIds } = {}) {
      return offers.filter((offer) => (!storeIds || storeIds.includes(offer.storeId))
        && items.some((item) => (item.scryfallId ? item.scryfallId === offer.scryfallId
          : item.name.toLowerCase() === offer.rawName.toLowerCase()) && match(offer, item.filters)));
    },
  };
}
