import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openCatalog } from './catalog.mjs';
import { runCatalogCrawl } from './catalog-crawl.mjs';
import { LigaStorefrontConnector } from './liga-storefront.mjs';
import { createShoppingAgent } from './agent.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { storePresentation } from './presentation.mjs';
import { openSessions } from './sessions.mjs';

const answer = (content) => ({ role: 'assistant', content });
function call(id, name, args = {}) {
  return { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
const time = Date.UTC(2026, 10, 28, 20);
const baseOffer = {
  rawSet: 'Dominaria', setCode: 'dom', condition: 'nm', language: 'en', finish: 'nonfoil',
  priceCents: 399, currency: 'BRL', quantity: 4, availability: 'in_stock', freshness: 'fresh',
  lastVerifiedAt: new Date(time).toISOString(),
};
const offer = (id, storeId, rawName) => ({ ...baseOffer, id, storeId, storeName: storeId.toUpperCase(), rawName,
  imageUrl: `https://images.scryfall.io/${id}.jpg`, sourceUrl: `https://${storeId}.test/card/${id}` });
const offers = [offer('bolt', 'a', 'Lightning Bolt'), offer('shock', 'a', 'Shock'), offer('bolt-b', 'b', 'Lightning Bolt')];

function catalog() {
  return {
    listStores: () => [{ id: 'a', enabled: true }, { id: 'b', enabled: true }],
    resolveCards: () => ({ status: 'unmatched', candidates: [] }),
    searchOffers: (_items, { storeIds }) => offers.filter(({ storeId }) => storeIds.includes(storeId)),
  };
}

const received = (messageId, text, extra = {}) => ({ conversation: 'buyer-a', messageId, text, ...extra });
const last = (messages) => JSON.parse(messages.at(-1).content);

describe('shopping agent', () => {
  it('imports the exact TXT, edits and scopes the list, sends a carousel, and guards delivery retries and old revisions', async () => {
    const sessions = openSessions(':memory:', { now: () => time });
    const sent = [];
    const transport = createMockTransport({ output: (message) => sent.push(message) });
    let oldPlan;
    const model = async ({ messages }) => {
      const message = messages.at(-1);
      const user = messages.findLast(({ role }) => role === 'user').content;
      if (user.startsWith('Importe')) {
        if (message.role === 'user') return call('import', 'import_attachment', { mode: 'merge', expected_revision: 0 });
        expect(last(messages).items.map(({ name, quantity }) => [name, quantity])).toEqual([['Lightning Bolt', 2], ['Shock', 1]]);
        return answer('Importei 3 unidades.');
      }
      if (user === 'Busque na loja A') {
        if (message.role === 'user') return call('preferences', 'set_preferences', { patch: { storeIds: ['a'] }, expected_revision: 1 });
        if (message.tool_call_id === 'preferences') {
          const { items, revision } = last(messages);
          return call('edit', 'edit_list', { expected_revision: revision, operations: [{ type: 'update', item_id: items[0].id, quantity: 3 }] });
        }
        if (message.tool_call_id === 'edit') {
          const { listId, revision } = last(messages);
          return call('optimize', 'optimize_purchase', { list_id: listId, revision });
        }
        if (message.tool_call_id === 'optimize') {
          const plan = last(messages);
          expect(plan.fulfilledUnits).toBe(4);
          expect(plan.storeIds).toEqual(['a']);
          expect(plan.groups.map(({ storeId }) => storeId)).toEqual(['a']);
          oldPlan = plan.planId;
          return call('summary', 'send_plan_summary', { plan_id: oldPlan });
        }
        if (message.tool_call_id === 'summary') return call('carousel', 'send_carousel', { plan_id: oldPlan, store_id: 'a' });
        expect(last(messages).receipts[0].status).toBe('simulated');
        return answer('Mostrei as ofertas.');
      }
      if (message.role === 'user') return call('invalidate', 'edit_list', {
        expected_revision: 3, operations: [{ type: 'add', name: 'Forest', quantity: 1 }],
      });
      if (message.tool_call_id === 'invalidate') return call('old', 'send_carousel', { plan_id: oldPlan, store_id: 'a' });
      expect(last(messages).error).toMatch(/plano mudou/);
      return answer('Calcule novamente.');
    };
    const agent = createShoppingAgent({ catalog: catalog(), sessions, model, transport, now: () => time });
    try {
      const importEvent = received('m1', 'Importe o arquivo.', {
        attachment: { name: 'cartas.txt', mimeType: 'text/plain', bytes: Buffer.from('Deck\r\n2 Lightning Bolt\r\n1 Shock\r\n') },
      });
      const [first, second] = await Promise.all([agent.receive(importEvent), agent.receive(importEvent)]);
      expect(first).toEqual(second);
      expect(sent).toHaveLength(1);
      await agent.receive(received('m2', 'Busque na loja A'));
      const [carousel] = sent.filter(({ type }) => type === 'carousel');
      expect(carousel.cards.map(({ url }) => url)).toEqual(['https://a.test/card/bolt', 'https://a.test/card/shock']);
      expect(carousel.header).toContain('4 un.');
      await agent.receive(received('m3', 'Edite e mostre novamente'));
      expect(sent.filter(({ type }) => type === 'carousel')).toHaveLength(1);
    } finally {
      sessions.close();
    }
  });

  it('keeps a conversation isolated across restarts, resets without replaying old messages, and expires idle lists', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'shopping-session-'));
    const path = join(folder, 'sessions.sqlite');
    let clock = time;
    const now = () => clock;
    const ttlMs = 1000;
    let sessions = openSessions(path, { now, ttlMs });
    const sent = [];
    const transport = createMockTransport({ output: (message) => sent.push(message) });
    const model = async ({ messages }) => {
      const message = messages.at(-1);
      if (message.role === 'tool') return answer(String(last(messages).items?.length ?? 0));
      if (message.content === 'Adicionar') return call('edit', 'edit_list', { expected_revision: 0, operations: [{ type: 'add', name: 'Forest', quantity: 1 }] });
      if (message.content === 'Reiniciar') return call('reset', 'start_session');
      return call('get', 'get_list');
    };
    const createAgent = () => createShoppingAgent({ catalog: catalog(), sessions, model, transport, now });
    try {
      let agent = createAgent();
      const added = received('m1', 'Adicionar');
      expect((await agent.receive(added)).reply).toBe('1');
      sessions.close();
      sessions = openSessions(path, { now, ttlMs });
      agent = createAgent();
      expect((await agent.receive(received('m2', 'Liste'))).reply).toBe('1');
      expect((await agent.receive(received('m1', 'Liste', { conversation: 'buyer-b' }))).reply).toBe('0');
      expect((await agent.receive(received('m3', 'Reiniciar'))).reply).toBe('0');
      expect(await agent.receive(added)).toEqual({ duplicate: true });
      expect((await agent.receive(received('m4', 'Adicionar'))).reply).toBe('1');
      clock += ttlMs + 1;
      expect((await agent.receive(received('m5', 'Liste'))).reply).toBe('0');
    } finally {
      sessions.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each([[1, ['image']], [2, ['carousel:2']], [10, ['carousel:10']], [11, ['carousel:9', 'carousel:2']]])(
    'formats %i published cards using the simulated media limits', (count, expected) => {
      const allocations = Array.from({ length: count }, (_, index) => ({
        offer: offer(`card-${index}`, 'a', `Card ${index}`), quantity: 1,
      }));
      const presentations = storePresentation({ groups: [{ storeId: 'a', storeName: 'A', allocations }] }, { store_id: 'a' });
      expect(presentations.map(({ type, cards }) => cards ? `${type}:${cards.length}` : type)).toEqual(expected);
    },
  );

  it('marks unresolved image and keeps canonical store link in text fallback', () => {
    const allocation = { offer: { ...offers[0], imageUrl: null }, quantity: 2 };
    const [message] = storePresentation({ groups: [{ storeId: 'a', storeName: 'A', allocations: [allocation] }] }, { store_id: 'a' });
    expect(message).toMatchObject({ type: 'text', storeId: 'a' });
    expect(message.text).toContain('Imagem indisponível');
    expect(message.text).toContain('https://a.test/card/bolt');
  });
});

it('runs the storefront parser through SQLite, the list, the optimizer and retailer-link presentation', async () => {
  let clock = Date.now();
  const now = () => clock;
  const wait = async (ms) => { clock += ms; };
  const database = openCatalog(':memory:', { now });
  const sessions = openSessions(':memory:', { now });
  const fixture = readFileSync(new URL('./fixtures/liga-storefront-variants.html', import.meta.url));
  const connector = new LigaStorefrontConnector({ fetcher: async () => new Response(fixture) });
  database.upsertStore({ id: 'a', name: 'Loja A', baseUrl: 'https://a.test', crawlPolicy: { minUsableRatio: 0.2 } });
  database.putCards([{ id: 'card-a', name: 'Anel Solar', oracle_id: 'oracle-a', set: 'cmm',
    set_name: 'Commander Masters', collector_number: '396', lang: 'en',
    image_uris: { normal: 'https://images.scryfall.io/fixture.jpg' } }]);
  const sent = [];
  const transport = createMockTransport({ output: (message) => sent.push(message) });
  const model = async ({ messages }) => {
    const step = messages.at(-1);
    if (step.role === 'user') return call('import', 'import_list', { mode: 'replace', text: '3 Anel Solar', expected_revision: 0 });
    if (step.tool_call_id === 'import') {
      const { listId, revision } = last(messages);
      return call('plan', 'optimize_purchase', { list_id: listId, revision });
    }
    if (step.tool_call_id === 'plan') {
      const { planId, fulfilledUnits, missing } = last(messages);
      expect(fulfilledUnits).toBe(2);
      expect(missing[0].quantity).toBe(1);
      return call('display', 'send_carousel', { plan_id: planId, store_id: 'a' });
    }
    return answer('Consulte o link da loja.');
  };
  try {
    expect((await runCatalogCrawl(database, connector, 'a', { now, wait })).status).toBe('complete');
    expect((await runCatalogCrawl(database, connector, 'a', { type: 'full', now, wait })).status).toBe('complete');
    const agent = createShoppingAgent({ catalog: database, sessions, transport, model, now });
    await agent.receive(received('m1', 'Importe e encontre as cartas.'));
    expect(sent[0].type).toBe('image');
    expect(sent[0].imageUrl).toBe('https://images.scryfall.io/fixture.jpg');
    expect(sent[0].caption).toContain('https://a.test/?view=ecom/item&refid=sample#variant-7');
  } finally {
    sessions.close();
    database.close();
  }
});
