import { describe, expect, it } from 'vitest';
import { createShoppingChannels } from './channels.mjs';
import { openSessions } from './sessions.mjs';

function tool(name, args) {
  return { role: 'assistant', content: null, tool_calls: [{ id: name, type: 'function',
    function: { name, arguments: JSON.stringify(args) } }] };
}

const answer = (content) => ({ role: 'assistant', content });

describe('shopping channels', () => {
  it('isolates identical users and message IDs across channels, accounts and recipients', async () => {
    const sessions = openSessions(':memory:');
    const catalog = { resolveCards: () => ({ status: 'unmatched' }) };
    const uploads = [];
    const model = async ({ messages }) => {
      const latest = messages.at(-1);
      if (latest.role === 'tool') return answer(JSON.parse(latest.content).items[0].name);
      if (latest.content.startsWith('O usuário enviou um documento TXT'))
        return tool('import_attachment', { mode: 'merge', expected_revision: 0 });
      return tool('edit_list', { expected_revision: 0,
        operations: [{ type: 'add', name: latest.content, quantity: 1 }] });
    };
    const transport = { send(message) { uploads.push(message); return { status: 'simulated' }; } };
    const registry = createShoppingChannels({ catalog, sessions, model });
    const preview = registry.register({ id: 'preview', transport });
    const terminal = registry.register({ id: 'terminal', transport });
    const recipient = 'user:1';
    const event = { recipient, messageId: 'message-1' };
    try {
      expect(preview.getList({ recipient })).toBeNull();
      const attachment = { name: 'list.txt', mimeType: 'text/plain', bytes: Buffer.from('2 Island\r\n') };
      await Promise.all([
        preview.receive({ ...event, text: ' Plains ' }),
        preview.receive({ ...event, account: 'account:1', attachment }),
        preview.receive({ ...event, recipient: 'user:2', text: 'Mountain' }),
        terminal.receive({ ...event, text: 'Swamp' }),
      ]);

      expect(preview.getList({ recipient }).items).toMatchObject([{ name: 'Plains', quantity: 1 }]);
      expect(preview.getList({ recipient, account: 'account:1' }).items).toMatchObject([{ name: 'Island', quantity: 2 }]);
      expect(preview.getList({ recipient: 'user:2' }).items).toMatchObject([{ name: 'Mountain', quantity: 1 }]);
      expect(terminal.getList({ recipient }).items).toMatchObject([{ name: 'Swamp', quantity: 1 }]);
      expect(uploads).toEqual(expect.arrayContaining([
        expect.objectContaining({ text: 'Plains', route: { channel: 'preview', account: null, recipient } }),
        expect.objectContaining({ text: 'Island', route: { channel: 'preview', account: 'account:1', recipient } }),
        expect.objectContaining({ text: 'Mountain', route: { channel: 'preview', account: null, recipient: 'user:2' } }),
        expect.objectContaining({ text: 'Swamp', route: { channel: 'terminal', account: null, recipient } }),
      ]));
      expect(new Set(uploads.map(({ conversation }) => conversation)).size).toBe(4);

      const restarted = createShoppingChannels({ catalog, sessions, model }).register({ id: 'preview', transport });
      expect(restarted.getList({ recipient })).toEqual(preview.getList({ recipient }));
      expect((await restarted.receive({ ...event, text: 'Forest' })).reply).toBe('Plains');
      expect(uploads).toHaveLength(4);
    } finally {
      sessions.close();
    }
  });

  it('rejects duplicate channel registration and noncanonical routing IDs', () => {
    const registry = createShoppingChannels({});
    const transport = { send() {} };
    const channel = registry.register({ id: 'preview', transport });
    expect(() => registry.register({ id: 'preview', transport })).toThrow(/Canal já registrado/);
    expect(() => channel.getList({ recipient: ' user ' })).toThrow(/Identificador/);
  });
});
