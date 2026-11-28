import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createMetaTransport, metaCallbackData } from './meta-transport.mjs';

const phoneNumberId = '123456';
const phone = '5511999990000';
const bsuid = 'BR.ENT.Ab12';
const graph = 'https://graph.facebook.com/v27.0';
const accessToken = 'test-token';
const conversation = `meta:${phoneNumberId}:${phone}`;
const idempotencyKey = 'delivery-1';
const callbackData = metaCallbackData(idempotencyKey);
const text = { type: 'text', conversation, idempotencyKey, text: 'Escolha sua loja' };

function transport(fetcher, options = {}) {
  return createMetaTransport({ phoneNumberId, accessToken, allowedRecipients: `+${phone},${bsuid}`, fetcher, ...options });
}

function accepted() {
  return Response.json({ messaging_product: 'whatsapp', messages: [{ id: 'wamid.accepted' }] });
}

function outbound(fetcher, index = 0) {
  return JSON.parse(fetcher.mock.calls[index][1].body);
}

const cards = [
  { imageUrl: 'https://images.example/one.jpg', url: 'https://seller.example/carta-1?edition=old',
    description: 'Primeira carta\nPortuguês · NM\n2 × R$ 5,00' },
  { imageUrl: 'https://images.example/two.jpg', url: 'https://seller.example/carta-2',
    cardDescription: 'x'.repeat(160), description: 'Descrição completa' },
];

describe('Meta Graph outbound', () => {
  it('sends individual text with a stable opaque ID and distinguishes acceptance from delivery', async () => {
    const fetcher = vi.fn(accepted);
    const provider = transport(fetcher);
    expect(provider.capabilities).toEqual({ minCards: 2, maxCards: 10, maxCardBodyLength: 160, maxTextLength: 4096 });
    expect(provider.isAllowedRecipient(`+${phone}`)).toBe(true);
    expect(callbackData).toMatch(/^[\da-f]{64}$/);
    expect(callbackData).not.toBe(metaCallbackData('delivery-2'));
    const receipt = await provider.send(text);
    expect(receipt).toEqual({ status: 'accepted', id: 'wamid.accepted', callbackData });
    expect(fetcher).toHaveBeenCalledWith(`${graph}/${phoneNumberId}/messages`, expect.objectContaining({
      method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      redirect: 'error', signal: expect.any(AbortSignal),
    }));
    expect(outbound(fetcher)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone,
      biz_opaque_callback_data: callbackData, type: 'text', text: { body: text.text, preview_url: false } });
  });

  it('sends native runtime carousel cards with independent URLs and count/index limits', async () => {
    const fetcher = vi.fn(accepted);
    const provider = transport(fetcher, { graphVersion: 'v26.0' });
    const message = { ...text, type: 'carousel', header: 'Loja A · R$ 10,00', cards };
    expect(await provider.send(message)).toMatchObject({ status: 'accepted' });
    expect(fetcher.mock.calls[0][0]).toBe('https://graph.facebook.com/v26.0/123456/messages');
    expect(outbound(fetcher)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone,
      biz_opaque_callback_data: callbackData, type: 'interactive', interactive: {
        type: 'carousel', body: { text: message.header }, action: { cards: cards.map((card, card_index) => ({
          card_index, type: 'cta_url', header: { type: 'image', image: { link: card.imageUrl } },
          body: { text: card.cardDescription ?? card.description },
          action: { name: 'cta_url', parameters: { display_text: 'Ver na loja', url: card.url } },
        })) },
      } });
    expect(await provider.send({ ...message, cards: Array(10).fill(cards[0]) })).toMatchObject({ status: 'accepted' });
    expect(outbound(fetcher, 1).interactive.action.cards.at(-1).card_index).toBe(9);
    for (const invalid of [cards.slice(0, 1), Array(11).fill(cards[0]),
      [cards[0], { ...cards[1], cardDescription: 'x'.repeat(161) }],
      [cards[0], { ...cards[1], url: 'https://seller:secret@seller.example/item' }]]) {
      expect(await provider.send({ ...message, cards: invalid })).toEqual({ status: 'failed', reason: 'invalid_message' });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('sends an image with caption via a BSUID and refuses every unlisted recipient or number ID', async () => {
    const fetcher = vi.fn(accepted);
    const provider = transport(fetcher);
    const caption = '1 × R$ 4,00\nhttps://seller.example/item';
    await provider.send({ ...text, conversation: `meta:${phoneNumberId}:${bsuid}`, type: 'image',
      imageUrl: cards[0].imageUrl, caption });
    expect(outbound(fetcher)).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', recipient: bsuid,
      biz_opaque_callback_data: callbackData, type: 'image', image: { link: cards[0].imageUrl, caption } });
    for (const other of ['meta:123456:5511999991111', `meta:987654:${phone}`, 'meta:123456:BR.ENT.Other', phone]) {
      expect(await provider.send({ ...text, conversation: other })).toEqual({ status: 'failed', reason: 'recipient_not_allowed' });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(() => transport(fetcher, { allowedRecipients: [] })).toThrow(/destinatário/);
    expect(() => transport(fetcher, { allowedRecipients: '*' })).toThrow(/inválido/);
  });

  it('treats rejected messages, timeouts and unrecognized responses differently and does not replay', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { code: 131047 } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: { code: 4 } }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({}, { status: 408 }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ messages: [] }))
      .mockRejectedValueOnce(new Error('socket closed'));
    const provider = transport(fetcher);
    for (const [status, reason, errorCode] of [['failed', 'window_closed', 131047], ['failed', 'rate_limited', 4], ['failed', 'http_401'],
      ['unknown', 'http_408'], ['unknown', 'http_503'], ['unknown', 'missing_message_id'], ['unknown', 'network_or_response_error']]) {
      expect(await provider.send(text)).toEqual({ status, reason, callbackData, ...(errorCode ? { errorCode } : {}) });
    }
    expect(fetcher).toHaveBeenCalledTimes(7);
  });
});

