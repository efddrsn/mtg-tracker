import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';

const metadataUrl = 'https://api.scryfall.com/bulk-data/all-cards';
const userAgent = 'MTG-Tracker/0.1 (https://github.com/efddrsn/mtg-tracker)';

export async function importScryfallCatalog(catalog, {
  fetcher = fetch, minimumCards = 50_000, logger = () => {},
} = {}) {
  const metadata = await fetcher(metadataUrl, { redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'User-Agent': userAgent, Accept: 'application/json' } });
  if (!metadata.ok) throw new Error(`Metadados Scryfall responderam HTTP ${metadata.status}.`);
  const data = await metadata.json();
  const sourceUpdatedAt = new Date(data.updated_at).toISOString();
  const archive = new URL(data.jsonl_download_uri);
  if (data.type !== 'all_cards' || archive.origin !== 'https://data.scryfall.io' || !archive.pathname.endsWith('.jsonl.gz')) {
    throw new Error('Formato de catálogo Scryfall incompatível.');
  }
  const importId = catalog.beginCardImport(sourceUpdatedAt);
  if (!importId) return { status: 'unchanged', sourceUpdatedAt };

  try {
    const download = await fetcher(archive, { redirect: 'error', signal: AbortSignal.timeout(60 * 60_000),
      headers: { 'User-Agent': userAgent, Accept: 'application/gzip' } });
    if (!download.ok || !download.body) throw new Error(`Arquivo de catálogo Scryfall respondeu HTTP ${download.status}.`);
    let count = 0;
    await pipeline(Readable.fromWeb(download.body), createGunzip(), async (source) => {
      let batch = [];
      let buffer = '';
      const decoder = new StringDecoder('utf8');
      const consume = (line) => {
        if (!line.trim()) return;
        const card = JSON.parse(line);
        if (card.object !== 'card') throw new Error('O arquivo Scryfall contém um registro inválido.');
        if (!card.games?.includes('paper')) return;
        batch.push(card);
        count += 1;
        if (batch.length === 1000) {
          catalog.stageCards(importId, batch);
          batch = [];
          if (count % 50_000 === 0) logger({ event: 'scryfall_import_progress', count });
        }
      };
      for await (const chunk of source) {
        const lines = (buffer + decoder.write(chunk)).split('\n');
        buffer = lines.pop();
        for (const line of lines) consume(line);
        if (buffer.length > 1_000_000) throw new Error('Linha excessivamente longa no arquivo Scryfall.');
      }
      consume(buffer + decoder.end());
      if (batch.length) catalog.stageCards(importId, batch);
    });
    return { status: 'complete', sourceUpdatedAt, count: catalog.finishCardImport(importId, sourceUpdatedAt, minimumCards) };
  } catch (error) {
    catalog.cancelCardImport(importId);
    throw error;
  }
}
