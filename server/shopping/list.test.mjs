import { describe, expect, it } from 'vitest';
import { importList } from './list.mjs';

function importText(text) {
  const state = { items: [], revision: 0, preferences: {} };
  const catalog = { resolveCards: () => ({ status: 'unresolved', candidates: [] }) };
  return importList(state, catalog, { text, mode: 'replace', expected_revision: 0 }, () => 0);
}

describe('decklist TXT import', () => {
  it('reads the public LigaMagic-compatible export with its commander and explicit basic-land quantities', () => {
    // Public format sample: https://mtgdc500.com.br/export_deck_liga_txt.php?deck_id=9614
    const result = importText('1 Cloud, Midgar Mercenary\n6 Plains\n28 Snow-Covered Plains');
    expect(result.invalidLines).toEqual([]);
    expect(result.items.map(({ name, quantity }) => ({ name, quantity }))).toEqual([
      { name: 'Cloud, Midgar Mercenary', quantity: 1 },
      { name: 'Plains', quantity: 6 },
      { name: 'Snow-Covered Plains', quantity: 28 },
    ]);
  });

  it('preserves printings and quantities with documented legacy prefixes and category headings', () => {
    // Public importer grammar: https://www.mtgdc500.com.br/js/deck_import_parser.js?v=1794093046
    const deck = [
      'Comandantes (2):', 'C 1x Gilanra, Caller of Wirewood [CMR]', 'C Brinelin, the Moon Kraken',
      'Deck principal (3)', 'Mágicas (2):',
      '2 Lightning Bolt [M11] 149 *F*', '1 Lightning Bolt [M11] 149 *F*',
      '1 Opt (XLN) 65', 'Sideboard (1)', 'SB: 1 Negate [M20] 69a',
    ].join('\r\n');
    const { items, invalidLines } = importText('\uFEFF' + deck);
    expect(invalidLines).toEqual([]);
    expect(items.map(({ name, quantity, filters }) => ({ name, quantity, filters }))).toEqual([
      { name: 'Gilanra, Caller of Wirewood', quantity: 1, filters: { setCode: 'cmr' } },
      { name: 'Brinelin, the Moon Kraken', quantity: 1, filters: {} },
      { name: 'Lightning Bolt', quantity: 3, filters: { setCode: 'm11', collectorNumber: '149', finish: 'foil' } },
      { name: 'Opt', quantity: 1, filters: { setCode: 'xln', collectorNumber: '65' } },
      { name: 'Negate', quantity: 1, filters: { setCode: 'm20', collectorNumber: '69a' } },
    ]);
  });

  it('preserves file line numbers and reports invalid quantities without creating entries', () => {
    const { items, invalidLines } = importText('\r\n  \r\n# Minha lista\r\n0 Opt [XLN]\r\nIsland');
    expect(items).toMatchObject([{ name: 'Island', quantity: 1 }]);
    expect(invalidLines).toMatchObject([{ line: 4, text: '0 Opt [XLN]', reason: 'Use quantidades de 1 a 999.' }]);
  });
});
