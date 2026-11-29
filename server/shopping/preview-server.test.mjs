import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { importMerchantOffers } from './catalog-export.mjs';
import { openCatalog } from './catalog.mjs';
import { createPreviewRuntime } from './preview-server.mjs';

async function listen(config, options) {
  const runtime = createPreviewRuntime(config, options);
  await new Promise((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  return { runtime, base: `http://127.0.0.1:${runtime.server.address().port}` };
}

async function state(base, cookie) {
  const response = await fetch(`${base}/api/preview/state`, { headers: cookie ? { cookie } : {} });
  expect(response.ok).toBe(true);
  return { body: await response.json(), cookie: response.headers.get('set-cookie').split(';')[0] };
}

async function message(base, cookie, event, origin = base) {
  return fetch(`${base}/api/preview/messages`, {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: JSON.stringify(event),
  });
}

it('runs the browser chat, TXT list, scoped cards and retries on persistent sessions', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shopping-browser-'));
  const config = { dataDir, mode: 'fixture' };
  let { runtime, base } = await listen(config);
  try {
    const home = await fetch(base);
    expect(await home.text()).toContain('Teste do agente de compras');
    const first = await state(base);
    const second = await state(base);
    expect(first.cookie).not.toEqual(second.cookie);
    expect(first.body).toMatchObject({ mode: 'fixture', agent: 'commands', list: { revision: 0, items: [] } });

    const file = { messageId: 'message-one', attachment: { name: 'compras.txt', text: '2 Sol Ring\n1 Lightning Bolt\n1 Plains\n1 Ponder' } };
    const attemptedCrossOrigin = await message(base, first.cookie, file, 'https://other.test');
    expect(attemptedCrossOrigin.status).toBe(403);
    expect((await state(base, first.cookie)).body.list.items).toHaveLength(0);

    const added = await (await message(base, first.cookie, file)).json();
    expect(added.list.items.map(({ quantity }) => quantity)).toEqual([2, 1, 1, 1]);
    expect(added.messages).toEqual([expect.objectContaining({ type: 'text' })]);
    expect((await state(base, second.cookie)).body.list.items).toHaveLength(0);

    const purchase = { messageId: 'message-two', text: '/comprar' };
    const result = await (await message(base, first.cookie, purchase)).json();
    expect(result.messages.filter(({ type }) => type === 'carousel').map(({ storeId, cards }) => [storeId, cards.length]))
      .toEqual([['fixture-a', 2], ['fixture-b', 2]]);

    await runtime.close();
    ({ runtime, base } = await listen(config));
    expect((await state(base, first.cookie)).body.list.items).toEqual(added.list.items);
    expect(await (await message(base, first.cookie, purchase)).json()).toEqual(result);
    await message(base, first.cookie, { messageId: 'message-three', text: '/limpar' });
    expect((await state(base, first.cookie)).body.list.items).toHaveLength(0);
    expect((await (await message(base, first.cookie, purchase)).json()).messages).toEqual([]);
  } finally {
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('runs free-text turns through the injected language-model interface and routes buttons to tools', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shopping-browser-model-'));
  const model = async ({ messages, tools }) => {
    expect(tools.map(({ function: fn }) => fn.name)).toContain('edit_list');
    const last = messages.at(-1);
    if (last.role === 'user') {
      expect(last.content).toBe('Quero um Sol Ring');
      return { role: 'assistant', content: null, tool_calls: [
        { id: 'add', type: 'function', function: { name: 'edit_list', arguments: JSON.stringify({
          expected_revision: 0, operations: [{ type: 'add', name: 'Sol Ring', quantity: 1 }],
        }) } },
      ] };
    }
    expect(JSON.parse(last.content).items[0]).toMatchObject({ name: 'Sol Ring', quantity: 1 });
    return { role: 'assistant', content: 'Adicionei Sol Ring à lista.' };
  };
  const { runtime, base } = await listen({ dataDir, mode: 'fixture' }, { model });
  try {
    const initial = await state(base);
    expect(initial.body.agent).toBe('model');
    const added = await (await message(base, initial.cookie, { messageId: 'model-one', text: 'Quero um Sol Ring' })).json();
    expect(added.list.items).toHaveLength(1);
    const plan = await (await message(base, initial.cookie, { messageId: 'model-two', text: '/comprar' })).json();
    expect(plan.messages.some(({ type }) => type === 'image')).toBe(true);
  } finally {
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('uses imported offer quantities, prices and shop links through the same catalogue conversation', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'shopping-browser-catalog-'));
  const now = () => Date.UTC(2026, 10, 29, 16);
  const catalog = openCatalog(join(dataDir, 'catalog.sqlite'), { now });
  catalog.upsertStore({ id: 'retail', name: 'Loja de teste em catálogo', baseUrl: 'https://retail.test/' });
  const columns = 'sku,nome,edicao,numero,idioma,condicao,acabamento,preco_brl,quantidade,url,verificado_em';
  const product = 'sku-1,Sol Ring,cmm,396,en,nm,nonfoil,14.90,2,https://retail.test/produto/sol-ring,2026-11-29T15:00:00Z';
  importMerchantOffers(catalog, 'retail', Buffer.from(columns + '\n' + product), { now });
  catalog.close();
  const { runtime, base } = await listen({ dataDir, mode: 'catalog' }, { now });
  try {
    const client = await state(base);
    expect(client.body.mode).toBe('catalog');
    expect(client.body.stores[0].lastOfferImportAt).toBe(new Date(now()).toISOString());
    await message(base, client.cookie, { messageId: 'catalog-deck', text: '3 Sol Ring' });
    const result = await (await message(base, client.cookie, { messageId: 'catalog-plan', text: '/comprar' })).json();
    const text = result.messages.filter(({ type }) => type === 'text').map(({ text }) => text).join(' ');
    expect(text).toContain('2 de 3 unidades');
    expect(text).toContain('29,80');
    expect(text).toContain('https://retail.test/produto/sol-ring');
  } finally {
    await runtime.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
