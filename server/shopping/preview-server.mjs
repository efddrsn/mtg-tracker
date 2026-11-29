import { randomBytes, timingSafeEqual } from 'node:crypto';
import { importLigaCapture, maxCaptureBytes } from './liga-capture.mjs';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { openCatalog } from './catalog.mjs';
import { createShoppingChannels } from './channels.mjs';
import { createFixtureCatalog } from './fixture-catalog.mjs';
import { createShoppingModel } from './model.mjs';
import { createPreviewModel } from './preview-model.mjs';
import { openSessions } from './sessions.mjs';
import { createLiveOfferRefresh } from './live-offer-refresh.mjs';

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/preview.css': ['preview.css', 'text/css; charset=utf-8'],
  '/preview.js': ['preview.js', 'text/javascript; charset=utf-8'],
};
const policy = "default-src 'self'; img-src 'self' https:; object-src 'none'; base-uri 'none'; form-action 'self'";
const cookie = 'mtg_preview_recipient';
const maxInputBytes = 65_536;
const maxRequestBytes = 512_000;
const defaultTtl = 24 * 60 * 60 * 1000;
const messageIdPattern = /^[a-zA-Z0-9_-]{8,128}$/;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function previewConfiguration(env = process.env) {
  const mode = env.SHOPPING_PREVIEW_MODE ?? 'fixture';
  const port = Number(env.PORT ?? 3847);
  const ttlMs = Number(env.SHOPPING_SESSION_HOURS ?? 24) * 3_600_000;
  const bind = env.SHOPPING_PREVIEW_HOST ?? '127.0.0.1';
  const origin = env.SHOPPING_PREVIEW_ORIGIN ? new URL(env.SHOPPING_PREVIEW_ORIGIN).origin : null;
  const portal = env.SHOPPING_PREVIEW_PORTAL === '1';
  if (env.SHOPPING_LIVE_REFRESH === '1' && !['localhost','127.0.0.1','::1'].includes(bind) && !env.SHOPPING_PREVIEW_KEY) throw new Error('Defina SHOPPING_PREVIEW_KEY antes de expor consultas externas ao catálogo.');
  const model = env.SHOPPING_MODEL
    ? { apiKey: env.SHOPPING_MODEL_API_KEY, model: env.SHOPPING_MODEL, endpoint: env.SHOPPING_MODEL_ENDPOINT }
    : null;
  if (!['fixture', 'catalog'].includes(mode) || !Number.isInteger(port) || port < 1 || port > 65535
    || !Number.isSafeInteger(ttlMs) || ttlMs < 1000 || (origin && !/^https?:\/\//.test(origin)))
    throw new Error('Configuração da conversa temporária inválida.');
  if (model && !['localhost', '127.0.0.1', '::1'].includes(bind) && !env.SHOPPING_PREVIEW_KEY)
    throw new Error('Defina SHOPPING_PREVIEW_KEY ao expor uma prévia com modelo a outras máquinas.');
  if(env.SHOPPING_CAPTURE_KEY && env.SHOPPING_CAPTURE_KEY.length<32) throw new Error('Chave de captura muito curta.');
  return { mode, port, ttlMs, bind, origin, portal, model, captureKey:env.SHOPPING_CAPTURE_KEY, liveRefresh: env.SHOPPING_LIVE_REFRESH === '1', key: env.SHOPPING_PREVIEW_KEY, dataDir: env.SHOPPING_DATA_DIR ?? '.shopping-data' };
}

function openOutbox(path, now, ttlMs) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS browser_output (
      recipient TEXT NOT NULL,
      message_id TEXT NOT NULL,
      delivery_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload TEXT NOT NULL,
      UNIQUE(recipient, delivery_key)
    );
    CREATE INDEX IF NOT EXISTS browser_output_message ON browser_output(recipient, message_id);
    CREATE INDEX IF NOT EXISTS browser_output_expiry ON browser_output(created_at);
  `);
  const save = db.prepare('INSERT OR IGNORE INTO browser_output VALUES (?, ?, ?, ?, ?)');
  const get = db.prepare('SELECT payload FROM browser_output WHERE recipient = ? AND message_id = ? ORDER BY rowid');
  const clear = db.prepare('DELETE FROM browser_output WHERE recipient = ? AND message_id != ?');
  const prune = db.prepare('DELETE FROM browser_output WHERE created_at <= ?');
  return {
    close: () => db.close(),
    prune: () => prune.run(now() - ttlMs),
    clear: (recipient, messageId) => clear.run(recipient, messageId),
    list: (recipient, messageId) => get.all(recipient, messageId).map(({ payload }) => JSON.parse(payload)),
    transport: {
      capabilities: { minCards: 2, maxCards: 10, maxTextLength: 4096 },
      send({ type, route, messageId, idempotencyKey, ...content }) {
        const { text, imageUrl, caption, storeId, header, cards } = content;
        if (!['text', 'image', 'carousel'].includes(type)) return { status: 'failed' };
        const message = { type, text, imageUrl, caption, storeId, header, cards };
        save.run(route.recipient, messageId, idempotencyKey, now(), JSON.stringify(message));
        return { status: 'accepted', id: idempotencyKey };
      },
    },
  };
}

function sameOrigin(req, { origin, portal }) {
  try {
    const sender = new URL(req.headers.origin ?? '');
    if (origin) return sender.origin === origin;
    if (portal) return sender.protocol === 'https:' && req.headers['sec-fetch-site'] === 'same-origin';
    return sender.protocol === 'http:' && sender.host === req.headers.host
      && ['localhost', '127.0.0.1', '[::1]'].includes(sender.hostname);
  } catch {
    return false;
  }
}

function browserRecipient(req, res, config) {
  const cookieEntry = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(cookie + '='));
  const value = cookieEntry?.slice(cookie.length + 1);
  const recipient = /^[a-f0-9]{48}$/.test(value ?? '') ? value : randomBytes(24).toString('hex');
  const secure = config.portal || config.origin?.startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${cookie}=${recipient}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(config.ttlMs / 1000)}${secure}`);
  return recipient;
}

