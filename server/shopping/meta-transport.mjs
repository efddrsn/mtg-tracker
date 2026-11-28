import { createHash } from 'node:crypto';

const carrier = 'whatsapp';
const graphOrigin = 'https://graph.facebook.com';
const mediaHosts = new Set(['lookaside.fbsbx.com', 'lookaside.facebook.com']);
const capabilities = Object.freeze({ minCards: 2, maxCards: 10, maxCardBodyLength: 160, maxTextLength: 4096 });
const maxAttachmentBytes = 65_536;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function normalizeMetaRecipient(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  if (/^\+?[1-9]\d{5,14}$/.test(normalized)) return normalized.replace(/^\+/, '');
  if (/^[A-Z]{2}\.(?:ENT\.)?[A-Za-z0-9]{1,128}$/.test(normalized)) return normalized;
  return null;
}

export function metaCallbackData(idempotencyKey) {
  if (typeof idempotencyKey !== 'string' || !idempotencyKey.length)
    throw new TypeError('Chave de envio do WhatsApp inválida.');
  return createHash('sha256').update(idempotencyKey).digest('hex');
}

function httpsUrl(value) {
  if (typeof value !== 'string') throw new TypeError('URL do WhatsApp inválida.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError('URL do WhatsApp inválida.');
  return url;
}

function checkedText(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new TypeError('Texto do WhatsApp fora do limite.');
  return value;
}

function cardText(value) {
  const lines = checkedText(value, 65_536).trim().split(/\r\n|\r|\n/);
  const body = [...lines.slice(0, 2), lines.slice(2).join(' ')].filter(Boolean).join('\n');
  return checkedText(body, capabilities.maxCardBodyLength);
}

function messagePayload(message) {
  switch (message.type) {
    case 'text':
      return { type: 'text', text: { body: checkedText(message.text, capabilities.maxTextLength), preview_url: false } };
    case 'image':
      return { type: 'image', image: { link: httpsUrl(message.imageUrl).href,
        ...(message.caption === undefined ? {} : { caption: checkedText(message.caption, 1024) }) } };
    case 'carousel': {
      if (!Array.isArray(message.cards) || message.cards.length < capabilities.minCards || message.cards.length > capabilities.maxCards)
        throw new TypeError('Quantidade de cards fora do limite do WhatsApp.');
      const cards = message.cards.map((card, card_index) => ({
        card_index,
        type: 'cta_url',
        header: { type: 'image', image: { link: httpsUrl(card.imageUrl).href } },
        body: { text: cardText(card.cardDescription ?? card.description) },
        action: { name: 'cta_url', parameters: { display_text: 'Ver na loja', url: httpsUrl(card.url).href } },
      }));
      return { type: 'interactive', interactive: { type: 'carousel', body: { text: checkedText(message.header, 1024) },
        action: { cards } } };
    }
    default:
      throw new TypeError('Tipo de mensagem do WhatsApp inválido.');
  }
}

function mime(value) {
  return typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : null;
}

function attachmentSize(value) {
  if (value === undefined || value === null) return null;
  const size = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(size) || size < 1 || size > maxAttachmentBytes)
    throw new Error('Envie um arquivo TXT de até 64 KB.');
  return size;
}

