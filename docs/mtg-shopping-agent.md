# Agente de compras de Magic

O código acrescenta um serviço de compras ao MTG Tracker a partir de `0528251`. A implementação usa o backend Node e reaproveita o cadastro de lojas do protótipo. A consulta ao marketplace e as estratégias de fallback do aplicativo existente ficam fora deste caminho de coleta. O [ambiente temporário no navegador](shopping-preview.md) usa o mesmo núcleo agêntico e o contrato de canais. A integração com o WhatsApp ficou para a etapa final.

## Componentes

- Uma base SQLite de catálogos armazena lojas, execuções, staging, ofertas e histórico de preço/estoque. O agente pesquisa essa base local. A base de sessão é outro arquivo SQLite.
- O conector de vitrine LigaMagic usa HTTP direto. O parser segue a paginação publicada, conserva os valores originais e usa a URL de oferta observada no HTML. O catálogo só publica após a validação da execução. Quantidade, preço ou variante sem evidência ficam explícitos e não entram como estoque conhecido no solver.
- O catálogo Scryfall usa bulk data. A resolução distingue identidade da carta de impressão. Quando a impressão fica ambígua, o agente não escolhe uma imagem específica. A busca também retorna ofertas com correspondência textual.
- As tools editam a lista com revisão esperada, resolvem cartas, restringem lojas, consultam ofertas e geram um plano por loja. O solver maximiza cobertura primeiro. No modo equilibrado, o custo interno é de R$ 25 por loja adicional. Cinco lojas é preferência; um máximo explícito é restrição. O plano informa o preço das cartas, sem frete, e se o melhor plano foi comprovado.
- A apresentação fornece mídia estruturada por loja, com preços, quantidades, atributos, última verificação e links. O transporte simulado registra a mensagem e retorna `simulated`.

## Operação local

Requer Node 22.19 ou superior. Use Node 24 para reproduzir o ambiente do Dockerfile.

```sh
npm ci
npm run build
npm test

export SHOPPING_DATA_DIR=.shopping-data
node server/shopping/catalog-cli.mjs seed
node server/shopping/catalog-cli.mjs stores
node server/shopping/catalog-cli.mjs runs
```

O catálogo de cartas pode ser importado com `node server/shopping/catalog-cli.mjs scryfall`. A fonte `all_cards` anunciava aproximadamente 408 MB comprimidos na consulta de 28/11/2026. Reserve espaço local também para dados extraídos, staging e índices.

A coleta começa com `sample <id>`. A execução reduzida registra paginação e qualidade de campos antes de liberar uma coleta completa. `full <id> --dry-run` valida sem publicar. Depois de uma amostra válida, `full <id>` coleta e valida para publicação. `resume <id>` libera uma nova amostra depois de o operador verificar o acesso. A coleta reinicia em uma geração nova para manter consistência. `schedule --watch` opera o agendamento por loja. `SHOPPING_DAILY_REQUESTS` controla o orçamento agregado. `stores` e `runs [id]` mostram o estado, métricas e diagnóstico. Uma loja bloqueada requer revisão da política de acesso pelo operador antes de reiniciar a coleta. Atualização seletiva depende de uma rota autorizada cuja qualidade possa ser comprovada.

```sh
# Configure SHOPPING_MODEL_API_KEY no ambiente protegido do processo.
# O endpoint padrão usa Chat Completions. A integração aceita URL compatível.
export SHOPPING_MODEL=nome-do-modelo
node server/shopping/simulate.mjs
```

No simulador, digite uma mensagem ou `/txt /caminho/decklist.txt`. O provedor do modelo pode cobrar pelas chamadas conforme o contrato da chave configurada. A saída do WhatsApp é simulada. Sem ofertas publicadas, a otimização informa itens faltantes. Os testes do agente usam respostas roteirizadas e ofertas fictícias para reproduzir o fluxo completo sem chamada ao modelo.

`SHOPPING_CONVERSATION` identifica a conversa no simulador; o transporte real deverá derivá-la do evento autenticado. A sessão expira por inatividade, por padrão em 24 h (`SHOPPING_SESSION_HOURS`). Registros expirados são removidos na próxima mensagem processada. Um pedido de nova sessão zera a lista e o histórico, com recibos mínimos para rejeitar repetição de mensagens. A versão atual roda o agente em processo único por base de sessão. O armazenamento persiste em disco, mas requer volume persistente para sobreviver à substituição do processo em um ambiente hospedado. As chaves ficam no ambiente e as bases locais ficam fora do Git.

## Validação e pontos abertos

- A importação live do bulk Scryfall de 28/11/2026 concluiu com 543.024 impressões físicas no SQLite. Uma segunda execução reconheceu a mesma versão e evitou baixar o arquivo novamente. Anel Solar e Sol Ring resolveram para o mesmo Oracle ID na base local.

- Testes de parser, catálogo, otimização e conversa usam fixtures ou serviços simulados. Cobrem cenários de texto/TXT, formato de 1/2/10/11 ofertas, revisão, deduplicação, seleção de lojas, seis lojas para maximizar cobertura e links diretos.
- Requisições diretas de amostra deste ambiente para Bazar de Bagdá, CardTutor, Mox Vault e Epic One retornaram HTTP 403. A coleta parou na primeira página. A amostra histórica confirma estruturas de HTML e paginação. A qualidade de variantes, preços e quantidades nas vitrines atuais continua sem validação.
- A importação suporta decklists UTF-8 com quantidade e impressão em `2 Nome (SET) 123`. Um TXT público do MTGDC500, exportado no formato compatível com LigaMagic, carregou 68 linhas e 100 unidades sem erros de linha. A exportação oficial da LigaMagic permanece por validar. [Exemplo público](https://mtgdc500.com.br/export_deck_liga_txt.php?deck_id=9614)
- O transporte da Meta passou por integração local com Graph simulada. A entrega e a renderização em clientes reais seguem pendentes para o próximo transporte. O modelo real e a implantação também precisam de validação em ambiente operacional.
