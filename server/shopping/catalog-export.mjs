import { TextDecoder } from 'node:util';

export const maxOfferExportBytes = 32 * 1024 * 1024;
const columns = ['sku', 'nome', 'edicao', 'numero', 'idioma', 'condicao', 'acabamento',
  'preco_brl', 'quantidade', 'url', 'verificado_em'];

function* table(text, delimiter) {
  let cells = [];
  let value = '';
  let line = 1;
  let start = 1;
  let quoting = false;
  let closed = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoting) {
      if (char === '"' && text[i + 1] === '"') { value += '"'; i += 1; }
      else if (char === '"') { quoting = false; closed = true; }
      else {
        value += char;
        if (char === '\n' || char === '\r' && text[i + 1] !== '\n') line += 1;
      }
    } else if (char === delimiter || char === '\n' || char === '\r') {
      cells.push(value.trim());
      value = '';
      closed = false;
      if (char !== delimiter) {
        if (cells.some(Boolean)) yield { cells, line: start };
        cells = [];
        if (char === '\r' && text[i + 1] === '\n') i += 1;
        line += 1;
        start = line;
      }
    } else if (char === '"' && !value && !closed) {
      quoting = true;
    } else {
      if (closed || char === '"') throw new Error(`Linha ${line}: aspas inválidas.`);
      value += char;
    }
  }
  if (quoting) throw new Error(`Linha ${start}: campo entre aspas não foi fechado.`);
  cells.push(value.trim());
  if (cells.some(Boolean)) yield { cells, line: start };
}

function textValue(value, label, max = 180) {
  const text = value.replace(/\s+/g, ' ');
  if (text.length > max || /[\p{Cc}\p{Cf}]/u.test(text)) throw new Error(`${label} inválido.`);
  return text || null;
}

function currencyCents(value) {
  const text = value.replace(/^R\$\s*/, '');
  const local = /^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(text);
  const digits = local ? text.replaceAll('.', '') : text;
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(digits);
  const cents = match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : NaN;
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error('preco_brl precisa ser um valor positivo em reais.');
  return cents;
}

function verificationTime(value, now) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  const time = Date.parse(value);
  if (!match || !Number.isFinite(time) || time > now) throw new Error('verificado_em precisa ser uma data ISO com fuso e sem data futura.');
  const offset = match[2] === 'Z' ? 0 : (Number(match[3]) * 60 + Number(match[4])) * (match[2][0] === '-' ? -1 : 1);
  if (new Date(time + offset * 60_000).toISOString().slice(0, 19) !== match[1]) throw new Error('verificado_em tem data inválida.');
  return new Date(time).toISOString();
}

function directOfferUrl(value, base) {
  const url = URL.parse(value);
  const host = (link) => link.hostname.replace(/^www\./, '');
  const ligaOffer = url?.searchParams.get('view') === 'ecom/item'
    && (url.searchParams.get('refid') || url.searchParams.get('card'));
  const navigation = /^\/(?:search|busca|collections?|categories|categorias|cart|carrinho|checkout|login)(?:\/|$)/i.test(url?.pathname);
  const productInCollection = /^\/collections\/[^/]+\/products\/[^/]+/i.test(url?.pathname);
  const genericOffer = url?.pathname !== '/' && url?.searchParams.get('view') !== 'ecom/itens'
    && (!navigation || productInCollection);
  const sensitive = /^(?:token|auth|key|session(?:_id)?|password|access_token|api_key)$/i;
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || host(url) !== host(new URL(base))
    || !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i.test(host(url)) || value.length > 2048
    || [...url.searchParams.keys()].some((key) => sensitive.test(key)) || !(ligaOffer || genericOffer)) {
    throw new Error('url precisa apontar para a oferta pública HTTPS da loja.');
  }
  return url.href;
}