function equalSecret(a,b){
  const x=Buffer.from(String(a??'')), y=Buffer.from(String(b??''));
  return x.length===y.length && timingSafeEqual(x,y);
}
async function readCapture(req){
 if(req.headers['content-type']?.split(';')[0]!=='application/json')throw new RequestError(415,'Envie JSON.');
 const limit=maxCaptureBytes+16384;
 if(Number(req.headers['content-length'])>limit)throw new RequestError(413,'Captura muito grande.');
 const chunks=[];let size=0;
 for await(const part of req.iterator({destroyOnReturn:false})){size+=part.length;if(size>limit)throw new RequestError(413,'Captura muito grande.');chunks.push(part);}
 let payload;
 try{payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw new RequestError(400,'Captura inválida.');}
 if(!payload||typeof payload!=='object'||typeof payload.html!=='string'||typeof payload.storeId!=='string'||typeof payload.url!=='string'||typeof payload.name!=='string'||typeof payload.observedAt!=='string'||(payload.dryRun!==undefined&&typeof payload.dryRun!=='boolean'))throw new RequestError(400,'Captura inválida.');
 return payload;
}

async function readEvent(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new RequestError(415, 'Envie a mensagem em JSON.');
  if (Number(req.headers['content-length']) > maxRequestBytes) throw new RequestError(413, 'Mensagem muito grande.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxRequestBytes) throw new RequestError(413, 'Mensagem muito grande.');
    chunks.push(chunk);
  }
  let request;
  try {
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Mensagem inválida.');
  }
  const { messageId, text, attachment } = request ?? {};
  if (typeof messageId !== 'string' || !messageIdPattern.test(messageId)
    || (text !== undefined && (typeof text !== 'string' || Buffer.byteLength(text) > maxInputBytes)))
    throw new RequestError(400, 'Mensagem inválida.');
  let file;
  if (attachment !== undefined) {
    const { name, text: contents } = attachment ?? {};
    if (typeof name !== 'string' || name.length > 240 || !/\.txt$/i.test(name) || /[\/\\\x00-\x1f\x7f]/.test(name)
      || typeof contents !== 'string' || !contents.trim() || Buffer.byteLength(contents) > maxInputBytes)
      throw new RequestError(400, 'Envie um TXT em UTF-8 de até 64 KB.');
    file = { name, mimeType: 'text/plain', bytes: Buffer.from(contents, 'utf8') };
  }
  if (!text?.trim() && !file) throw new RequestError(400, 'Digite uma mensagem ou anexe um TXT.');
  return { messageId, text: text?.trim(), attachment: file };
}

