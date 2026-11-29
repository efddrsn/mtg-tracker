import { demoCardNames } from './fixture-catalog.mjs';
export { createFixtureCatalog as createMetaFixtureCatalog } from './fixture-catalog.mjs';

const help = '[FIXTURE] Envie um TXT ou uma decklist com uma quantidade e um nome por linha. '
  + 'Comandos: /lista, /quantidade 2 Sol Ring, /comprar, /carrossel 1|2|10|11, /lojas, /limpar. '
  + 'Preços, estoque e links de compra são demonstrativos.';

const answer = (content) => ({ role: 'assistant', content });
function call(id, name, args) {
  return { role: 'assistant', content: null, tool_calls: [
    { id: `fixture_${id}`, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } },
  ] };
}
const preset = (names) => names.map((name) => `1 ${name}`).join('\n');

export function metaFixtureModel({ messages }) {
  const user = messages.findLast(({ role }) => role === 'user').content;
  const last = messages.at(-1);
  const attachment = user.includes('O usuário enviou um documento TXT nesta mensagem.');
  const size = /^\/carrossel (1|2|10|11)$/i.exec(user)?.[1];
  const double = user === '/lojas';
  const runPurchase = Boolean(size || double || user === '/comprar');
  const quantity = /^\/quantidade (\d+) (.+)$/i.exec(user);
  const importText = /^\d+\s+/.test(user) && !attachment;
  if (last.role === 'user') {
    if (user === '/limpar') return call('reset', 'start_session');
    if (attachment || runPurchase || quantity || importText || user === '/lista') return call('list', 'get_list');
    return answer(help);
  }
  const result = JSON.parse(last.content);
  if (result.error) return answer(`[FIXTURE] ${result.error}`);
  if (last.tool_call_id === 'fixture_reset') return answer('[FIXTURE] Lista de teste reiniciada.');
  if (last.tool_call_id === 'fixture_list') {
    const { items, revision, listId } = result;
    if (attachment) return call('import', 'import_attachment', { mode: 'merge', expected_revision: revision });
    if (importText) return call('import', 'import_list', { mode: 'merge', expected_revision: revision, text: user });
    if (size || double) {
      const names = size ? demoCardNames.slice(0, Number(size))
        : ['Sol Ring', 'Lightning Bolt', 'Plains', 'Ponder'];
      return call('import', 'import_list', { mode: 'replace', expected_revision: revision, text: preset(names) });
    }
    if (quantity) {
      const item = items.find(({ name }) => name.toLowerCase() === quantity[2].toLowerCase());
      if (!item) return answer('[FIXTURE] Carta não encontrada. Consulte /lista.');
      return call('edit', 'edit_list', { expected_revision: revision,
        operations: [{ type: 'update', item_id: item.id, quantity: Number(quantity[1]) }] });
    }
    if (runPurchase) return call('plan', 'optimize_purchase', { list_id: listId, revision });
    return answer(`[FIXTURE] ${items.map(({ quantity, name }) => `${quantity} × ${name}`).join(', ') || 'Lista vazia.'}`);
  }
  if (last.tool_call_id === 'fixture_import' || last.tool_call_id === 'fixture_edit') {
    const { items, listId, revision, invalidLines = [] } = result;
    if (runPurchase) return call('plan', 'optimize_purchase', { list_id: listId, revision });
    const units = items.reduce((sum, item) => sum + item.quantity, 0);
    return answer(`[FIXTURE] A lista está com ${units} unidade(s).${invalidLines.length ? ` Linhas inválidas: ${invalidLines.map(({ line }) => line).join(', ')}.` : ''}`);
  }
  const plan = last.tool_call_id === 'fixture_plan' ? result
    : JSON.parse(messages.findLast(({ tool_call_id }) => tool_call_id === 'fixture_plan').content);
  if (last.tool_call_id === 'fixture_plan') return call('summary', 'send_plan_summary', { plan_id: plan.planId });
  const group = plan.groups.find(({ storeId }) =>
    !messages.some(({ tool_call_id }) => tool_call_id === `fixture_${storeId}`));
  if (group) return call(group.storeId, 'send_carousel', { plan_id: plan.planId, store_id: group.storeId });
  const receipts = messages.filter(({ role, tool_call_id }) => role === 'tool' && tool_call_id?.startsWith('fixture_fixture-'))
    .flatMap(({ content }) => JSON.parse(content).receipts ?? []);
  if (receipts.some(({ status }) => status === 'failed' || status === 'unknown'))
    return answer('[FIXTURE] Houve falha ou resultado incerto em pelo menos um envio de mídia. Confira os recibos.');
  return answer('[FIXTURE] Resultado demonstrativo. Confira a mídia e os links no seu cliente.');
}
