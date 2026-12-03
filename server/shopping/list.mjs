import { randomUUID } from 'node:crypto';

const filterNames = ['setCode', 'collectorNumber', 'language', 'condition', 'finish'];
const headings = new Set([
  'commander', 'commanders', 'comandante', 'comandantes', 'command zone', 'companheiro', 'companion',
  'deck', 'decklist', 'main', 'mainboard', 'main deck', 'maindeck', 'principal', 'deck principal',
  'sideboard', 'side', 'maybe', 'maybeboard', 'maybe board', 'considering', 'cartas para substituir',
  'creatures', 'criaturas', 'lands', 'terrenos', 'artifacts', 'artefatos', 'enchantments', 'encantamentos',
  'planeswalkers', 'instants', 'instantaneas', 'sorceries', 'feiticos', 'spells', 'magicas', 'battles', 'batalhas',
]);

export function string(value, max = 180) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error('Texto vazio ou acima do limite.');
  return value.trim();
}

function quantity(value) {
  if (!Number.isInteger(value) || value < 1 || value > 999) throw new Error('Use quantidades de 1 a 999.');
  return value;
}

export function filters(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some((key) => !filterNames.includes(key))) throw new Error('Filtros inválidos.');
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, string(field, 55).toLowerCase()]));
}

export function listView({ sessionId, listId, revision, updatedAt, items, preferences }) {
  return { sessionId, listId, revision, updatedAt, items, preferences };
}

export function revise(state, revision, now) {
  if (state.revision !== revision) throw new Error('A lista mudou. Consulte get_list antes de repetir.');
  state.revision += 1;
  state.updatedAt = new Date(now()).toISOString();
  state.plan = null;
}

function identify(catalog, name, requestedFilters) {
  const match = catalog.resolveCards(name, requestedFilters);
  const candidates = match.candidates ?? [];
  const card = match.card ?? candidates[0];
  return {
    resolution: match.status,
    ...(match.status === 'resolved' && card ? { ...(card.scryfallId ? { scryfallId: card.scryfallId } : {}), ...(card.oracleId ? { oracleId: card.oracleId } : {}) } : {}),
    ...(match.status === 'ambiguous' ? { candidates: candidates.slice(0, 6) } : {}),
  };
}

function item(catalog, name, count, requestedFilters = {}) {
  name = string(name);
  return { id: randomUUID(), name, quantity: quantity(count), filters: requestedFilters,
    ...identify(catalog, name, requestedFilters) };
}

function merge(items, added) {
  for (const current of added) {
    const original = items.find((candidate) =>
      candidate.name.toLowerCase() === current.name.toLowerCase()
      && filterNames.every((key) => candidate.filters[key] === current.filters[key]));
    if (original) original.quantity = quantity(original.quantity + current.quantity);
    else items.push(current);
  }
  if (items.length > 250) throw new Error('Use até 250 itens diferentes por lista.');
  return items;
}

export function importList(state, catalog, { text, mode, expected_revision }, now) {
  if (!['merge', 'replace'].includes(mode)) throw new Error('Escolha merge ou replace.');
  string(text, 65_536);
  const rows = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  if (rows.length > 1000) throw new Error('Use até 1.000 linhas.');
  const added = [];
  const invalidLines = [];
  for (const [index, source] of rows.entries()) {
    const line = source.trim();
    if (!line || /^(?:\/\/|#)/.test(line)) continue;
    const heading = line.replace(/:\s*$/, '').replace(/\s*\(\d+\)$/, '')
      .normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    if (headings.has(heading)) continue;
    const match = /^(?:(\d+)\s*x?\s+)?(.+)$/i.exec(line.replace(/^(?:sb:\s*|c\s+)/i, ''));
    try {
      if (!match) throw new Error('Linha inválida.');
      const foil = /\s+\*F\*$/i.test(match[2]);
      const card = match[2].replace(/\s+\*F\*$/i, '');
      const printing = /\s+\(([\w-]+)\)\s*([\w-]+)?$/.exec(card)
        ?? /\s+\[([a-z0-9]{2,12})\](?:\s+([\w-]+))?$/i.exec(card);
      const name = printing ? card.slice(0, printing.index) : card;
      const requestedFilters = {};
      if (printing) requestedFilters.setCode = printing[1].toLowerCase();
      if (printing?.[2]) requestedFilters.collectorNumber = printing[2].toLowerCase();
      if (foil) requestedFilters.finish = 'foil';
      if (/^\d+$/.test(name)) throw new Error('Nome ausente.');
      added.push(item(catalog, name, match[1] ? Number(match[1]) : 1, requestedFilters));
    } catch (error) {
      invalidLines.push({ line: index + 1, text: source.slice(0, 180), reason: error.message });
    }
  }
  if (!added.length) return { ...listView(state), invalidLines, imported: 0 };
  const next = merge(mode === 'merge' ? structuredClone(state.items) : [], added);
  revise(state, expected_revision, now);
  state.items = next;
  return { ...listView(state), invalidLines, imported: added.length };
}

export function editList(state, catalog, { operations, expected_revision }, now) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 250)
    throw new Error('Informe as operações de edição.');
  const next = structuredClone(state.items);
  for (const operation of operations) {
    const { type, item_id, name, quantity: count } = operation;
    if (type === 'add') {
      merge(next, [item(catalog, name, count, filters(operation.filters))]);
      continue;
    }
    const index = next.findIndex(({ id }) => item_id === id);
    if (index === -1) throw new Error('Item não encontrado na lista.');
    if (type === 'remove') next.splice(index, 1);
    else if (type === 'update') {
      const original = next[index];
      const requested = item(catalog, name ?? original.name, count ?? original.quantity,
        operation.filters === undefined ? original.filters : filters(operation.filters));
      next[index] = { ...requested, id: original.id };
    } else throw new Error('Operação inválida.');
  }
  revise(state, expected_revision, now);
  state.items = next;
  return listView(state);
}

export function preferences(state, catalog, { patch, expected_revision }, now) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('Preferências inválidas.');
  const next = { ...state.preferences };
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'storeIds') {
      if (value === null) delete next.storeIds;
      else {
        const stores = new Set(catalog.listStores().map(({ id }) => id));
        if (!Array.isArray(value) || !value.length || value.some((id) => !stores.has(id)))
          throw new Error('Informe lojas cadastradas ou null para buscar globalmente.');
        next.storeIds = [...new Set(value)];
      }
    } else if (key === 'mode') {
      if (!['balanced', 'price', 'fewer_stores'].includes(value)) throw new Error('Modo inválido.');
      next.mode = value;
    } else if (['maxStores', 'preferredStores'].includes(key)) {
      if (key === 'maxStores' && value === null) delete next.maxStores;
      else if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error('Número de lojas inválido.');
      else next[key] = value;
    } else throw new Error('Preferência desconhecida.');
  }
  revise(state, expected_revision, now);
  state.preferences = next;
  return listView(state);
}
