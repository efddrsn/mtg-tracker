import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMetaShoppingRuntime, metaConfiguration } from './meta-server.mjs';

it('requires an explicit test-number configuration without echoing values', () => {
  expect(() => metaConfiguration({})).toThrow('SHOPPING_META_TEST_MODE=1');
  expect(() => metaConfiguration({ SHOPPING_META_TEST_MODE: '1', SHOPPING_META_ACCESS_TOKEN: 'a-secret' }))
    .toThrow('SHOPPING_META_PHONE_NUMBER_ID');
});

it('accepts a signed webhook, processes TXT and editions through agent tools, and reconciles Graph deliveries', async () => {
  const data = mkdtempSync(join(tmpdir(), 'meta-shopping-'));
  const recipient = '5511999999999';
  const phoneNumberId = '900001';
  const appSecret = 'local-meta-app-secret';
  const now = () => Date.UTC(2026, 10, 28, 18);
  const timestamp = String(now() / 1000);
  const graphMessages = [];
  let mediaFailure = false;
  const txt = '2 Sol Ring\n1 Lightning Bolt\n';
  const fetcher = async (url, request) => {
    expect(request.headers.Authorization).toBe('Bearer test-token');
    switch (String(url)) {
      case `https://graph.facebook.com/v27.0/${phoneNumberId}/messages`: {
        const message = JSON.parse(request.body);
        const id = `wamid.out-${graphMessages.length + 1}`;
        graphMessages.push({ id, ...message });
        if (mediaFailure && message.type !== 'text') return Response.json({ error: { code: 131009 } }, { status: 400 });
        return Response.json({ messages: [{ id }] });
      }
      case `https://graph.facebook.com/v27.0/222?phone_number_id=${phoneNumberId}`:
        return Response.json({ id: '222', mime_type: 'text/plain', file_size: Buffer.byteLength(txt),
          url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?id=222' });
      case 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?id=222':
        return new Response(txt, { headers: { 'content-type': 'text/plain' } });
      default: throw new Error('Unexpected request in Graph API test.');
    }
  };
  const runtime = createMetaShoppingRuntime({ mode: 'fixture', data, phoneNumberId,
    accessToken: 'test-token', verifyToken: 'setup-token', appSecret, allowedRecipients: [recipient] }, { fetcher, now });
  try {
    await new Promise((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${runtime.server.address().port}/webhooks/whatsapp`;
    const checked = await fetch(`${url}?hub.mode=subscribe&hub.challenge=9876&hub.verify_token=setup-token`);
    expect(await checked.text()).toBe('9876');

    async function webhook(value) {
      const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'waba-id',
        changes: [{ field: 'messages', value: { metadata: { phone_number_id: phoneNumberId }, ...value } }],
      }] });
      const signature = createHmac('sha256', appSecret).update(raw).digest('hex');
      const response = await fetch(url, { method: 'POST', body: raw, headers: { 'x-hub-signature-256': `sha256=${signature}` } });
      expect(response.status).toBe(200);
      await response.text();
    }
    const notify = (id, payload) => webhook({ messages: [{ from: recipient, timestamp, id, ...payload }] });
    const text = (id, body) => notify(id, { type: 'text', text: { body } });
    await notify('wamid.txt', { type: 'document', document: { id: '222', mime_type: 'text/plain', filename: 'cartas.txt' } });
    expect(graphMessages).toHaveLength(0);
    expect(await runtime.processPending()).toMatchObject({ done: 1 });
    expect(graphMessages.at(-1).text.body).toContain('3 unidade(s)');
    await notify('wamid.txt', { type: 'document', document: { id: '222', mime_type: 'text/plain', filename: 'cartas.txt' } });
    expect(await runtime.processPending()).toMatchObject({ processed: 0 });
    await text('wamid.edit', '/quantidade 4 Sol Ring');
    await runtime.processPending();
    expect(graphMessages.at(-1).text.body).toContain('5 unidade(s)');

    for (const [count, batches, images] of [[1, [], 1], [2, [2], 0], [10, [10], 0], [11, [9, 2], 0]]) {
      const start = graphMessages.length;
      await text(`wamid.media-${count}`, `/carrossel ${count}`);
      expect(await runtime.processPending()).toMatchObject({ done: 1 });
      const output = graphMessages.slice(start);
      expect(output.filter(({ type }) => type === 'image')).toHaveLength(images);
      const carousels = output.filter(({ type }) => type === 'interactive');
      expect(carousels.map(({ interactive }) => interactive.action.cards.length)).toEqual(batches);
      for (const { interactive } of carousels) {
        expect(interactive.type).toBe('carousel');
        expect(interactive.body.text).toContain('Loja demonstrativa A');
        for (const card of interactive.action.cards) {
          expect(card.header.image.link).toMatch(/^https:\/\/cards\.scryfall\.io\//);
          expect(card.body.text.length).toBeLessThanOrEqual(160);
          expect(card.body.text).toContain('R$');
          expect(card.action.parameters.url).toMatch(/^https:\/\/example\.com\/\?fixture=/);
        }
      }
    }
    const start = graphMessages.length;
    await text('wamid.stores', '/lojas');
    await runtime.processPending();
    const carousels = graphMessages.slice(start).filter(({ type }) => type === 'interactive');
    expect(carousels.map(({ interactive }) => interactive.action.cards.length)).toEqual([2, 2]);
    expect(carousels[0].interactive.body.text).toContain('Loja demonstrativa A');
    expect(carousels[1].interactive.body.text).toContain('Loja demonstrativa B');
    const sample = carousels[0];
    await webhook({ statuses: [{ id: sample.id, recipient_id: recipient, timestamp, status: 'read',
      biz_opaque_callback_data: sample.biz_opaque_callback_data }] });
    expect(runtime.diagnostics().outbound).toMatchObject({ read: 1, accepted: graphMessages.length - 1 });

    const fallbackStart = graphMessages.length;
    mediaFailure = true;
    await text('wamid.carrousel-rejected', '/carrossel 2');
    await runtime.processPending();
    const fallback = graphMessages.slice(fallbackStart);
    expect(fallback.map(({ type }) => type)).toEqual(['text', 'interactive', 'image', 'text', 'image', 'text', 'text']);
    expect(fallback[3].text.body).toContain('https://example.com/?fixture=');
    expect(fallback[5].text.body).toContain('https://example.com/?fixture=');
    expect(runtime.diagnostics().outbound.failed).toBe(3);
  } finally {
    await runtime.close();
    rmSync(data, { recursive: true, force: true });
  }
});
