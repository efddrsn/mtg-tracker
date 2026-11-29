# Conversa temporária do agente de compras

A prévia do navegador chama o mesmo agente, as mesmas ferramentas e o mesmo otimizador usados pelos adaptadores de canal. A conversa inclui lista por sessão, envio de TXT, escolha de lojas, cobertura da compra e cartões agrupados por loja.

## Abrir a prévia

Requer Node 22.19 ou superior. No repositório, instale as dependências e inicie o processo separado do MTG Tracker.

```sh
npm ci
npm run shopping:preview
```

Abra `http://127.0.0.1:3847` na máquina que executa o processo. Para uma prévia autenticada do Codex Cloud, use o portão HTTP configurado no ambiente e inicie o processo com `PORT=3000 SHOPPING_PREVIEW_HOST=0.0.0.0 SHOPPING_PREVIEW_PORTAL=1`. O modo de portão pressupõe HTTPS e autenticação na camada de acesso do ambiente. Para outro proxy HTTPS, use `SHOPPING_PREVIEW_ORIGIN` com a origem exata. Quando houver modelo configurado e o processo escutar fora da máquina, configure também `SHOPPING_PREVIEW_KEY`. A autenticação HTTP usa o usuário `preview` e a chave configurada.

O modo inicial usa lojas demonstrativas, imagens Scryfall e links de exemplo. Clique em **Carregar exemplo** e **Buscar ofertas** para ver a alocação em duas lojas. Para testar sua lista, cole uma decklist ou anexe um TXT UTF-8 de até 64 KB. A quantidade pode ser alterada na lateral. O botão **Reiniciar lista** começa uma sessão nova.

Para usar o catálogo SQLite da operação, execute `SHOPPING_PREVIEW_MODE=catalog npm run shopping:preview` com o mesmo `SHOPPING_DATA_DIR` da CLI de catálogo. Lojas sem ofertas verificadas podem devolver um plano com unidades faltantes. As sessões da prévia de demonstração e de catálogo são gravadas em bases separadas. A expiração por inatividade é de 24 horas por padrão.

### Texto livre e ferramentas

Com `SHOPPING_MODEL` e `SHOPPING_MODEL_API_KEY` configurados, mensagens em texto livre passam ao modelo, que escolhe as ferramentas e recebe seus resultados. `SHOPPING_MODEL_ENDPOINT` pode apontar para outro endpoint compatível com Chat Completions, inclusive um servidor local. Os atalhos explícitos continuam executando as mesmas ferramentas de forma determinística.

Sem credenciais, o modo de comandos permite testar o fluxo completo de lista e ofertas. Exemplos de comandos são `/lista`, `/adicionar 2 Sol Ring`, `/buscar Sol Ring`, `/comprar` e `/lojas todas`. O estado no topo da tela mostra qual modo está em uso.

## Adaptar um canal

Em `server/shopping/channels.mjs`, inicialize `createShoppingChannels({ catalog, sessions, model })` uma vez e registre o adaptador com `register({ id, transport })`. A interface tem três pontos de integração.

- **Entrada.** Valide a origem no adaptador e chame `receive({ account, recipient, messageId, text, attachment })` com identificadores estáveis. `account` é opcional. Um anexo TXT usa `{ name, mimeType: 'text/plain', bytes }`, com bytes UTF-8 em um `Uint8Array`. O agente guarda o andamento do evento pelo ID de origem.
- **Saída.** Implemente `transport.send(message)`. A mensagem estruturada contém `type`, `route` com canal, conta e destinatário, `messageId` de entrada e `idempotencyKey`. Os tipos são texto, imagem e carrossel. Retorne um recibo coerente com a capacidade do canal. O adaptador pode informar `minCards`, `maxCards`, `maxCardBodyLength` e `maxTextLength` em `transport.capabilities`.
- **Leitura.** Use `getList({ account, recipient })` para exibir a sessão quando o canal oferecer uma superfície além da conversa. Sessões ficam isoladas por canal, conta e destinatário. As revisões da lista e as regras de negócio são aplicadas pelo agente.

A prévia do navegador é o exemplo de referência. Webhooks, autenticação, endereço de destino e formato de entrega pertencem ao adaptador. A conexão ao WhatsApp entra depois dessa validação.

## Usar exportações autorizadas de estoque

O operador pode importar um arquivo do lojista cadastrado e rodar a prévia com o catálogo. A importação valida o arquivo, preserva as observações anteriores quando uma oferta está ausente do arquivo e recusa conflito de observações na mesma data. A CLI aceita CSV ou TSV em UTF-8.

```sh
node server/shopping/catalog-cli.mjs import-export LOJA ofertas.csv --dry-run
node server/shopping/catalog-cli.mjs import-export LOJA ofertas.csv
SHOPPING_PREVIEW_MODE=catalog npm run shopping:preview
```

Cabeçalho de CSV, na ordem ilustrada.

```text
sku,nome,edicao,numero,idioma,condicao,acabamento,preco_brl,quantidade,url,verificado_em
```

Use o identificador estável da variante, preço de venda decimal em BRL, quantidade explícita, URL HTTPS no domínio cadastrado e horário ISO 8601 com fuso. Identificadores de variantes precisam pertencer à mesma fonte em cada execução. Uma varredura HTTP completa que passe pela validação assume a fonte de estoque para aquela loja.

## Evidência

O fluxo de navegador foi validado com ofertas demonstrativas. A importação de estoque foi validada com arquivos sintéticos. As quatro vitrines tentadas anteriormente devolveram HTTP 403 e a base validada da Scryfall segue com 543.024 impressões físicas. Ofertas reais e atualização recorrente dependem de uma fonte autorizada com estoque e preços verificáveis.

## Prévia operacional isolada

Use `node server/shopping/live-preview.mjs` (ou `Dockerfile.shopping`) com `SHOPPING_DATA_DIR` persistente, `SHOPPING_PREVIEW_KEY` e origem HTTPS exata. O modo catálogo é obrigatório, sem fallback de fixtures. A opção `SHOPPING_LIVE_REFRESH=1` habilita a consulta seletiva antes da busca/otimização. Sem credencial de modelo a interface usa comandos e as mesmas tools determinísticas. Para iniciar a varredura recorrente, defina `SHOPPING_SYNC_ENABLED=1` e, opcionalmente, `SHOPPING_SYNC_START_DELAY_MS` (padrão zero). A coleta integral só começa após uma amostra válida e respeita o orçamento do catálogo. Não confundir uma prévia operacional com cobertura integral das lojas LigaMagic.
