const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const brl = (cents) => money.format(cents / 100);

function https(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function storePresentation(plan, { store_id, offer_ids }, { maxCards = 10, minCards = 2 } = {}) {
  if (!Number.isInteger(minCards) || !Number.isInteger(maxCards) || minCards < 2 || maxCards < minCards)
    throw new Error('Limites de mídia inválidos.');
  const group = plan.groups.find(({ storeId }) => storeId === store_id);
  if (!group) throw new Error('Loja ausente deste plano.');
  const selected = new Map();
  for (const { offer, quantity } of group.allocations) {
    const original = selected.get(offer.id);
    selected.set(offer.id, { offer, quantity: (original?.quantity ?? 0) + quantity });
  }
  if (offer_ids !== undefined && (!Array.isArray(offer_ids) || !offer_ids.length || offer_ids.some((id) => !selected.has(id))))
    throw new Error('Selecione ofertas desta loja neste plano.');
  const slides = [...selected.values()].filter(({ offer }) => !offer_ids || offer_ids.includes(offer.id)).map(({ offer, quantity }) => {
    const edition = [offer.rawSet || offer.setCode, offer.collectorNumber].filter(Boolean).join(' ');
    const description = [
      offer.rawName,
      `${edition || 'Edição desconhecida'} · ${offer.condition || 'Condição desconhecida'} · ${offer.language || 'Idioma desconhecido'} · ${offer.finish || 'Acabamento desconhecido'}`,
      `${quantity} × ${brl(offer.priceCents)} · Verificado ${offer.lastVerifiedAt || 'em horário desconhecido'}`,
    ].join('\n');
    return { offerId: offer.id, name: offer.rawName, imageUrl: https(offer.imageUrl),
      url: https(offer.sourceUrl), description, quantity, subtotalCents: quantity * offer.priceCents };
  });
  const units = slides.reduce((total, slide) => total + slide.quantity, 0);
  const subtotal = slides.reduce((total, slide) => total + slide.subtotalCents, 0);
  const header = `${group.storeName} · ${units} un. · ${brl(subtotal)} sem frete`;
  const result = [];
  const media = slides.filter(({ imageUrl, url }) => imageUrl && url);
  const fallback = slides.filter(({ imageUrl, url }) => !imageUrl || !url);
  while (media.length >= minCards) {
    let count = Math.min(media.length, maxCards);
    if (media.length > count && media.length - count < minCards && media.length - minCards >= minCards)
      count = media.length - minCards;
    result.push({ type: 'carousel', storeId: group.storeId, header, cards: media.splice(0, count) });
  }
  for (const slide of [...media, ...fallback]) {
    const caption = [header, slide.description, slide.imageUrl ? null : 'Imagem indisponível.', slide.url].filter(Boolean).join('\n');
    result.push({ type: slide.imageUrl ? 'image' : 'text', storeId: group.storeId,
      offerId: slide.offerId, ...(slide.imageUrl ? { imageUrl: slide.imageUrl, caption } : { text: caption }) });
  }
  return result;
}

export function planSummary(plan) {
  const missing = plan.missing.map(({ name, quantity }) => `${quantity} × ${name}`).join(', ');
  return [
    `${plan.fulfilledUnits} de ${plan.requestedUnits} unidades · ${brl(plan.totalCents)} sem frete.`,
    missing ? `Faltantes: ${missing}.` : null,
    plan.optimal ? null : 'O cálculo encontrou este plano dentro do limite de execução, sem comprovar o ótimo.',
    'Preço e estoque finais são os do lojista.',
  ].filter(Boolean).join('\n');
}
