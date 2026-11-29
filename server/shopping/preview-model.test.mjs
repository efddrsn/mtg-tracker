import { describe, expect, it } from 'vitest';
import { createShoppingAgent } from './agent.mjs';
import { openCatalog } from './catalog.mjs';
import { createMetaFixtureCatalog } from './meta-fixture.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';

function preview(catalog, mode) {
  const sessions = openSessions(':memory:');
  const sent = [];
  const transport = createMockTransport({ output: (message) => sent.push(message) });
  const agent = createShoppingAgent({ catalog, sessions, transport, model: createPreviewModel({ mode }) });
  let message = 0;
  return {
    sent,
    close: () => { sessions.close(); catalog.close(); },
    command: (text, attachment) => agent.receive({ conversation: 'preview-123', messageId: String(++message), text, attachment }),
  };
}

describe('shopping web preview command model', () => {
  it('imports text and attachments, edits quantities, searches a selected store and presents purchases', async () => {
    const { command, sent, close } = preview(createMetaFixtureCatalog(), 'fixture');
    try {
      expect((await command('Oi')).reply).toContain('carregar exemplo');
      expect((await command('Deck\n2 Sol Ring\n1 Lightning Bolt')).reply).toContain('Lista com 3 un.');
      expect((await command('', { name: 'extras.txt', mimeType: 'text/plain', bytes: Buffer.from('1 Plains\n') })).reply)
        .toContain('Lista com 4 un.');
      await command('/quantidade 4 Sol Ring');
      await command('/adicionar 2 Shock');
      await command('/remover #3');
      const list = (await command('ver lista')).reply;
      expect(list).toContain('4 × Sol Ring');
      expect(list).toContain('2 × Shock');
      expect(list).not.toContain('Plains');
      expect((await command('ver lojas')).reply).toContain('fixture-b');
      expect((await command('/lojas fixture-a')).reply).toContain('Lojas selecionadas: fixture-a.');
      const search = (await command('/buscar Sol Ring')).reply;
      expect(search).toContain('Sol Ring · Loja demonstrativa A');
      expect(search).toContain('https://example.com/?fixture=Sol%20Ring');
      expect((await command('/buscar Plains')).reply).toContain('Nenhuma oferta');
      expect((await command('/lojas todas')).reply).toContain('todas as lojas habilitadas');
      await command('carregar exemplo');
      sent.length = 0;
      expect((await command('/comprar')).reply).toContain('Prévia gerada para 2 lojas.');
      expect(sent[0].text).toContain('4 de 4 unidades');
      expect(sent.filter(({ type }) => type === 'carousel').map(({ storeId, cards }) => [storeId, cards.length]))
        .toEqual([['fixture-a', 2], ['fixture-b', 2]]);
      expect((await command('/limpar agora')).reply).toContain('Use /limpar');
      expect((await command('/lista')).reply).toContain('Ponder');
      await command('/limpar');
      expect((await command('/lista')).reply).toContain('Lista vazia.');
    } finally {
      close();
    }
  });

  it('uses the SQLite catalog in live mode, labels an empty offer base and leaves the fixture preset unavailable', async () => {
    const catalog = openCatalog(':memory:');
    catalog.upsertStore({ id: 'real-store', name: 'Loja real', baseUrl: 'https://example.org' });
    const { command, sent, close } = preview(catalog, 'live');
    try {
      expect((await command('carregar exemplo')).reply).not.toContain('[FIXTURE]');
      expect((await command('/lista')).reply).toContain('Lista vazia.');
      expect((await command('/importar 2 Sol Ring')).reply).toContain('Lista com 2 un.');
      expect((await command('/lojas real-store')).reply).toContain('real-store');
      expect((await command('/buscar')).reply).toContain('Nenhuma oferta');
      expect((await command('/comprar')).reply).toContain('Nenhuma oferta utilizável');
      expect(sent.some(({ text }) => text?.includes('0 de 2 unidades'))).toBe(true);
    } finally {
      close();
    }
  });
});
