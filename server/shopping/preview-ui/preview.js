const byId = (id) => document.getElementById(id);
const banner = byId('mode-banner');
const transcript = byId('transcript');
const composer = byId('composer');
const input = byId('message');
const fileInput = byId('attachment');
const fileName = byId('attachment-name');
const removeAttachment = byId('remove-attachment');
const feedback = byId('feedback');
const retryButton = byId('retry');
const sendButton = byId('send');
const shortcuts = [...document.querySelectorAll('[data-command]')];
const listItems = byId('list-items');
const emptyList = byId('empty-list');
const listCount = byId('list-count');
const storeItems = byId('store-items');
const scopeOptions = byId('scope-options');
const scopeCurrent = byId('scope-current');

const maxAttachmentBytes = 65_536;
const dateTime = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const accessLabels = {
  blocked: 'bloqueada', paused: 'pausada', failed: 'falha na coleta',
  partial: 'coleta parcial', complete: 'coleta concluída', available: 'acessível',
  unknown: 'acesso pendente', accessible: 'acessível', active: 'acessível',
};
const resolutionLabels = { ambiguous: 'versão ambígua', unmatched: 'sem identificação', unresolved: 'sem identificação' };

let state;
let busy = false;
let attachment = null;
let readingFile = false;
let retry = null;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function httpsUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

function showFeedback(message = '', { error = false, retryAction = null } = {}) {
  feedback.textContent = message;
  feedback.dataset.error = String(error);
  retry = retryAction;
  retryButton.hidden = !retry;
}

function updateControls() {
  const disabled = !state || busy;
  input.disabled = disabled;
  fileInput.disabled = disabled || readingFile;
  sendButton.disabled = disabled || readingFile;
  scopeOptions.disabled = disabled;
  retryButton.disabled = busy;
  removeAttachment.disabled = disabled || readingFile;
  for (const button of shortcuts) button.disabled = disabled;
  for (const control of listItems.querySelectorAll('button, input')) control.disabled = disabled;
  composer.setAttribute('aria-busy', String(busy));
}

function selectAttachment(next) {
  attachment = next;
  fileName.textContent = next?.name ?? '';
  removeAttachment.hidden = !next;
  if (!next) fileInput.value = '';
}

