import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import stores from '../../shared/stores.json' with { type: 'json' };
import { openCatalog } from './catalog.mjs';
import { LigaStorefrontConnector } from './liga-storefront.mjs';
import { MoxlandConnector } from './moxland.mjs';
import { runCatalogCrawl, runDueCatalogCrawls } from './catalog-crawl.mjs';
import { importScryfallCatalog } from './catalog-scryfall.mjs';
import { importMerchantOffers, maxOfferExportBytes } from './catalog-export.mjs';
import { importLigaCapture, maxCaptureBytes } from './liga-capture.mjs';

const [command, ...args] = process.argv.slice(2);
const usage = `node server/shopping/catalog-cli.mjs <comando>
  seed                                 Cadastra as vitrines do protótipo, Bazar de Bagdá e MoxLand
  stores [nome]                         Mostra lojas e atualidade
  register <id> <nome> <origem> [json]  Cadastra loja e política opcional
  import-export <id> <arquivo.csv|tsv> [--dry-run]
                                       Valida ou publica ofertas de exportação autorizada
  import-liga-html <id> <arquivo.html> <url> <nome> <data-ISO> [--dry-run]
                                       Importa captura local explícita, sem acesso remoto
  sample <id>                          Testa até três páginas sem publicar
  full <id> [--dry-run]                 Coleta após amostra validada
  refresh-product <id> <handle>        Atualiza oferta de produto público conhecido (MoxLand)
  resume <id>                          Libera nova amostra após verificação manual de acesso
  runs [id]                            Mostra histórico, bloqueios e métricas
  schedule [--watch]                   Executa trabalhos vencidos, opcionalmente a cada 60 s
  scryfall                             Importa os cards físicos do bulk data Scryfall`;

if (!command || ['-h', '--help', 'help'].includes(command)) {
  console.log(usage);
} else {
  const catalog = openCatalog(join(process.env.SHOPPING_DATA_DIR ?? '.shopping-data', 'catalog.sqlite'));
  const connector = new LigaStorefrontConnector();
  const moxland = new MoxlandConnector();
  const connectors = new Map([[connector.platform, connector], [moxland.platform, moxland]]);
  const logger = (event) => console.log(JSON.stringify(event));
  const crawlOptions = { logger, aggregateDailyLimit: Number(process.env.SHOPPING_DAILY_REQUESTS ?? 1000) };
  try {
    if (command === 'seed') {
      for (const store of [...stores, { id: 'bazar-bagda', name: 'Bazar de Bagdá', origin: 'https://www.bazardebagda.com.br/' }, {id:'bolsa-infinito',name:'Bolsa do Infinito',origin:'https://loja.bolsadoinfinito.com.br/'}]) {
        // Existing access, policy, and validated origins come from the operator's registry.
        const baseUrl = store.id === 'epicone' ? 'https://www.epicone.com.br/' : store.origin;
        if (!catalog.getStore(store.id)) catalog.upsertStore({ id: store.id, name: store.name, baseUrl });
      }
      if (!catalog.getStore('moxland')) catalog.upsertStore({ id: 'moxland', name: 'MoxLand', baseUrl: 'https://mox.land/', platform: moxland.platform,
        crawlPolicy: { pageSize: 10, maxRequests: 800, minUsableRatio: 0.25, selectiveVerified: true, selectiveBootstrap: true } });
      logger(catalog.listStores());
    } else if (command === 'stores') {
      logger(catalog.listStores(args[0]));
    } else if (command === 'register') {
      const [id, name, baseUrl, policy] = args;
      logger(catalog.upsertStore({ id, name, baseUrl, crawlPolicy: policy ? JSON.parse(policy) : {} }));
    } else if (command === 'import-export') {
      const [id, path, flag] = args;
      if (!id || !path || (flag && flag !== '--dry-run') || args.length > 3) throw new Error(usage);
      const file = await stat(path);
      if (!file.isFile() || file.size > maxOfferExportBytes) throw new Error('Envie um arquivo CSV/TSV de até 32 MiB.');
      logger(importMerchantOffers(catalog, id, await readFile(path), { dryRun: flag === '--dry-run' }));
    } else if (command === 'import-liga-html') {
      const [id,path,url,name,observedAt,flag]=args;
      if(!id||!path||!url||!name||!observedAt||(flag&&flag!=='--dry-run')||args.length>6) throw new Error(usage);
      const file=await stat(path);
      if(!file.isFile()||file.size>maxCaptureBytes)throw new Error('HTML de até 8 MiB.');
      logger(importLigaCapture(catalog,id,await readFile(path),{url,name,observedAt,dryRun:flag==='--dry-run'}));
    } else if (command === 'sample' || command === 'full') {
      const selected = connectors.get(catalog.getStore(args[0])?.platform);
      if (!selected) throw new Error('Loja ou conector não cadastrado.');
      const result = await runCatalogCrawl(catalog, selected, args[0], { ...crawlOptions,
        type: command === 'sample' ? 'probe' : 'full', dryRun: command === 'sample' || args.includes('--dry-run') });
      if (result.status !== 'complete') process.exitCode = 2;
    } else if (command === 'refresh-product') {
      const [id, handle] = args;
      const selected = connectors.get(catalog.getStore(id)?.platform);
      if (!selected?.fetchSelectivePage || !handle || args.length !== 2) throw new Error(usage);
      const result = await runCatalogCrawl(catalog, selected, id, { ...crawlOptions, type: 'selective', query: handle, dryRun: false });
      if (result.status !== 'complete') process.exitCode = 2;
    } else if (command === 'resume') {
      logger(catalog.resumeStore(args[0]));
    } else if (command === 'runs') {
      logger(catalog.runHistory(args[0]));
    } else if (command === 'schedule') {
      await runDueCatalogCrawls(catalog, connectors, crawlOptions);
      while (args.includes('--watch')) {
        await delay(60_000);
        await runDueCatalogCrawls(catalog, connectors, crawlOptions);
      }
    } else if (command === 'scryfall') {
      logger(await importScryfallCatalog(catalog, { logger }));
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    catalog.close();
  }
}