const mediaId = '789012';
const mediaUrl = 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=789012';
const document = { id: mediaId, name: 'compras.TXT', mimeType: 'text/plain' };

function metadata(extra = {}) {
  return Response.json({ id: mediaId, mime_type: 'text/plain', url: mediaUrl, ...extra });
}

describe('Meta Graph attachment download', () => {
  it('uses the phone-bound metadata route and downloads UTF-8 TXT from the Meta CDN', async () => {
    const body = '1 Anel Solar\n2 Fada Ladra de Sonhos';
    const size = Buffer.byteLength(body);
    const hash = createHash('sha256').update(body).digest();
    const fetcher = vi.fn().mockResolvedValueOnce(metadata({ file_size: String(size), sha256: hash.toString('hex') }))
      .mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
    const output = await transport(fetcher).downloadAttachment({ ...document, size, sha256: hash.toString('base64') });
    expect(output).toEqual({ name: document.name, mimeType: 'text/plain', bytes: Buffer.from(body) });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([`${graph}/${mediaId}?phone_number_id=${phoneNumberId}`, mediaUrl]);
    for (const [, request] of fetcher.mock.calls) {
      expect(request).toEqual(expect.objectContaining({ headers: { Authorization: `Bearer ${accessToken}` }, redirect: 'error' }));
    }
  });

  it('rejects a TXT whose bytes do not match the checksum confirmed by Meta', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(metadata())
      .mockResolvedValueOnce(new Response('changed', { headers: { 'Content-Type': 'text/plain' } }));
    await expect(transport(fetcher).downloadAttachment({ ...document, sha256: '0'.repeat(64) }))
      .rejects.toMatchObject({ message: expect.stringContaining('hash'), retryable: false });
  });

  it('rejects malformed or oversized metadata before sending a token to another host', async () => {
    for (const extra of [{ url: 'https://lookaside.fbsbx.com.example/file' }, { url: 'http://lookaside.fbsbx.com/file' },
      { url: 'https://lookaside.fbsbx.com:8888/file' }, { file_size: 65_537 }, { mime_type: 'text/html' }, { id: '123' }]) {
      const fetcher = vi.fn().mockResolvedValueOnce(metadata(extra));
      await expect(transport(fetcher).downloadAttachment(document)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
    const unusedFetcher = vi.fn();
    const provider = transport(unusedFetcher);
    await expect(provider.downloadAttachment({ ...document, id: '../other' })).rejects.toThrow();
    await expect(provider.downloadAttachment({ ...document, name: 'upload.html' })).rejects.toThrow();
    await expect(provider.downloadAttachment({ ...document, size: 65_537 })).rejects.toThrow();
    expect(unusedFetcher).not.toHaveBeenCalled();
  });

  it('enforces the byte limit on streamed bodies and validates UTF-8, MIME and matching sizes', async () => {
    const cancelled = vi.fn();
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(65_536)); controller.enqueue(new Uint8Array(1)); },
      cancel: cancelled,
    });
    const fetcher = vi.fn().mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response(stream, {
      headers: { 'Content-Type': 'application/octet-stream' },
    }));
    await expect(transport(fetcher).downloadAttachment(document)).rejects.toThrow(/64 KB/);
    expect(cancelled).toHaveBeenCalledOnce();

    for (const [retrieved, content, contentType, problem] of [
      [metadata(), new Uint8Array([0xc3, 0x28]), 'text/plain', /UTF-8/],
      [metadata(), 'html', 'text/html', /TXT/],
      [metadata({ file_size: 4 }), 'abc', 'text/plain', /tamanho/],
    ]) {
      const mediaFetcher = vi.fn().mockResolvedValueOnce(retrieved).mockResolvedValueOnce(
        new Response(content, { headers: { 'Content-Type': contentType } }),
      );
      await expect(transport(mediaFetcher).downloadAttachment(document)).rejects.toThrow(problem);
    }
  });
});
