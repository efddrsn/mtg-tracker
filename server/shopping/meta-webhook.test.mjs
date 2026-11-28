import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMetaWebhook } from './meta-webhook.mjs';

const phone = '10001';
const buyer = '5511999997001';
const other = '5511999997002';
const bsuid = 'BR.ENT.A1b2C3';
const verifyToken = 'test-webhook-verification';
const appSecret = 'local-test-signing-secret';
const epoch = Date.UTC(2026, 10, 28, 20);
const day = 86_400_000;
const timestamp = (ms) => String(Math.floor(ms / 1000));

function textMessage(id, from = buyer, at = epoch, body = '2 Anel Solar') {
  return { id, from, timestamp: timestamp(at), type: 'text', text: { body } };
}

function envelope(payload, number = phone) {
  return { object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: { metadata: { phone_number_id: number }, ...payload } }] }] };
}

const cleanup = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()();
});

async function fixture(overrides = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'meta-webhook-'));
  const dbPath = join(folder, 'meta.db');
  let now = epoch;
  const agent = { receive: vi.fn(async () => ({ reply: 'OK' })) };
  const transport = { send: vi.fn(async () => ({ status: 'accepted' })),
    downloadAttachment: vi.fn(async ({ name, mimeType }) => ({ name, mimeType, bytes: Buffer.from('2 Anel Solar') })) };
  const config = { phoneNumberId: phone, verifyToken, appSecret, databasePath: dbPath,
    allowedRecipients: [buyer, other, bsuid], agent, transport, now: () => now, ...overrides };
  let webhook = createMetaWebhook(config);
  const server = createServer((req, res) => { void webhook.httpHandler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/shopping/meta`;
  cleanup.push(async () => {
    server.close();
    await once(server, 'close');
    await webhook.close();
    rmSync(folder, { recursive: true, force: true });
  });
  return {
    get webhook() { return webhook; },
    endpoint, agent, transport, dbPath,
    async restart() {
      await webhook.close();
      webhook = createMetaWebhook(config);
    },
    travel(ms) { now += ms; },
    async post(body, signedBody = body) {
      const raw = typeof body === 'string' ? body : JSON.stringify(body);
      const signed = typeof signedBody === 'string' ? signedBody : JSON.stringify(signedBody);
      return fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json',
        'X-Hub-Signature-256': 'sha256=' + createHmac('sha256', appSecret).update(signed).digest('hex') }, body: raw });
    },
  };
}

describe('Meta inbound webhook', () => {
  it('matches verification token, mode and challenge and rejects an invalid signature or changed raw body', async () => {
    const target = await fixture();
    const challenge = `${target.endpoint}?hub.mode=subscribe&hub.challenge=12345&hub.verify_token=`;
    const verified = await fetch(challenge + verifyToken);
    expect(verified.status).toBe(200);
    expect(await verified.text()).toBe('12345');
    expect((await fetch(challenge + 'wrong')).status).toBe(403);
    const valid = envelope({ messages: [textMessage('wamid.1')] });
    const changed = envelope({ messages: [textMessage('wamid.1', buyer, epoch, '999 cartas')] });
    expect((await target.post(changed, valid)).status).toBe(401);
    expect((await target.post('{')).status).toBe(400);
    expect((await target.post('a'.repeat(512_001))).status).toBe(413);
    expect(target.webhook.diagnostics().inbound).toEqual({});
  });

  it('persists a signed authorized inbound before ACK and redacts the payload after a single dispatch', async () => {
    const target = await fixture();
    const event = envelope({ messages: [textMessage('wamid.1'), textMessage('wamid.excluded', '5511999999999')] });
    expect((await target.post(event)).status).toBe(200);
    expect((await target.post(envelope({ messages: [textMessage('wamid.wrong-number')] }, '10002'))).status).toBe(200);
    expect(target.agent.receive).not.toHaveBeenCalled();
    expect(target.webhook.diagnostics().inbound).toEqual({ queued: 1 });
    expect((await target.post(event)).status).toBe(200);
    await target.restart();
    expect(await target.webhook.processPending()).toMatchObject({ processed: 1, done: 1 });
    expect(target.agent.receive).toHaveBeenCalledExactlyOnceWith({
      conversation: `meta:${phone}:${buyer}`, messageId: 'wamid.1', text: '2 Anel Solar', attachment: undefined,
    });
    const stored = new DatabaseSync(target.dbPath);
    expect(stored.prepare('SELECT payload, state FROM shopping_meta_inbound').get()).toMatchObject({ payload: null, state: 'done' });
    stored.close();
    target.travel(2 * day);
    await target.restart();
    expect((await target.post(event)).status).toBe(200);
    expect(await target.webhook.processPending()).toMatchObject({ processed: 0 });
    expect(target.webhook.diagnostics().inbound).toEqual({ done: 1 });
  });

  it('uses a listed phone before a BSUID and supports a BSUID-only conversation', async () => {
    const target = await fixture();
    await target.post(envelope({ messages: [
      { ...textMessage('wamid.phone'), from_user_id: bsuid },
      { ...textMessage('wamid.bsuid', '5511999999999'), from_user_id: bsuid },
    ] }));
    await target.webhook.processPending();
    expect(target.agent.receive.mock.calls.map(([message]) => message.conversation))
      .toEqual([`meta:${phone}:${buyer}`, `meta:${phone}:${bsuid}`]);
  });

  it('downloads TXT by scoped media ID and sends at most one deterministic fallback for unsupported documents', async () => {
    const target = await fixture();
    const documents = [
      { id: 'wamid.txt', from: buyer, timestamp: timestamp(epoch), type: 'document',
        document: { id: '123456', mime_type: 'text/plain', filename: 'meu-deck.txt', caption: 'Importe este deck.',
          url: 'https://untrusted.invalid/secrets', file_size: '12', sha256: 'b'.repeat(64) } },
      { id: 'wamid.pdf', from: buyer, timestamp: timestamp(epoch), type: 'document',
        document: { id: '555999', mime_type: 'application/pdf', filename: 'meu-deck.pdf' } },
    ];
    const event = envelope({ messages: documents });
    await target.post(event);
    expect(target.transport.downloadAttachment).not.toHaveBeenCalled();
    expect(await target.webhook.processPending()).toMatchObject({ done: 2 });
    expect(target.transport.downloadAttachment).toHaveBeenCalledExactlyOnceWith({
      id: '123456', name: 'meu-deck.txt', mimeType: 'text/plain', size: 12, sha256: 'b'.repeat(64),
    });
    expect(target.agent.receive).toHaveBeenCalledExactlyOnceWith({
      conversation: `meta:${phone}:${buyer}`, messageId: 'wamid.txt', text: 'Importe este deck.',
      attachment: { name: 'meu-deck.txt', mimeType: 'text/plain', bytes: Buffer.from('2 Anel Solar') },
    });
    expect(target.transport.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      conversation: `meta:${phone}:${buyer}`, type: 'text', text: expect.stringContaining('64 KB'),
    }));
    await target.post(event);
    await target.webhook.processPending();
    expect(target.transport.send).toHaveBeenCalledTimes(1);
  });

  it('holds later messages for the same recipient across persisted retries and progresses an independent recipient', async () => {
    const target = await fixture();
    target.agent.receive.mockRejectedValueOnce(new Error('upstream temporarily unavailable'));
    await target.post(envelope({ messages: [
      textMessage('wamid.first', buyer, epoch - 2000), textMessage('wamid.second', buyer, epoch - 1000),
      textMessage('wamid.other', other),
    ] }));
    expect(await target.webhook.processPending()).toEqual({ processed: 2, retried: 1, done: 1, failed: 0 });
    expect(target.agent.receive.mock.calls.map(([message]) => message.messageId))
      .toEqual(['wamid.first', 'wamid.other']);
    await target.restart();
    expect(await target.webhook.processPending()).toMatchObject({ processed: 0 });
    target.travel(5_000);
    expect(await target.webhook.processPending()).toMatchObject({ processed: 2, done: 2 });
    expect(target.agent.receive.mock.calls.map(([message]) => message.messageId))
      .toEqual(['wamid.first', 'wamid.other', 'wamid.first', 'wamid.second']);
  });

  it('recovers an expired processing lease and bounds attempts', async () => {
    const target = await fixture();
    await target.post(envelope({ messages: [textMessage('wamid.retry')] }));
    const counter = new DatabaseSync(target.dbPath);
    counter.prepare("UPDATE shopping_meta_inbound SET state='processing', attempts=2, owner='crashed', lease_until=?").run(epoch - 1);
    counter.close();
    target.agent.receive.mockRejectedValue(new Error('still down'));
    expect(await target.webhook.processPending()).toEqual({ processed: 1, retried: 0, failed: 1, done: 0 });
    expect(target.transport.send).toHaveBeenCalledTimes(1);
    expect(target.webhook.diagnostics().inbound).toEqual({ failed: 1 });
  });

  it('enforces a reactive service window using the most recent scoped inbound message', async () => {
    const target = await fixture();
    const scoped = { conversation: `meta:${phone}:${buyer}` };
    expect(target.webhook.canSend(scoped)).toBe(false);
    await target.post(envelope({ messages: [textMessage('wamid.expired', buyer, epoch - day)] }));
    expect(target.webhook.canSend(scoped)).toBe(false);
    await target.post(envelope({ messages: [textMessage('wamid.valid', buyer, epoch - day + 6000)] }));
    expect(target.webhook.canSend(scoped)).toBe(true);
    expect(target.webhook.canSend({ conversation: `meta:${phone}:${other}` })).toBe(false);
    target.travel(1_000);
    expect(target.webhook.canSend(scoped)).toBe(false);
    expect(await target.webhook.processPending()).toMatchObject({ processed: 0 });
    expect(target.webhook.diagnostics().inbound).toEqual({ expired: 1 });
    expect(target.agent.receive).not.toHaveBeenCalled();
  });
});

describe('Meta status webhook', () => {
  it('correlates the opaque callback before the HTTP receipt, then persists non-regressing status by provider ID', async () => {
    const target = await fixture();
    const opaque = 'a'.repeat(64);
    const messageId = 'wamid.outgoing';
    const status = { id: messageId, recipient_id: buyer, status: 'delivered', timestamp: timestamp(epoch),
      biz_opaque_callback_data: opaque };
    target.webhook.registerOutbound({ opaque, recipient: buyer });
    expect(target.webhook.getDelivery({ opaque })).toMatchObject({ status: 'unknown' });
    await target.post(envelope({ statuses: [{ ...status, recipient_id: other }] }));
    await target.post(envelope({ statuses: [status] }, '10002'));
    expect(target.webhook.getDelivery({ messageId })).toBeNull();
    await target.post(envelope({ statuses: [status, status] }));
    expect(target.webhook.getDelivery({ opaque, messageId })).toMatchObject({ status: 'delivered', messageId });
    target.webhook.registerOutbound({ opaque, recipient: buyer, messageId });
    await target.restart();
    await target.post(envelope({ statuses: [
      { ...status, status: 'sent', biz_opaque_callback_data: undefined },
      { ...status, status: 'failed', errors: [{ code: 131047 }] },
    ] }));
    expect(target.webhook.getDelivery({ messageId })).toMatchObject({ status: 'delivered', errorCode: null });
    await target.post(envelope({ statuses: [{ ...status, status: 'read', biz_opaque_callback_data: undefined }] }));
    expect(target.webhook.getDelivery({ messageId })).toMatchObject({ status: 'read' });
    expect(target.webhook.diagnostics()).toEqual({ inbound: {}, outbound: { read: 1 } });
    expect(target.transport.send).not.toHaveBeenCalled();
  });

  it('records a definitive synchronous Graph rejection with no outbound ID', async () => {
    const target = await fixture();
    const opaque = 'b'.repeat(64);
    target.webhook.registerOutbound({ opaque, recipient: buyer });
    expect(target.webhook.recordOutboundFailure({ opaque, recipient: other, errorCode: 131047 })).toBe(false);
    expect(target.webhook.recordOutboundFailure({ opaque, recipient: buyer, errorCode: 131047 })).toBe(true);
    expect(target.webhook.getDelivery({ opaque })).toMatchObject({ status: 'failed', messageId: null, errorCode: 131047 });
    expect(target.webhook.diagnostics().outbound).toEqual({ failed: 1 });
  });
});