export function createPreviewRuntime(config, { now = Date.now, logger = () => {}, catalog: suppliedCatalog, model: suppliedModel } = {}) {
  const options = { ttlMs: defaultTtl, ...config };
  const { mode, dataDir, ttlMs } = options;
  const model = suppliedModel ?? (options.model ? createShoppingModel(options.model) : null);
  const commands = createPreviewModel({ mode: mode === 'fixture' ? 'fixture' : 'live' });
  const languageModel = model ? (input) => {
    const text = input.messages.findLast(({ role }) => role === 'user').content;
    return /^(?:\/|carregar exemplo\s*$)/i.test(text) ? commands(input) : model(input);
  } : commands;
  const catalog = suppliedCatalog ?? (mode === 'fixture' ? createFixtureCatalog(now) : openCatalog(join(dataDir, 'catalog.sqlite'), { now }));
  let sessions;
  let outbox;
  let browser;
  try {
    sessions = openSessions(join(dataDir, `preview-${mode}-sessions.sqlite`), { now, ttlMs });
    outbox = openOutbox(join(dataDir, `preview-${mode}-outbox.sqlite`), now, ttlMs);
    browser = createShoppingChannels({ catalog, sessions, model: languageModel, now, refreshOffers: mode==='catalog' && options.liveRefresh ? createLiveOfferRefresh({catalog,now}) : undefined }).register({ id: 'browser', transport: outbox.transport });
  } catch (error) {
    sessions?.close();
    outbox?.close();
    if (!suppliedCatalog) catalog.close();
    throw error;
  }

  function state(recipient) {
    const list = browser.getList({ recipient });
    const { listId = null, revision = 0, items = [], preferences = { preferredStores: 5 } } = list ?? {};
    const stores = catalog.listStores().map(({ id, name, enabled, accessStatus, lastSuccessAt, lastOfferImportAt }) => ({
      id, name, enabled, accessStatus: accessStatus ?? 'fixture',
      lastSuccessAt: lastSuccessAt ?? null, lastOfferImportAt: lastOfferImportAt ?? null,
    }));
    return { mode, agent: model ? 'model' : 'commands', list: { listId, revision, items, preferences }, stores };
  }

  function json(res, status, result) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  }

  async function request(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', policy);
    res.setHeader('referrer-policy', 'no-referrer');
    if (req.method === 'GET' && req.url === '/health') return json(res, 200, { status: 'ok' });
    if(req.method==='POST'&&req.url==='/api/collector/liga'){
      if(mode!=='catalog'||!options.captureKey)return json(res,404,{error:'Coletor desabilitado.'});
      if(!equalSecret(req.headers.authorization,'Bearer '+options.captureKey))return json(res,401,{error:'Credencial de coleta inválida.'});
      const capture=await readCapture(req);
      try{
        const result=importLigaCapture(catalog,capture.storeId,Buffer.from(capture.html),{url:capture.url,name:capture.name,observedAt:capture.observedAt,dryRun:capture.dryRun??true,now});
        logger({event:'liga_capture_received',storeId:capture.storeId,dryRun:result.dryRun,metrics:result.metrics});
        return json(res,200,{status:result.status,source:result.source,runId:result.id,metrics:result.metrics});
      }catch(error){return json(res,422,{error:error.message.slice(0,300)});}
    }
    if (options.key) {
      const credentials = Buffer.from(`preview:${options.key}`).toString('base64');
      if (req.headers.authorization !== `Basic ${credentials}`) {
        res.setHeader('www-authenticate', 'Basic realm="MTG Shopping Preview"');
        return json(res, 401, { error: 'Autenticação da prévia necessária.' });
      }
    }
    if (!req.url?.startsWith('/')) return json(res, 400, { error: 'Requisição inválida.' });
    const url = new URL('http://localhost' + req.url);
    const file = Object.hasOwn(files, url.pathname) ? files[url.pathname] : null;
    if (req.method === 'GET' && file) {
      res.writeHead(200, { 'content-type': file[1] });
      return res.end(readFileSync(new URL(`./preview-ui/${file[0]}`, import.meta.url)));
    }
    if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok' });
    if (req.method === 'GET' && url.pathname === '/api/preview/state') {
      const recipient = browserRecipient(req, res, options);
      return json(res, 200, state(recipient));
    }
    if (req.method === 'POST' && url.pathname === '/api/preview/messages') {
      if (!sameOrigin(req, options)) return json(res, 403, { error: 'Origem inválida.' });
      const event = await readEvent(req);
      const recipient = browserRecipient(req, res, options);
      outbox.prune();
      const before = browser.getList({ recipient })?.listId;
      const result = await browser.receive({ recipient, ...event });
      const next = state(recipient);
      if (before && before !== next.list.listId) outbox.clear(recipient, event.messageId);
      return json(res, 200, { ...next, messages: result.duplicate ? [] : outbox.list(recipient, event.messageId) });
    }
    return json(res, 404, { error: 'Rota desconhecida.' });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    request(req, res).catch((error) => {
      if (res.headersSent) return res.end();
      if (error instanceof RequestError) return json(res, error.status, { error: error.message });
      logger({ event: 'shopping_preview_request_failed' });
      return json(res, 503, { error: 'Não consegui concluir esta mensagem. Use Tentar novamente.' });
    });
  });
  return {
    server,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      outbox.close();
      sessions.close();
      if (!suppliedCatalog) catalog.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const config = previewConfiguration();
    const runtime = createPreviewRuntime(config, { logger: console.error });
    runtime.server.listen(config.port, config.bind, () => {
      console.log(`Conversa de teste em http://${config.bind}:${config.port} (${config.mode})`);
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void runtime.close(); });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
