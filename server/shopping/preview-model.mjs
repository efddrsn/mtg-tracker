const importMarker = /(?:^|\n)O usuário enviou um documento TXT nesta mensagem\.[^\n]*$/u;
const fixtureExample = ['Sol Ring', 'Lightning Bolt', 'Plains', 'Ponder'].map((name) => `1 ${name}`).join('\n');
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const commands = /^(lista|importar|quantidade|adicionar|remover|lojas|buscar|comprar|limpar)(?:\s+([\s\S]+))?$/iu;
const deckRow = /^\s*(?:sb:\s*)?\d+\s*x?\s+\S/imu;
const withQuantity = /^(\d+)\s*x?\s+(.+)$/iu;

function key(value) {
  return value.trim().normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ');
}

function actionFor(content, fixture) {
  if (importMarker.test(content)) return { action: 'attachment' };
  const value = content.trim();
  const alias = key(value);
  if (fixture && ['carregar exemplo', '/exemplo'].includes(alias)) return { action: 'importar', value: fixtureExample, replace: true };
  if (['ver lista', 'mostrar lista'].includes(alias)) return { action: 'lista' };
  if (['ver lojas', 'listar lojas'].includes(alias)) return { action: 'lojas' };
  if (['limpar lista', 'nova lista'].includes(alias)) return { action: 'limpar' };
  const command = commands.exec(value.replace(/^\//u, ''));
  if (command) return { action: command[1].toLowerCase(), value: command[2]?.trim() ?? '' };
  if (!value.startsWith('/') && deckRow.test(value)) return { action: 'importar', value };
  return { action: 'help' };
}

function toolResults(messages) {
  const calls = new Map(messages.flatMap(({ tool_calls }) => (tool_calls ?? []).map((call) => [call.id, call.function])));
  return messages.filter(({ role }) => role === 'tool').map(({ tool_call_id, content }) => {
    const { name, arguments: args } = calls.get(tool_call_id);
    return { name, args: JSON.parse(args), result: JSON.parse(content) };
  });
}

function listLine({ name, quantity, filters, resolution }, index) {
  const details = Object.values(filters ?? {}).join(' · ');
  const issue = resolution === 'ambiguous' ? ' · identificação ambígua'
    : resolution === 'unmatched' ? ' · sem correspondência no catálogo' : '';
  return `#${index + 1} ${quantity} × ${name}${details ? ` (${details})` : ''}${issue}`;
}

function scopeText(preferences) {
  return preferences.storeIds ? `Lojas selecionadas: ${preferences.storeIds.join(', ')}.` : 'Busca em todas as lojas habilitadas.';
}

function resolveItem(items, value) {
  const number = /^#(\d+)$/u.exec(value)?.[1];
  if (number !== undefined) return { item: items[Number(number) - 1] };
  const matches = items.filter(({ name }) => key(name) === key(value));
  return { item: matches[0], ambiguous: matches.length > 1 };
}

function searchText({ offers, total, coverage }) {
  const incomplete=coverage?.some(s=>s.coverage==='not_full');
  const note=incomplete?' Cobertura parcial: ausência de oferta não significa estoque esgotado.':'';
  if (!total) return 'Nenhuma oferta encontrada na base para esta busca e seleção de lojas.'+note;
  const available = (offer) => offer.freshness === 'fresh' && offer.availability === 'in_stock';
  const visible = [...offers].sort((first, second) => Number(available(second)) - Number(available(first))
    || (first.priceCents ?? Infinity) - (second.priceCents ?? Infinity)).slice(0, 6);
  const values = visible.map((offer) => {
    const price = Number.isInteger(offer.priceCents) ? money.format(offer.priceCents / 100) : 'preço desconhecido';
    const stock = offer.availability === 'out_of_stock' ? 'sem estoque'
      : offer.availability === 'in_stock' && Number.isInteger(offer.quantity) ? `${offer.quantity} em estoque` : 'quantidade desconhecida';
    const freshness = {
      stale: 'desatualizada', suspect_missing: 'precisa de verificação',
      verification_failed: 'preço e estoque sem confirmação atual',
    }[offer.freshness];
    const date = offer.lastVerifiedAt ? `verificado em ${offer.lastVerifiedAt.slice(0, 10)}` : 'data de verificação desconhecida';
    return [`${offer.rawName} · ${offer.storeName} · ${price} · ${stock}`, [date, freshness].filter(Boolean).join(' · '), offer.sourceUrl]
      .filter(Boolean).join('\n');
  });
  return [`Ofertas na base (${visible.length} de ${total})${note}`, ...values].join('\n\n');
}

export function createPreviewModel({ mode = 'fixture' } = {}) {
  const fixture = mode === 'fixture';
  const answer = (content) => ({ role: 'assistant', content: fixture ? `[FIXTURE] ${content}` : content });
  const help = [
    'Envie uma decklist com quantidade e nome por linha, ou anexe um TXT em UTF-8.',
    '/lista · /importar 2 Sol Ring · /adicionar 1 Sol Ring',
    '/quantidade 4 Sol Ring · /remover Sol Ring · /limpar',
    '/lojas · /lojas id-a, id-b · /lojas todas',
    '/buscar Sol Ring · /buscar · /comprar',
    fixture ? 'Digite carregar exemplo para usar preços, estoque e links demonstrativos.' : null,
  ].filter(Boolean).join('\n');

  return ({ messages }) => {
    const index = messages.findLastIndex(({ role }) => role === 'user');
    const { action, value = '', replace } = actionFor(messages[index].content, fixture);
    const results = toolResults(messages.slice(index + 1));
    const result = (name) => results.find((step) => step.name === name)?.result;
    const calls = (requests) => ({
      role: 'assistant',
      content: null,
      tool_calls: requests.map(([name, args = {}], position) => ({
        id: `preview_${messages.length}_${position}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })),
    });
    const call = (name, args) => calls([[name, args]]);
    const failure = results.find(({ name, result }) => result?.error && name !== 'send_carousel');
    if (failure) return answer(failure.result.error);
    if (action === 'help') return answer(help);
    if (action === 'limpar') {
      if (value) return answer('Use /limpar para começar uma nova lista.');
      return result('start_session') ? answer('Comecei uma nova lista.') : call('start_session');
    }
    if (action === 'buscar') {
      const found = result('search_offers');
      return found ? answer(searchText(found)) : call('search_offers', value ? { items: [{ name: value }] } : {});
    }
    if (action === 'importar' && !value) return answer('Use /importar e inclua a decklist em texto, ou anexe um TXT em UTF-8.');
    if (action === 'adicionar' && !value) return answer('Use /adicionar 2 Sol Ring.');
    if (action === 'remover' && !value) return answer('Use /remover Sol Ring ou /remover #1.');
    const amount = withQuantity.exec(value ?? '');
    if (action === 'quantidade' && !amount) return answer('Use /quantidade 4 Sol Ring ou /quantidade 4 #1.');
    const list = result('get_list');
    if (!list) return call('get_list');
    const { items, preferences, listId, revision } = list;
    const expected = { expected_revision: revision };
    switch (action) {
      case 'lista':
        return answer([items.length ? items.map(listLine).join('\n') : 'Lista vazia.', scopeText(preferences)].join('\n\n'));
      case 'attachment':
      case 'importar': {
        const tool = action === 'attachment' ? 'import_attachment' : 'import_list';
        const imported = result(tool);
        if (!imported) return call(tool, { ...expected, mode: replace ? 'replace' : 'merge', ...(value ? { text: value } : {}) });
        const invalid = imported.invalidLines?.map(({ line }) => line).join(', ');
        const uncertain = imported.items.some(({ resolution }) => ['ambiguous', 'unmatched'].includes(resolution));
        return answer([
          imported.imported
            ? `Linhas importadas: ${imported.imported}. Lista com ${imported.items.reduce((sum, item) => sum + item.quantity, 0)} un.`
            : 'Nenhuma carta importada.',
          invalid ? `Linhas inválidas: ${invalid}.` : null,
          uncertain ? 'Confira identificações pendentes em /lista.' : null,
        ].filter(Boolean).join(' '));
      }
      case 'adicionar':
      case 'remover':
      case 'quantidade': {
        const edited = result('edit_list');
        const name = amount?.[2] ?? value;
        if (edited) {
          const confirmation = action === 'adicionar' ? 'Adição registrada.'
            : action === 'remover' ? 'Carta removida da lista.' : 'Quantidade atualizada.';
          return answer(`${confirmation} Consulte /lista.`);
        }
        const quantity = amount ? Number(amount[1]) : 1;
        let operation = { type: 'add', name, quantity };
        if (action !== 'adicionar') {
          const match = resolveItem(items, action === 'quantidade' ? name : value);
          if (match.ambiguous) return answer('Há mais de uma entrada com esse nome. Use o número mostrado em /lista, como #2.');
          if (!match.item) return answer('Carta ausente da lista. Consulte /lista.');
          operation = action === 'remover' ? { type: 'remove', item_id: match.item.id }
            : { type: 'update', item_id: match.item.id, quantity };
        }
        return call('edit_list', { ...expected, operations: [operation] });
      }
      case 'lojas': {
        const selected = result('set_preferences');
        if (selected) return answer(scopeText(selected.preferences));
        if (['todas', 'todos', 'global'].includes(key(value))) return call('set_preferences', { ...expected, patch: { storeIds: null } });
        const stores = result('list_stores');
        if (!stores) return call('list_stores');
        if (!value) return answer([
          scopeText(preferences),
          stores.map(({ id, name, enabled, accessStatus }) => `${id} · ${name}${enabled === false ? ' · desabilitada' : accessStatus ? ` · ${accessStatus}` : ''}`).join('\n') || 'Nenhuma loja cadastrada.',
        ].join('\n\n'));
        const selectedIds = value.split(',').map((id) => id.trim().toLowerCase()).filter(Boolean);
        if (!selectedIds.length || selectedIds.some((id) => !stores.some((store) => store.enabled !== false && store.id === id)))
          return answer('Use os IDs de lojas habilitadas que aparecem em /lojas, separados por vírgula.');
        return call('set_preferences', { ...expected, patch: { storeIds: selectedIds } });
      }
      case 'comprar': {
        const plan = result('optimize_purchase');
        if (!plan) return items.length ? call('optimize_purchase', { list_id: listId, revision })
          : answer('A lista está vazia. Envie uma decklist ou use /adicionar.');
        const summary = result('send_plan_summary');
        if (!summary) return call('send_plan_summary', { plan_id: plan.planId });
        if (summary.error) return answer(summary.error);
        const media = results.filter(({ name }) => name === 'send_carousel');
        const statuses = [summary, ...media.map(({ result }) => result)].flatMap(({ receipts }) => receipts ?? []);
        if (statuses.some(({ reason }) => reason === 'window_closed')) return answer('A janela de atendimento fechou. Envie /comprar novamente.');
        const pending = plan.groups.filter(({ storeId }) => !media.some(({ args }) => args.store_id === storeId));
        if (pending.length) return calls(pending.slice(0, 12)
          .map(({ storeId }) => ['send_carousel', { plan_id: plan.planId, store_id: storeId }]));
        if (media.some(({ result }) => result.error) || statuses.some(({ status }) => ['failed', 'unknown'].includes(status)))
          return answer('Pelo menos um envio falhou ou ficou sem confirmação.');
        if (!plan.groups.length) return answer('Nenhuma oferta utilizável para esta lista e seleção de lojas.');
        const count = `${plan.groups.length} loja${plan.groups.length === 1 ? '' : 's'}`;
        return answer(statuses.every(({ status }) => status === 'simulated') ? `Prévia gerada para ${count}.` : `Resultados preparados para ${count}.`);
      }
      default:
        return answer(help);
    }
  };
}
