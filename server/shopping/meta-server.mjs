import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createShoppingAgent } from './agent.mjs';
import { openCatalog } from './catalog.mjs';
import { createMetaFixtureCatalog, metaFixtureModel } from './meta-fixture.mjs';
import { createMetaTransport, metaCallbackData } from './meta-transport.mjs';
import { createMetaWebhook } from './meta-webhook.mjs';
import { createShoppingModel } from './model.mjs';
import { openSessions } from './sessions.mjs';

const EVENT_PATH = '/webhooks/whatsapp';
const required = ['SHOPPING_META_PHONE_NUMBER_ID', 'SHOPPING_META_ACCESS_TOKEN', 'SHOPPING_META_APP_SECRET',
  'SHOPPING_META_VERIFY_TOKEN', 'SHOPPING_META_ALLOWED_RECIPIENTS'];

export function metaConfiguration(env = process.env) {
  if (env.SHOPPING_META_TEST_MODE !== '1') throw new Error('Configure SHOPPING_META_TEST_MODE=1 com o número de teste da Meta.');
  const missing = required.filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`Configuração Meta ausente: ${missing.join(', ')}.`);
  const mode = env.SHOPPING_META_MODE ?? 'fixture';
  const port = Number(env.PORT ?? 3848);
  const ttlMs = Number(env.SHOPPING_SESSION_HOURS ?? 24) * 3_600_000;
  if (!['fixture', 'agent'].includes(mode) || !Number.isInteger(port) || port < 1 || port > 65_535
    || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error('Configuração do processo de teste inválida.');
  return {
    mode, port, ttlMs, host: env.SHOPPING_META_HOST ?? '127.0.0.1',
    data: env.SHOPPING_DATA_DIR ?? '.shopping-data',
    phoneNumberId: env.SHOPPING_META_PHONE_NUMBER_ID.trim(), accessToken: env.SHOPPING_META_ACCESS_TOKEN.trim(),
    allowedRecipients: env.SHOPPING_META_ALLOWED_RECIPIENTS, appSecret: env.SHOPPING_META_APP_SECRET.trim(),
    verifyToken: env.SHOPPING_META_VERIFY_TOKEN.trim(), graphVersion: env.SHOPPING_META_GRAPH_VERSION,
    model: { model: env.SHOPPING_MODEL, apiKey: env.SHOPPING_MODEL_API_KEY, endpoint: env.SHOPPING_MODEL_ENDPOINT },
  };
}

export function createMetaShoppingRuntime(config, { now = Date.now, logger = () => {}, fetcher } = {}) {
  const upstream = createMetaTransport({ ...config, fetcher });
  const model = config.mode === 'agent' ? createShoppingModel(config.model) : metaFixtureModel;
  const catalog = config.mode === 'agent' ? openCatalog(join(config.data, 'catalog.sqlite'), { now }) : createMetaFixtureCatalog(now);
  let sessions;
  let webhook;
  const transport = {
    ...upstream,
    async send(message) {
      if (!webhook.canSend(message)) return { status: 'failed', reason: 'window_closed' };
      const opaque = metaCallbackData(message.idempotencyKey);
      const previous = webhook.getDelivery({ opaque });
      if (previous) {
        const status = { sent: 'accepted', read: 'delivered' }[previous.status] ?? previous.status;
        return { status, ...(previous.messageId ? { id: previous.messageId } : {}), callbackData: opaque };
      }
      const recipient = message.conversation.slice(`meta:${config.phoneNumberId}:`.length);
      webhook.registerOutbound({ opaque, recipient });
      const receipt = await upstream.send(message);
      if (receipt.id) webhook.registerOutbound({ opaque, recipient, messageId: receipt.id });
      if (receipt.status === 'failed') webhook.recordOutboundFailure?.({ opaque, recipient, errorCode: receipt.errorCode });
      if (receipt.status === 'failed' || receipt.status === 'unknown') {
        logger({ event: 'meta_send_result', type: message.type, status: receipt.status, reason: receipt.reason });
      }
      return receipt;
    },
  };
  try {
    const stem = config.mode === 'fixture' ? 'meta-fixture' : 'meta-agent';
    sessions = openSessions(join(config.data, `${stem}-sessions.sqlite`), { now, ttlMs: config.ttlMs });
    const agent = createShoppingAgent({ catalog, sessions, model, transport, now });
    webhook = createMetaWebhook({ ...config, databasePath: join(config.data, `${stem}-inbox.sqlite`), agent, transport, now, logger });
  } catch (error) {
    sessions?.close();
    catalog.close();
    throw error;
  }

  function response(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  }
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    if (!req.url?.startsWith('/')) return response(res, 400, { error: 'Bad request' });
    const url = new URL('http://localhost' + req.url);
    if (req.method === 'GET' && url.pathname === '/health') return response(res, 200, { status: 'ok' });
    if (url.pathname !== EVENT_PATH) return response(res, 404, { error: 'Not found' });
    void webhook.httpHandler(req, res, url).catch(() => {
      logger({ event: 'meta_webhook_http_error' });
      if (!res.headersSent) response(res, 503, { error: 'Unavailable' });
      else res.end();
    });
  });
  let stopping;
  return {
    server,
    processPending: webhook.processPending,
    diagnostics: webhook.diagnostics,
    close() {
      stopping ??= (async () => {
        const stopped = new Promise((resolve) => server.close(resolve));
        await webhook.close();
        await stopped;
        sessions.close();
        catalog.close();
      })();
      return stopping;
    },
  };
}

async function main() {
  const config = metaConfiguration();
  const logger = (event) => console.log(JSON.stringify(event));
  const runtime = createMetaShoppingRuntime(config, { logger });
  if (process.argv[2] === '--status') {
    logger(runtime.diagnostics());
    await runtime.close();
    return;
  }
  try {
    await new Promise((resolve, reject) => {
      runtime.server.once('error', reject);
      runtime.server.listen(config.port, config.host, resolve);
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }
  logger({ event: 'meta_webhook_started', port: config.port, path: EVENT_PATH, mode: config.mode });
  let timer;
  let stopping = false;
  async function poll() {
    try {
      const report = await runtime.processPending();
      if (report.processed) logger({ event: 'meta_inbox_batch', ...report, ...runtime.diagnostics() });
    } catch {
      logger({ event: 'meta_inbox_error' });
    } finally {
      if (!stopping) timer = setTimeout(poll, 500);
    }
  }
  async function shutdown() {
    stopping = true;
    clearTimeout(timer);
    await runtime.close();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await poll();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
