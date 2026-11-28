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
const stores = [
  { id: 'fixture-a', name: 'Loja demonstrativa A [FIXTURE]', enabled: true },
  { id: 'fixture-b', name: 'Loja demonstrativa B [FIXTURE]', enabled: true },
];

export function createMetaFixtureCatalog(now = Date.now) {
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

const help = '[FIXTURE] Envie um TXT ou uma decklist com uma quantidade e um nome por linha. '
  + 'Comandos: /lista, /quantidade 2 Sol Ring, /comprar, /carrossel 1|2|10|11, /lojas, /limpar. '
  + 'Preços, estoque e links de compra são demonstrativos.';

const answer = (content) => ({ role: 'assistant', content });
function call(id, name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: `fixture_${id}`, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } },
  ] };
}
const preset = (names) => names.map((name) => `1 ${name}`).join('\n');

export function metaFixtureModel({ messages }) {
  const user = messages.findLast(({ role }) => role === 'user').content;
  const last = messages.at(-1);
  const attachment = user.includes('O usuário enviou um documento TXT nesta mensagem.');
  const size = /^\/carrossel (1|2|10|11)$/i.exec(user)?.[1];
  const double = user === '/lojas';
  const runPurchase = Boolean(size || double || user === '/comprar');
  const quantity = /^\/quantidade (\d+) (.+)$/i.exec(user);
  const importText = /^\d+\s+/.test(user) && !attachment;
  if (last.role === 'user') {
    if (user === '/limpar') return call('reset', 'start_session');
    if (attachment || runPurchase || quantity || importText || user === '/lista') return call('list', 'get_list');
    return answer(help);
  }
  const result = JSON.parse(last.content);
  if (result.error) return answer(`[FIXTURE] ${result.error}`);
  if (last.tool_call_id === 'fixture_reset') return answer('[FIXTURE] Lista de teste reiniciada.');
  if (last.tool_call_id === 'fixture_list') {
    const { items, revision, listId } = result;
    if (attachment) return call('import', 'import_attachment', { mode: 'merge', expected_revision: revision });
    if (importText) return call('import', 'import_list', { mode: 'merge', expected_revision: revision, text: user });
    if (size || double) {
      const names = size ? cards.slice(0, Number(size)).map(([name]) => name)
        : ['Sol Ring', 'Lightning Bolt', 'Plains', 'Ponder'];
      return call('import', 'import_list', { mode: 'replace', expected_revision: revision, text: preset(names) });
    }
    if (quantity) {
      const item = items.find(({ name }) => name.toLowerCase() === quantity[2].toLowerCase());
      if (!item) return answer('[FIXTURE] Carta não encontrada. Consulte /lista.');
      return call('edit', 'edit_list', { expected_revision: revision,
        operations: [{ type: 'update', item_id: item.id, quantity: Number(quantity[1]) }] });
    }
    if (runPurchase) return call('plan', 'optimize_purchase', { list_id: listId, revision });
    return answer(`[FIXTURE] ${items.map(({ quantity, name }) => `${quantity} × ${name}`).join(', ') || 'Lista vazia.'}`);
  }
  if (last.tool_call_id === 'fixture_import' || last.tool_call_id === 'fixture_edit') {
    const { items, listId, revision, invalidLines = [] } = result;
    if (runPurchase) return call('plan', 'optimize_purchase', { list_id: listId, revision });
    const units = items.reduce((sum, item) => sum + item.quantity, 0);
    return answer(`[FIXTURE] A lista está com ${units} unidade(s).${invalidLines.length ? ` Linhas inválidas: ${invalidLines.map(({ line }) => line).join(', ')}.` : ''}`);
  }
  const plan = last.tool_call_id === 'fixture_plan' ? result
    : JSON.parse(messages.findLast(({ tool_call_id }) => tool_call_id === 'fixture_plan').content);
  if (last.tool_call_id === 'fixture_plan') return call('summary', 'send_plan_summary', { plan_id: plan.planId });
  const group = plan.groups.find(({ storeId }) =>
    !messages.some(({ tool_call_id }) => tool_call_id === `fixture_${storeId}`));
  if (group) return call(group.storeId, 'send_carousel', { plan_id: plan.planId, store_id: group.storeId });
  const receipts = messages.filter(({ role, tool_call_id }) => role === 'tool' && tool_call_id?.startsWith('fixture_fixture-'))
    .flatMap(({ content }) => JSON.parse(content).receipts ?? []);
  if (receipts.some(({ status }) => status === 'failed' || status === 'unknown'))
    return answer('[FIXTURE] Houve falha ou resultado incerto em pelo menos um envio de mídia. Confira os recibos.');
  return answer('[FIXTURE] Resultado demonstrativo. Confira a mídia e os links no seu cliente.');
}
