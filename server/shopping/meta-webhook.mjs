import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeMetaRecipient } from './meta-transport.mjs';

const DAY = 86_400_000;
const MAX_WEBHOOK_BYTES = 512_000;
const MAX_TXT_BYTES = 65_536;
const LOCK_MS = 180_000;
const BACKOFF_MS = [5_000, 30_000];
const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
const STATUS_RANK = { unknown: 0, accepted: 1, sent: 2, failed: 3, delivered: 4, read: 5 };

function secretMatches(candidate, expected) {
  if (typeof candidate !== 'string') return false;
  const left = Buffer.from(candidate);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function providerId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._+/=:-]{1,240}$/.test(value) ? value : null;
}

function eventTime(value, receivedAt) {
  if (!/^\d{1,11}$/.test(String(value ?? ''))) return null;
  const timestamp = Number(value) * 1000;
  return timestamp > 0 && timestamp <= receivedAt + 120_000 ? Math.min(timestamp, receivedAt) : null;
}

function messageText(value) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > MAX_TXT_BYTES) return null;
  return value.trim() || null;
}

function documentMetadata(value) {
  const { id, filename, mime_type: contentType, file_size: sizeValue, sha256 } = value ?? {};
  const name = typeof filename === 'string' ? filename.trim() : 'lista.txt';
  const mimeType = typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '';
  const size = sizeValue == null ? undefined : Number(sizeValue);
  if (typeof id !== 'string' || !/^\d{1,32}$/.test(id) || name.length > 255 || !/\.txt$/i.test(name)
    || /[\/\\\x00-\x1f\x7f]/.test(name) || mimeType !== 'text/plain'
    || (sha256 != null && (typeof sha256 !== 'string' || !/^(?:[a-f0-9]{64}|[A-Za-z0-9+/=_-]{43,44})$/i.test(sha256)))
    || (size !== undefined && (!Number.isSafeInteger(size) || size < 1 || size > MAX_TXT_BYTES))) return null;
  return { id, name, mimeType, size, ...(sha256 ? { sha256 } : {}) };
}

