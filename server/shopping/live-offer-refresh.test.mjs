import { expect, it, vi } from 'vitest';
import { createShoppingAgent } from './agent.mjs';
import { openCatalog } from './catalog.mjs';
import { importLigaCapture } from './liga-capture.mjs';
import { LigaStorefrontConnector } from './liga-storefront.mjs';
import { createLiveOfferRefresh } from './live-offer-refresh.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';

const name = 'Sol Ring';
const stores = [
  { id: 'shop-a', name: 'Loja A', baseUrl: 'https://a.example/' },
  { id: 'shop-b', name: 'Loja B', baseUrl: 'https://b.example/' },
];
const productPath = '?view=ecom/item&refid=known';
const productHtml = (price, quantity, title = name) => `<h1>${title}</h1>
  <div class="table-cards-row" data-variant-id="sku-1">
    <div class="qty">${quantity}</div><div class="card-preco">R$ ${price}</div>
  </div>`;

it('refreshes both known Liga products and excludes their prior offers after a failed recheck', async () => {
  let offset = 0;
  const now = () => Date.now() + offset;
  const catalog = openCatalog(':memory:', { now });
  const sessions = openSessions(':memory:', { now });
  const output = [];
  let rejectRefresh = false;
  const fetcher = vi.fn(async (url) => {
    expect(url.searchParams.get('view')).toBe('ecom/item');
    expect(url.searchParams.get('refid')).toBe('known');
    if (url.hostname === 'a.example') {
      return rejectRefresh ? new Response('Forbidden', { status: 403 })
        : new Response(productHtml('12,50', '1 unid.'));
    }
    expect(url.hostname).toBe('b.example');
    return new Response(productHtml('15,50', '2 unid.', rejectRefresh ? 'Another Card' : name));
  });
  try {
    for (const store of stores) {
      catalog.upsertStore({ ...store, crawlPolicy: {
        selectiveVerified: true, selectiveBootstrap: true, requireLiveRecheck: true,
      } });
      importLigaCapture(catalog, store.id, Buffer.from(productHtml('11,00', '10 unid.')), {
        url: store.baseUrl + productPath, name, observedAt: new Date(now() - 1000).toISOString(), now,
      });
    }
    const initialOffers = catalog.searchOffers([{ name }]);
    const refreshOffers = createLiveOfferRefresh({ catalog, now, ligaConnector: new LigaStorefrontConnector({ fetcher, now }) });
    const agent = createShoppingAgent({
      catalog, sessions, now, refreshOffers, model: createPreviewModel({ mode: 'live' }),
      transport: createMockTransport({ output: message => output.push(message) }),
    });
    const send = (messageId, text) => agent.receive({ conversation: 'test', messageId, text });
    await send('add', '/adicionar 3 Sol Ring');
    const search = await send('search', '/buscar Sol Ring');
    expect(search.reply).toContain('1 em estoque');
    expect(search.reply).toContain('2 em estoque');
    expect(fetcher).toHaveBeenCalledTimes(2);

    const observed = catalog.searchOffers([{ name }]);
    expect(observed.map(offer => offer.id)).toEqual(initialOffers.map(offer => offer.id));
    expect(observed.map(offer => offer.evidenceKind)).toEqual(['direct_http', 'direct_http']);
    expect(catalog.listStores().every(store => !store.lastCompleteRun)).toBe(true);
    await send('buy', '/comprar');
    expect(output.some(message => /3 de 3 unidades.*43,50/.test(message.text ?? ''))).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);

    offset += 31_000;
    const { planId } = sessions.get('test').plan;
    const resend = createShoppingAgent({
      catalog, sessions, now, refreshOffers, transport: createMockTransport(),
      model({ messages }) {
        const last = messages.at(-1);
        if (last.role === 'tool') return { role: 'assistant', content: JSON.parse(last.content).error };
        return { role: 'assistant', content: null, tool_calls: [{
          id: 'resend', type: 'function',
          function: { name: 'send_plan_summary', arguments: JSON.stringify({ plan_id: planId }) },
        }] };
      },
    });
    const expired = await resend.receive({ conversation: 'test', messageId: 'resend', text: 'reenviar plano' });
    expect(expired.reply).toContain('A confirmação de preço e estoque venceu.');
    rejectRefresh = true;
    const failed = await send('search-again', '/buscar Sol Ring');
    expect(failed.reply).toContain('preço e estoque sem confirmação atual');
    expect(failed.reply).not.toMatch(/12,50|15,50|\d em estoque/);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(catalog.searchOffers([{ name }])).toEqual(observed);
    output.length = 0;
    await send('buy-again', '/comprar');
    expect(output.some(message => message.text?.includes('0 de 3 unidades'))).toBe(true);
    expect(output.some(message => message.text?.includes('Preços e estoque sem confirmação atual'))).toBe(true);
    expect(fetcher.mock.calls.filter(([url]) => url.hostname === 'a.example')).toHaveLength(2);
  } finally {
    sessions.close();
    catalog.close();
  }
});

it('applies the per-store request budget only to products that need rechecking', async () => {
  let time = Date.now();
  const now = () => time;
  const catalog = openCatalog(':memory:', { now });
  const store = stores[0];
  const items = ['Sol Ring', 'Ponder', 'Opt'].map(name => ({ name }));
  const fetcher = vi.fn(async url => {
    const { name } = items[Number(url.searchParams.get('refid'))];
    time += 3001;
    return new Response(productHtml('12,50', '2 unid.', name));
  });
  try {
    catalog.upsertStore({ ...store, crawlPolicy: {
      selectiveVerified: true, selectiveBootstrap: true, requireLiveRecheck: true,
    } });
    items.forEach(({ name }, index) => importLigaCapture(catalog, store.id,
      Buffer.from(productHtml('12,50', '2 unid.', name)), {
        url: `${store.baseUrl}?view=ecom/item&refid=${index}`,
        name, observedAt: new Date(now() - 1000).toISOString(), now,
      }));
    const refresh = createLiveOfferRefresh({ catalog, now, ligaConnector: new LigaStorefrontConnector({ fetcher, now }) });
    const request = { items, storeIds: [store.id] };

    const first = await refresh(request);
    expect(first.status).toBe('partial');
    expect(first.verifiedOffers).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    const result = await refresh(request);
    expect(result.status).toBe('complete');
    expect(result.verifiedOffers).toHaveLength(3);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    catalog.close();
  }
});