function renderSide(next) {
  const items = next.list.items ?? [];
  const units = items.reduce((total, { quantity }) => total + quantity, 0);
  listCount.textContent = items.length ? `${items.length} ${items.length === 1 ? 'carta' : 'cartas'} · ${units} un.` : '';
  emptyList.hidden = items.length > 0;
  emptyList.textContent = 'A lista está vazia.';
  listItems.replaceChildren(...items.map((item, index) => {
    const row = element('li');
    const title = element('div');
    const position = `#${index + 1}`;
    const qualifiers = [
      position,
      item.filters?.setCode?.toUpperCase(),
      item.filters?.collectorNumber,
      item.filters?.language,
      item.filters?.condition,
      item.filters?.finish,
      resolutionLabels[item.resolution],
    ].filter(Boolean);
    title.append(element('p', 'item-name', item.name));
    title.append(element('p', 'item-meta', qualifiers.join(' · ')));

    const editor = element('form', 'item-edit');
    const quantity = element('input');
    quantity.type = 'number';
    quantity.min = '1';
    quantity.max = '999';
    quantity.required = true;
    quantity.value = String(item.quantity);
    quantity.setAttribute('aria-label', `Quantidade de ${item.name}`);
    const save = element('button', 'quiet', 'Salvar');
    save.type = 'submit';
    save.setAttribute('aria-label', `Salvar quantidade de ${item.name}`);
    editor.append(quantity, save);
    editor.addEventListener('submit', (event) => {
      event.preventDefault();
      if (quantity.valueAsNumber !== item.quantity) {
        void newMessage(`/quantidade ${quantity.valueAsNumber} ${position}`);
      }
    });
    row.append(title, editor);
    return row;
  }));

  const selected = new Set(next.list.preferences?.storeIds ?? []);
  scopeCurrent.textContent = selected.size ? `${selected.size} em uso` : 'Todas as lojas';
  const stores = (next.stores ?? []).map((store) => {
    const label = element('label', 'store-option');
    const checkbox = element('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'store';
    checkbox.value = store.id;
    checkbox.checked = selected.has(store.id);
    checkbox.disabled = !store.enabled && !checkbox.checked;

    const text = element('span', '', store.name);
    const details = [store.enabled ? accessLabels[store.accessStatus] : 'Desabilitada'];
    const lastSuccess = store.lastSuccessAt && new Date(store.lastSuccessAt);
    if (lastSuccess && !Number.isNaN(lastSuccess.valueOf())) details.push(`Atualizada em ${dateTime.format(lastSuccess)}`);
    const lastImport = store.lastOfferImportAt && new Date(store.lastOfferImportAt);
    if (lastImport && !Number.isNaN(lastImport.valueOf())) details.push(`Arquivo recebido em ${dateTime.format(lastImport)}`);
    if (details.some(Boolean)) text.append(element('small', '', details.filter(Boolean).join(' · ')));
    label.append(checkbox, text);
    return label;
  });
  storeItems.replaceChildren(...(stores.length ? stores : [element('p', 'secondary', 'Nenhuma loja cadastrada.')]));
}

function renderState(next) {
  if (!next?.list || !Array.isArray(next.stores)) throw new Error('O servidor retornou um estado incompleto.');
  state = next;
  const modeText = next.mode === 'fixture'
    ? 'Dados demonstrativos. Preços, estoque e links são de teste.'
    : 'Catálogo local. A cobertura depende da última coleta de cada loja.';
  const agentText = next.agent === 'model' ? 'Modelo conectado.' : 'Modo de comandos.';
  banner.textContent = `Prévia local · ${modeText} ${agentText}`;
  for (const button of shortcuts) {
    if (button.dataset.command === 'carregar exemplo') button.hidden = next.mode !== 'fixture';
  }
  renderSide(next);
  updateControls();
}

function appendBubble(role, message, attachmentName) {
  const row = element('li', `message message-${role}`);
  row.append(element('span', 'message-label', role === 'user' ? 'Você' : 'Agente'));
  const bubble = element('div', 'bubble');
  if (message) {
    const copy = element('p');
    for (const [index, line] of message.split('\n').entries()) {
      if (index) copy.append('\n');
      const link = role === 'agent' && httpsUrl(line);
      copy.append(link ? externalLink(link, state.mode === 'fixture' ? 'Abrir link de teste' : link) : line);
    }
    bubble.append(copy);
  }
  if (attachmentName) bubble.append(element('p', 'attachment-label', `Arquivo TXT · ${attachmentName}`));
  row.append(bubble);
  transcript.append(row);
}

function makeImage(url, name) {
  const media = element('div', 'offer-media');
  const missing = () => {
    media.replaceChildren(element('span', '', 'Imagem indisponível'));
  };
  if (!url) {
    missing();
    return media;
  }
  const image = element('img');
  image.alt = name;
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('error', missing, { once: true });
  image.src = url;
  media.append(image);
  return media;
}

function externalLink(url, label) {
  const anchor = element('a', '', label);
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function offerCard({ name, imageUrl, url, description }, { single = false, fixture = false } = {}) {
  const title = name || 'Oferta';
  const card = element(single ? 'article' : 'li', single ? 'offer offer-single' : 'offer');
  const lines = (description ?? '').split('\n');
  if (lines[0]?.trim() === title) lines.shift();
  card.append(makeImage(httpsUrl(imageUrl), title), element('p', 'offer-name', title),
    element('p', 'offer-description', lines.join('\n').trim()));

  const action = element('p', 'offer-action');
  const link = httpsUrl(url);
  if (link) {
    const anchor = externalLink(link, fixture ? 'Abrir link de teste' : 'Abrir oferta na loja');
    anchor.setAttribute('aria-label', `${anchor.textContent}: ${title}`);
    action.append(anchor);
  } else {
    action.append(element('span', '', 'Link indisponível'));
  }
  card.append(action);
  return card;
}

function appendReplies(messages) {
  const stores = new Map(state.stores.map(({ id, name }) => [id, name]));
  const groups = new Map();
  const fixture = state.mode === 'fixture';

  for (const message of messages ?? []) {
    if (message.type === 'text' && !message.storeId) {
      appendBubble('agent', message.text);
      continue;
    }
    if (!['carousel', 'image', 'text'].includes(message.type)) continue;

    const lines = (message.caption ?? message.text ?? '').trim().split('\n');
    const storeName = stores.get(message.storeId);
    const firstLine = lines[0] ?? '';
    const hasHeader = Boolean(storeName && (firstLine === storeName || firstLine.startsWith(`${storeName} · `)));
    const header = message.header ?? (hasHeader ? lines.shift() : '');
    const groupName = storeName || header?.split(' · ')[0] || 'Oferta';
    let group = groups.get(message.storeId);
    if (!group) {
      group = element('li', 'store-group');
      group.setAttribute('aria-label', groupName);
      group.append(element('h3', '', groupName));
      groups.set(message.storeId, group);
      transcript.append(group);
    }
    if (header && header !== group.dataset.header) {
      group.dataset.header = header;
      const summary = header.startsWith(`${groupName} · `) ? header.slice(groupName.length + 3) : header;
      if (summary !== groupName) group.append(element('p', 'store-summary', summary));
    }

    if (message.type === 'carousel') {
      const cards = element('ul', 'carousel');
      cards.tabIndex = 0;
      cards.setAttribute('aria-label', `Carrossel de ofertas de ${groupName}`);
      cards.append(...(message.cards ?? []).map((card) => offerCard(card, { fixture })));
      group.append(cards);
    } else {
      const url = httpsUrl(lines.at(-1)) ? lines.pop() : message.url;
      const name = lines.shift();
      group.append(offerCard({ name, url, imageUrl: message.imageUrl,
        description: lines.filter((line) => line !== 'Imagem indisponível.').join('\n') }, { single: true, fixture }));
    }
  }
}

async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const problem = await response.json().catch(() => ({}));
    throw new Error(typeof problem.error === 'string' ? problem.error : `Servidor indisponível (HTTP ${response.status}).`);
  }
  return response.json();
}