async function rawBody(req) {
  if (Number(req.headers['content-length']) > MAX_WEBHOOK_BYTES) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_WEBHOOK_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function reply(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function openInbox(databasePath) {
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true, mode: 0o700 });
    closeSync(openSync(databasePath, 'a', 0o600));
  }
  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS shopping_meta_inbound (
      sequence INTEGER PRIMARY KEY,
      phone_number_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      recipient TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      event_at INTEGER NOT NULL,
      payload TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      lease_until INTEGER,
      owner TEXT,
      fallback_claimed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (phone_number_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS shopping_meta_inbound_queue
      ON shopping_meta_inbound (phone_number_id, state, next_at, event_at, sequence);
    CREATE INDEX IF NOT EXISTS shopping_meta_inbound_contact
      ON shopping_meta_inbound (phone_number_id, recipient, event_at);
    CREATE TABLE IF NOT EXISTS shopping_meta_outbound (
      phone_number_id TEXT NOT NULL,
      opaque TEXT NOT NULL,
      message_id TEXT,
      recipient TEXT NOT NULL,
      state TEXT NOT NULL,
      status_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      error_code INTEGER,
      PRIMARY KEY (phone_number_id, opaque),
      UNIQUE (phone_number_id, message_id)
    );
  `);
  return db;
}

export function createMetaWebhook({
  phoneNumberId, verifyToken, appSecret, allowedRecipients, databasePath,
  agent, transport, logger = () => {}, now = Date.now, windowSafetyMs = 5_000,
}) {
  if (typeof phoneNumberId !== 'string' || !/^\d{1,32}$/.test(phoneNumberId)
    || typeof verifyToken !== 'string' || !verifyToken || typeof appSecret !== 'string' || !appSecret
    || typeof databasePath !== 'string' || !databasePath
    || !Number.isSafeInteger(windowSafetyMs) || windowSafetyMs < 0 || windowSafetyMs >= DAY) {
    throw new Error('Configuração inválida para o webhook Meta.');
  }
  const db = openInbox(databasePath);
  const allowlist = new Set((Array.isArray(allowedRecipients) ? allowedRecipients
    : String(allowedRecipients ?? '').split(',')).map(normalizeMetaRecipient).filter(Boolean));
  const prefix = `meta:${phoneNumberId}:`;
  const horizon = DAY - windowSafetyMs;
  let draining;
  let closing;
  let closed = false;

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const insertInbound = db.prepare(`
    INSERT INTO shopping_meta_inbound (phone_number_id, message_id, recipient, received_at, event_at, payload, next_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(phone_number_id, message_id) DO NOTHING
  `);
  const latest = db.prepare(`
    SELECT MAX(event_at) AS event_at FROM shopping_meta_inbound WHERE phone_number_id = ? AND recipient = ?
  `);
  const byOpaque = db.prepare('SELECT * FROM shopping_meta_outbound WHERE phone_number_id = ? AND opaque = ?');
  const byId = db.prepare('SELECT * FROM shopping_meta_outbound WHERE phone_number_id = ? AND message_id = ?');
  const insertOutbound = db.prepare(`
    INSERT INTO shopping_meta_outbound (phone_number_id, opaque, recipient, state, status_at, created_at)
    VALUES (?, ?, ?, 'unknown', ?, ?) ON CONFLICT(phone_number_id, opaque) DO NOTHING
  `);
  const updateOutbound = db.prepare(`
    UPDATE shopping_meta_outbound SET message_id = ?, state = ?, status_at = ?, error_code = ?
    WHERE phone_number_id = ? AND opaque = ?
  `);
  const nextJob = db.prepare(`
    SELECT queue.* FROM shopping_meta_inbound AS queue
    WHERE queue.phone_number_id = ? AND queue.next_at <= ?
      AND (queue.state = 'queued' OR (queue.state = 'processing' AND queue.lease_until <= ?))
      AND NOT EXISTS (
        SELECT 1 FROM shopping_meta_inbound AS before
        WHERE before.phone_number_id = queue.phone_number_id AND before.recipient = queue.recipient
          AND before.state IN ('queued', 'processing')
          AND before.sequence != queue.sequence
          AND ((before.state = 'processing' AND before.lease_until > ?)
            OR before.event_at < queue.event_at OR (before.event_at = queue.event_at AND before.sequence < queue.sequence))
      )
    ORDER BY queue.event_at, queue.sequence LIMIT 1
  `);
  const lease = db.prepare(`
    UPDATE shopping_meta_inbound SET state = 'processing', attempts = attempts + 1, owner = ?, lease_until = ?
    WHERE sequence = ?
  `);
  const renew = db.prepare(`
    UPDATE shopping_meta_inbound SET lease_until = ? WHERE sequence = ? AND state = 'processing' AND owner = ?
  `);
  const finish = db.prepare(`
    UPDATE shopping_meta_inbound SET state = ?, payload = NULL, lease_until = NULL, owner = NULL
    WHERE sequence = ? AND owner = ?
  `);
  const postpone = db.prepare(`
    UPDATE shopping_meta_inbound SET state = 'queued', next_at = ?, lease_until = NULL, owner = NULL
    WHERE sequence = ? AND owner = ?
  `);
  const abandonExpired = db.prepare(`
    UPDATE shopping_meta_inbound SET state = 'expired', payload = NULL, lease_until = NULL, owner = NULL
    WHERE phone_number_id = ? AND event_at <= ? AND (state = 'queued' OR (state = 'processing' AND lease_until <= ?))
  `);
  const abandonExhausted = db.prepare(`
    UPDATE shopping_meta_inbound SET state = 'failed', payload = NULL, lease_until = NULL, owner = NULL
    WHERE phone_number_id = ? AND state = 'processing' AND lease_until <= ? AND attempts >= ?
  `);
  const claimFallback = db.prepare(`
    UPDATE shopping_meta_inbound SET fallback_claimed = 1 WHERE sequence = ? AND owner = ? AND fallback_claimed = 0
  `);
  const pruneInbound = db.prepare(`
    DELETE FROM shopping_meta_inbound WHERE phone_number_id = ? AND received_at < ?
      AND state IN ('done', 'failed', 'expired')
  `);
  const pruneOutbound = db.prepare('DELETE FROM shopping_meta_outbound WHERE phone_number_id = ? AND created_at < ?');
  const inboundCounts = db.prepare('SELECT state, COUNT(*) AS count FROM shopping_meta_inbound WHERE phone_number_id = ? GROUP BY state');
  const outboundCounts = db.prepare('SELECT state, COUNT(*) AS count FROM shopping_meta_outbound WHERE phone_number_id = ? GROUP BY state');

  function canSend({ conversation }) {
    if (closed || typeof conversation !== 'string' || !conversation.startsWith(prefix)) return false;
    const recipient = conversation.slice(prefix.length);
    if (!allowlist.has(recipient)) return false;
    const last = latest.get(phoneNumberId, recipient).event_at;
    return last !== null && now() - last < horizon;
  }

  function knownOutbound(messageId, opaque) {
    const fromId = messageId && byId.get(phoneNumberId, messageId);
    const fromOpaque = opaque && byOpaque.get(phoneNumberId, opaque);
    if (fromId && opaque && fromId.opaque !== opaque
      || fromOpaque?.message_id && messageId && fromOpaque.message_id !== messageId) return null;
    return fromId || fromOpaque || null;
  }

  function saveStatus(row, messageId, state, at, errorCode = null) {
    const advances = STATUS_RANK[state] > STATUS_RANK[row.state]
      || state === row.state && at > row.status_at;
    if (!advances && (!messageId || row.message_id === messageId)) return;
    updateOutbound.run(messageId ?? row.message_id, advances ? state : row.state, advances ? at : row.status_at,
      advances ? errorCode : row.error_code, phoneNumberId, row.opaque);
  }

  function registerOutbound({ messageId = null, opaque, recipient }) {
    if (!/^[a-f0-9]{64}$/.test(opaque ?? '') || !allowlist.has(recipient) || (messageId !== null && !providerId(messageId))) {
      throw new Error('Registro de envio Meta inválido.');
    }
    return transaction(() => {
      const at = now();
      insertOutbound.run(phoneNumberId, opaque, recipient, at, at);
      const row = knownOutbound(messageId, opaque);
      if (!row || row.recipient !== recipient) throw new Error('Conflito de identificação do envio Meta.');
      if (messageId) saveStatus(row, messageId, 'accepted', at);
    });
  }

  function receiveStatus(status, at) {
    const messageId = providerId(status?.id);
    const opaque = /^[a-f0-9]{64}$/.test(status?.biz_opaque_callback_data ?? '')
      ? status.biz_opaque_callback_data : null;
    if (!messageId || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) return;
    const timestamp = eventTime(status.timestamp, at);
    if (timestamp === null) return;
    const row = knownOutbound(messageId, opaque);
    if (!row) return;
    const contacts = [status.recipient_id, status.recipient_user_id].map(normalizeMetaRecipient).filter(Boolean);
    if (contacts.length && !contacts.includes(row.recipient)) return;
    const code = Number(status.errors?.[0]?.code);
    saveStatus(row, messageId, status.status, timestamp, Number.isSafeInteger(code) && code > 0 ? code : null);
  }

  function ingest(body) {
    if (body?.object !== 'whatsapp_business_account' || !Array.isArray(body.entry)) return;
    const at = now();
    transaction(() => {
      for (const entry of body.entry) {
        if (!Array.isArray(entry?.changes)) continue;
        for (const change of entry.changes) {
          const value = change?.value;
          if (change?.field !== 'messages' || value?.metadata?.phone_number_id !== phoneNumberId) continue;
          if (Array.isArray(value.statuses)) {
            for (const status of value.statuses) receiveStatus(status, at);
          }
          if (!Array.isArray(value.messages)) continue;
          for (const message of value.messages) {
            const recipient = [message?.from, message?.from_user_id]
              .map(normalizeMetaRecipient).find((contact) => allowlist.has(contact));
            const messageId = providerId(message?.id);
            const timestamp = eventTime(message?.timestamp, at);
            // Retaining older events cannot open a service window.
            if (!recipient || !messageId || timestamp === null || at - timestamp >= horizon) continue;
            const text = messageText(message.type === 'text' ? message.text?.body : message.document?.caption);
            const attachment = message.type === 'document' ? documentMetadata(message.document) : null;
            const kind = message.type === 'document' ? (attachment ? 'document' : 'invalid_document')
              : message.type === 'text' && text ? 'text' : 'ignored';
            insertInbound.run(phoneNumberId, messageId, recipient, at, timestamp,
              JSON.stringify({ kind, text, attachment }), at);
          }
        }
      }
    });
  }

  function claim() {
    return transaction(() => {
      const at = now();
      abandonExpired.run(phoneNumberId, at - horizon, at);
      abandonExhausted.run(phoneNumberId, at, MAX_ATTEMPTS);
      const job = nextJob.get(phoneNumberId, at, at, at);
      if (!job) return null;
      const owner = randomUUID();
      lease.run(owner, at + LOCK_MS, job.sequence);
      return { ...job, owner, attempts: job.attempts + 1 };
    });
  }

  async function notify(job, conversation, text) {
    if (canSend({ conversation }) && claimFallback.run(job.sequence, job.owner).changes === 1) {
      try {
        await transport.send({ conversation, type: 'text', text,
          idempotencyKey: JSON.stringify([phoneNumberId, job.message_id, 'webhook-fallback']) });
      } catch {
        // Graph may already have accepted the message. The claimed fallback stays deduplicated.
      }
    }
  }

  async function dispatch(job) {
    const { kind, text, attachment } = JSON.parse(job.payload);
    const conversation = prefix + job.recipient;
    if (kind === 'ignored') return;
    if (kind === 'invalid_document') {
      await notify(job, conversation, 'Envie a lista em texto ou em um arquivo TXT de até 64 KB.');
      return;
    }
    let downloaded;
    if (attachment) {
      try {
        downloaded = await transport.downloadAttachment(attachment);
      } catch (error) {
        if (job.attempts < MAX_ATTEMPTS && error?.retryable !== false) throw error;
        await notify(job, conversation, 'Não consegui abrir o TXT. Tente anexar o arquivo novamente ou cole a lista aqui.');
        return;
      }
    }
    await agent.receive({ conversation, messageId: job.message_id, text, attachment: downloaded });
  }

  async function drain(limit) {
    const report = { processed: 0, done: 0, retried: 0, failed: 0 };
    pruneInbound.run(phoneNumberId, now() - 8 * DAY);
    pruneOutbound.run(phoneNumberId, now() - 8 * DAY);
    while (!closing && report.processed < limit) {
      const job = claim();
      if (!job) break;
      report.processed++;
      const heartbeat = setInterval(() => {
        try {
          renew.run(now() + LOCK_MS, job.sequence, job.owner);
        } catch {
          logger({ event: 'meta_lease_update_failed' });
        }
      }, LOCK_MS / 3);
      heartbeat.unref();
      try {
        await dispatch(job);
        finish.run('done', job.sequence, job.owner);
        report.done++;
      } catch (error) {
        const retryAt = now() + (BACKOFF_MS[job.attempts - 1] ?? 0);
        const retryable = error?.retryable !== false && job.attempts < MAX_ATTEMPTS && retryAt - job.event_at < horizon;
        if (retryable) {
          postpone.run(retryAt, job.sequence, job.owner);
          report.retried++;
        } else {
          await notify(job, prefix + job.recipient, 'Não consegui concluir esta mensagem. Você pode retomar a partir da lista da sessão.');
          finish.run('failed', job.sequence, job.owner);
          report.failed++;
        }
        logger({ event: 'meta_inbound_dispatch_error', attempt: job.attempts, retried: retryable });
      } finally {
        clearInterval(heartbeat);
      }
    }
    return report;
  }

  return {
    async httpHandler(req, res, url = new URL(req.url, 'http://localhost')) {
      if (closing) return reply(res, 503, 'Unavailable');
      if (req.method === 'GET') {
        const challenge = url.searchParams.get('hub.challenge');
        if (url.searchParams.get('hub.mode') === 'subscribe' && /^[A-Za-z0-9_-]{1,256}$/.test(challenge ?? '')
          && secretMatches(url.searchParams.get('hub.verify_token'), verifyToken)) return reply(res, 200, challenge);
        return reply(res, 403, 'Forbidden');
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return reply(res, 405, 'Method not allowed');
      }
      const signature = req.headers['x-hub-signature-256'];
      if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return reply(res, 401, 'Invalid signature');
      let raw;
      try {
        raw = await rawBody(req);
      } catch {
        return reply(res, 400, 'Invalid body');
      }
      if (!raw) {
        res.setHeader('Connection', 'close');
        return reply(res, 413, 'Body too large');
      }
      const expected = 'sha256=' + createHmac('sha256', appSecret).update(raw).digest('hex');
      if (!secretMatches(signature, expected)) return reply(res, 401, 'Invalid signature');
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return reply(res, 400, 'Invalid JSON');
      }
      try {
        ingest(body);
        return reply(res, 200, 'EVENT_RECEIVED');
      } catch {
        logger({ event: 'meta_webhook_persist_error' });
        return reply(res, 503, 'Unavailable');
      }
    },
    canSend,
    registerOutbound,
    recordOutboundFailure({ opaque, recipient, errorCode }) {
      return transaction(() => {
        const row = knownOutbound(null, opaque);
        if (!row || row.recipient !== recipient) return false;
        saveStatus(row, null, 'failed', now(), Number.isSafeInteger(errorCode) && errorCode > 0 ? errorCode : null);
        return true;
      });
    },
    diagnostics() {
      const counts = (statement) => Object.fromEntries(statement.all(phoneNumberId).map(({ state, count }) => [state, count]));
      return { inbound: counts(inboundCounts), outbound: counts(outboundCounts) };
    },
    getDelivery({ messageId, opaque }) {
      const row = knownOutbound(messageId, opaque);
      if (!row) return null;
      return { status: row.state, messageId: row.message_id, opaque: row.opaque, statusAt: row.status_at, errorCode: row.error_code };
    },
    processPending({ limit = 20 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('Limite inválido para processar webhooks Meta.');
      if (closing) return Promise.resolve({ processed: 0, done: 0, retried: 0, failed: 0 });
      draining ??= drain(limit).finally(() => { draining = null; });
      return draining;
    },
    close() {
      closing ??= Promise.resolve(draining).catch(() => {}).then(() => {
        db.close();
        closed = true;
      });
      return closing;
    },
  };
}