async function readAttachment(response) {
  try {
    attachmentSize(response.headers.get('content-length'));
    if (!['text/plain', 'application/octet-stream'].includes(mime(response.headers.get('content-type'))))
      throw new Error('O arquivo recebido não é um TXT.');
    if (!response.body) throw new Error('O arquivo TXT está vazio.');
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      attachmentSize(size);
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  attachmentSize(size);
  const bytes = Buffer.concat(chunks, size);
  try {
    utf8.decode(bytes);
  } catch {
    throw new Error('Salve o arquivo TXT em UTF-8 e envie novamente.');
  }
  return bytes;
}

export function createMetaTransport({ phoneNumberId, accessToken, graphVersion = 'v27.0', allowedRecipients,
  fetcher = fetch, requestTimeoutMs = 15_000 } = {}) {
  if (typeof phoneNumberId !== 'string' || !/^\d{1,32}$/.test(phoneNumberId))
    throw new TypeError('ID do número WhatsApp inválido.');
  if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken))
    throw new TypeError('Token da Meta inválido.');
  if (typeof graphVersion !== 'string' || !/^v[1-9]\d*\.\d+$/.test(graphVersion))
    throw new TypeError('Versão da Graph API inválida.');
  if (typeof fetcher !== 'function' || !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 2_147_483_647)
    throw new TypeError('Configuração HTTP da Meta inválida.');
  const configured = typeof allowedRecipients === 'string' ? allowedRecipients.split(',') : allowedRecipients;
  if (!Array.isArray(configured) || !configured.length)
    throw new TypeError('Configure pelo menos um destinatário de teste autorizado.');
  const recipients = new Set(configured.map(normalizeMetaRecipient));
  if (recipients.has(null)) throw new TypeError('Destinatário de teste inválido.');

  const graph = `${graphOrigin}/${graphVersion}`;
  const headers = { Authorization: `Bearer ${accessToken}` };
  const conversationPrefix = `meta:${phoneNumberId}:`;
  function isAllowedRecipient(value) {
    return recipients.has(normalizeMetaRecipient(value));
  }

  async function send(message) {
    const recipient = typeof message?.conversation === 'string' && message.conversation.startsWith(conversationPrefix)
      ? normalizeMetaRecipient(message.conversation.slice(conversationPrefix.length)) : null;
    if (!isAllowedRecipient(recipient)) return { status: 'failed', reason: 'recipient_not_allowed' };
    let callbackData;
    let payload;
    try {
      callbackData = metaCallbackData(message.idempotencyKey);
      payload = messagePayload(message);
    } catch {
      return { status: 'failed', reason: 'invalid_message' };
    }
    try {
      const response = await fetcher(`${graph}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(requestTimeoutMs),
        body: JSON.stringify({ messaging_product: carrier, recipient_type: 'individual',
          [recipient.includes('.') ? 'recipient' : 'to']: recipient, biz_opaque_callback_data: callbackData, ...payload }),
      });
      if (!response.ok) {
        const status = response.status >= 400 && response.status < 500 && response.status !== 408 ? 'failed' : 'unknown';
        let reason = `http_${response.status}`;
        let errorCode;
        if (status === 'failed') {
          const error = (await response.json().catch(() => null))?.error;
          if (Number.isSafeInteger(error?.code) && error.code > 0) errorCode = error.code;
          if (error?.code === 131047) reason = 'window_closed';
          if (response.status === 429) reason = 'rate_limited';
        } else {
          await response.body?.cancel().catch(() => {});
        }
        return { status, callbackData, reason, ...(errorCode ? { errorCode } : {}) };
      }
      const accepted = (await response.json())?.messages?.[0];
      if (typeof accepted?.id !== 'string' || !accepted.id.trim())
        return { status: 'unknown', callbackData, reason: 'missing_message_id' };
      return { status: 'accepted', id: accepted.id, callbackData };
    } catch {
      return { status: 'unknown', callbackData, reason: 'network_or_response_error' };
    }
  }

  async function downloadAttachment({ id, name, mimeType, size, sha256 } = {}) {
    if (typeof id !== 'string' || !/^\d{1,32}$/.test(id)) throw new Error('Identificador do arquivo inválido.');
    if (typeof name !== 'string' || name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(name)
      || !/\.txt$/i.test(name) || mime(mimeType) !== 'text/plain')
      throw new Error('Envie um arquivo TXT em UTF-8.');
    const declaredSize = attachmentSize(size);
    const request = { headers, redirect: 'error', signal: AbortSignal.timeout(requestTimeoutMs) };
    let metadata;
    try {
      const response = await fetcher(`${graph}/${id}?phone_number_id=${phoneNumberId}`, request);
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Metadados indisponíveis.');
      }
      metadata = await response.json();
    } catch {
      throw new Error('Não foi possível consultar o arquivo TXT no WhatsApp.');
    }
    if (metadata?.id !== id || mime(metadata.mime_type) !== 'text/plain')
      throw new Error('O arquivo recebido não é um TXT.');
    const verifiedSize = attachmentSize(metadata.file_size);
    if (declaredSize !== null && verifiedSize !== null && declaredSize !== verifiedSize)
      throw new Error('O tamanho do arquivo TXT não corresponde ao informado.');
    let download;
    try {
      const url = httpsUrl(metadata.url);
      if (url.port || !mediaHosts.has(url.hostname)) throw new Error('Servidor de mídia inválido.');
      download = await fetcher(url.href, request);
      if (!download.ok) {
        await download.body?.cancel().catch(() => {});
        throw new Error('Mídia indisponível.');
      }
    } catch {
      throw new Error('Não foi possível baixar o arquivo TXT do WhatsApp.');
    }
    const bytes = await readAttachment(download);
    const expectedSize = verifiedSize ?? declaredSize;
    if (expectedSize !== null && bytes.length !== expectedSize)
      throw new Error('O tamanho do arquivo TXT não corresponde ao informado.');
    const hash = createHash('sha256').update(bytes).digest();
    for (const original of [sha256, metadata.sha256]) {
      if (original == null) continue;
      const provided = typeof original === 'string' && /^[a-f\d]{64}$/i.test(original)
        ? Buffer.from(original, 'hex') : typeof original === 'string' && /^[A-Za-z\d+/_-]{43}=?$/.test(original)
          ? Buffer.from(original, 'base64') : null;
      if (!provided || !hash.equals(provided))
        throw Object.assign(new Error('O arquivo TXT não corresponde ao hash informado.'), { retryable: false });
    }
    return { name, mimeType: 'text/plain', bytes };
  }

  return { capabilities, isAllowedRecipient, send, downloadAttachment };
}