function normalizeOffer(data, store, now) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(data.sku)) throw new Error('sku inválido.');
  const rawName = textValue(data.nome, 'nome');
  if (!rawName) throw new Error('nome é obrigatório.');
  const rawSet = textValue(data.edicao, 'edicao', 20);
  const setCode = rawSet?.toLowerCase() ?? null;
  if (setCode && !/^[a-z0-9][a-z0-9-]{1,19}$/.test(setCode)) throw new Error('edicao precisa ser o código da edição.');
  const collectorNumber = textValue(data.numero, 'numero', 20);
  const rawLanguage = textValue(data.idioma, 'idioma', 8);
  const languageCode = rawLanguage?.toLowerCase() ?? null;
  const language = ({ br: 'pt', jp: 'ja' })[languageCode] ?? languageCode;
  if (language && !/^[a-z]{2}(?:-[a-z]{2})?$/.test(language)) throw new Error('idioma precisa ser um código, por exemplo pt ou en.');
  const rawCondition = textValue(data.condicao, 'condicao', 32);
  const condition = rawCondition?.toLowerCase() ?? null;
  const finishText = textValue(data.acabamento, 'acabamento', 32)?.toLowerCase() ?? null;
  const finish = finishText === 'normal' ? 'nonfoil' : finishText;
  if (finish && !['nonfoil', 'foil', 'etched'].includes(finish)) throw new Error('acabamento precisa ser nonfoil, foil ou etched.');
  const quantity = Number(data.quantidade);
  if (!/^\d+$/.test(data.quantidade) || !Number.isSafeInteger(quantity)) throw new Error('quantidade precisa ser um inteiro não negativo.');
  return { sourceOfferKey: `merchant-export:${data.sku}`, sourceCardId: data.sku, rawName, rawSet, setCode, collectorNumber,
    rawLanguage, language, rawCondition, condition, finish, currency: 'BRL', priceCents: currencyCents(data.preco_brl), quantity,
    availability: quantity ? 'in_stock' : 'out_of_stock', sourceUrl: directOfferUrl(data.url, store.baseUrl),
    observedAt: verificationTime(data.verificado_em, now) };
}

function parseOfferExport(store, bytes, now) {
  if (!(bytes instanceof Uint8Array) || bytes.length > maxOfferExportBytes) throw new Error('Envie um arquivo CSV/TSV de até 32 MiB.');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('O arquivo precisa estar em UTF-8.');
  }
  const firstLine = text.trimStart().split(/\r?\n|\r/, 1)[0];
  const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(';') ? ';' : ',';
  const rows = table(text, delimiter);
  const header = rows.next().value?.cells;
  if (!header || header.length !== columns.length || new Set(header).size !== columns.length
    || columns.some((column) => !header.includes(column))) {
    throw new Error(`Cabeçalho esperado: ${columns.join(', ')}.`);
  }
  const offers = [];
  const seen = new Set();
  for (const { cells, line } of rows) {
    try {
      if (cells.length !== header.length) throw new Error('Número de colunas diferente do cabeçalho.');
      const data = Object.fromEntries(header.map((column, i) => [column, cells[i]]));
      const offer = normalizeOffer(data, store, now);
      if (seen.has(offer.sourceOfferKey)) throw new Error(`SKU duplicado: ${data.sku}.`);
      seen.add(offer.sourceOfferKey);
      offers.push(offer);
    } catch (error) {
      throw new Error(`Linha ${line}: ${error.message}`, { cause: error });
    }
  }
  if (!offers.length) throw new Error('O arquivo não tem ofertas.');
  return offers;
}

export function importMerchantOffers(catalog, storeId, bytes, { dryRun = false, now = Date.now } = {}) {
  const store = catalog.getStore(storeId);
  if (!store?.enabled) throw new Error('Cadastre e habilite a loja antes da importação.');
  const offers = parseOfferExport(store, bytes, now());
  const run = catalog.beginOfferExport(storeId, dryRun);
  const metrics = { inStock: offers.filter(({ quantity }) => quantity > 0).length, outOfStock: 0 };
  metrics.outOfStock = offers.length - metrics.inStock;
  try {
    catalog.stageCrawlPage(run.id, { listings: offers, reportedTotal: offers.length, responseBytes: bytes.length }, offers, { terminal: true });
    return catalog.finishCrawl(run.id, { status: 'complete', errors: [], metrics });
  } catch (error) {
    catalog.finishCrawl(run.id, { status: 'failed', errors: [error.message], metrics });
    throw error;
  }
}
