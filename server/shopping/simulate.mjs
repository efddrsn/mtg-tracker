import { readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { openCatalog } from './catalog.mjs';
import { openSessions } from './sessions.mjs';
import { createShoppingAgent } from './agent.mjs';
import { createMockTransport } from './mock-transport.mjs';
import { createShoppingModel } from './model.mjs';

const model = createShoppingModel({
  model: process.env.SHOPPING_MODEL,
  apiKey: process.env.SHOPPING_MODEL_API_KEY,
  endpoint: process.env.SHOPPING_MODEL_ENDPOINT,
});
const data = process.env.SHOPPING_DATA_DIR ?? '.shopping-data';
const catalog = openCatalog(join(data, 'catalog.sqlite'));
const sessions = openSessions(join(data, 'sessions.sqlite'), {
  ttlMs: Number(process.env.SHOPPING_SESSION_HOURS ?? 24) * 3_600_000,
});
const transport = createMockTransport({ output: ({ idempotencyKey: _key, ...message }) => {
  console.log(JSON.stringify({ status: 'simulated', ...message }, null, 2));
} });
const agent = createShoppingAgent({ catalog, sessions, model, transport });
const conversation = process.env.SHOPPING_CONVERSATION ?? 'simulador-local';
const tty = createInterface({ input: process.stdin, output: process.stderr });
try {
  console.error('Simulador local. Digite uma mensagem ou /txt caminho-do-arquivo.txt. Use Ctrl+D para sair.');
  for await (const line of tty) {
    if (!line.trim()) continue;
    try {
      const path = line.startsWith('/txt ') ? line.slice(5).trim() : null;
      const attachment = path ? { name: basename(path), mimeType: 'text/plain', bytes: await readFile(path) } : undefined;
      const text = path ? 'Importe a decklist anexada, mesclando com a lista atual.' : line;
      await agent.receive({ conversation, messageId: randomUUID(), text, attachment });
    } catch (error) {
      console.error(error.message);
    }
  }
} finally {
  tty.close();
  sessions.close();
  catalog.close();
}