async function loadState() {
  if (busy) return;
  busy = true;
  updateControls();
  showFeedback();
  try {
    renderState(await request('/api/preview/state'));
  } catch (error) {
    banner.textContent = 'Prévia local indisponível.';
    showFeedback(error.message, { error: true, retryAction: loadState });
  } finally {
    busy = false;
    updateControls();
  }
}

async function sendMessage(payload, fromComposer) {
  if (busy || !state) return;
  busy = true;
  updateControls();
  showFeedback('Aguardando resposta…');
  try {
    const next = await request('/api/preview/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    renderState(next);
    appendBubble('user', payload.text, payload.attachment?.name);
    const outgoing = transcript.lastElementChild;
    appendReplies(next.messages);
    if (fromComposer && input.value.trim() === (payload.text ?? '') && attachment === (payload.attachment ?? null)) {
      input.value = '';
      selectAttachment(null);
    }
    showFeedback();
    if (next.messages?.some(({ type }) => type === 'carousel')) {
      const firstReply = outgoing.nextElementSibling.getBoundingClientRect();
      transcript.scrollTop += firstReply.top - transcript.getBoundingClientRect().top - 10;
    } else {
      transcript.scrollTop = transcript.scrollHeight;
    }
  } catch (error) {
    showFeedback(error.message, { error: true, retryAction: () => sendMessage(payload, fromComposer) });
  } finally {
    busy = false;
    updateControls();
    if (fromComposer) input.focus({ preventScroll: true });
  }
}

async function newMessage(text, file = null, fromComposer = false) {
  const payload = { messageId: crypto.randomUUID() };
  if (text) payload.text = text;
  if (file) payload.attachment = file;
  await sendMessage(payload, fromComposer);
}

composer.addEventListener('submit', (event) => {
  event.preventDefault();
  if (readingFile) return;
  const text = input.value.trim();
  if (!text && !attachment) {
    showFeedback('Digite uma mensagem ou anexe um TXT.');
    input.focus();
    return;
  }
  void newMessage(text, attachment, true);
});

fileInput.addEventListener('change', async () => {
  const file = fileInput.files[0];
  if (!file) return;
  readingFile = true;
  updateControls();
  showFeedback();
  try {
    if (!/\.txt$/i.test(file.name) || file.size > maxAttachmentBytes) {
      throw new Error('Escolha um arquivo TXT de até 64 KB.');
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (!text.trim()) throw new Error('O arquivo TXT está vazio.');
    selectAttachment({ name: file.name, text });
  } catch (error) {
    selectAttachment(null);
    const message = error instanceof TypeError ? 'O arquivo TXT precisa usar a codificação UTF-8.' : error.message;
    showFeedback(message, { error: true });
  } finally {
    readingFile = false;
    updateControls();
  }
});

removeAttachment.addEventListener('click', () => {
  selectAttachment(null);
  showFeedback();
  input.focus();
});
for (const button of shortcuts) {
  button.addEventListener('click', () => void newMessage(button.dataset.command));
}
byId('scope-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const ids = new FormData(event.currentTarget).getAll('store');
  if (ids.length) void newMessage(`/lojas ${ids.join(',')}`);
  else showFeedback('Selecione uma loja ou use “Todas as lojas”.');
});
byId('all-stores').addEventListener('click', () => void newMessage('/lojas todas'));
retryButton.addEventListener('click', () => void retry?.());

void loadState();
