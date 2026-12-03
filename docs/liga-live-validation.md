# Validação de estoque real — vitrines LigaMagic

Não considerar uma loja integrada até obter preço e quantidade por variante em uma resposta pública atual, comparar com a página e verificar que o catálogo/otimizador usam a oferta. O agregado da grade não é oferta comprável.

## Evidências disponíveis
- Coleta direta original: 403 em CardTutor, Mox Vault, Epic One e Bazar de Bagdá. Bolsa do Infinito também retornou bot_blocked no teste de leitura. Ainda não há prova de estoque real no catálogo dessas lojas.
- Projeto histórico: https://github.com/kammradt/ligamagic-scrapper. O código histórico não garante compatibilidade atual.
- Cloudflare: https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/ (cf-mitigated: challenge). Um 403 sem esse cabeçalho não prova que foi o Cloudflare.
- Alternativa complementar, não Liga: MoxLand (Shopify) expõe /collections/singles-magic-the-gathering/products.json e /products/{handle}.js. Amostra do endpoint individual confirmou preço em centavos, inventory_quantity e variante, consistente com a página pública. O conector complementar agora está ligado ao CLI e ao agendamento existentes; a sincronização completa ainda precisa rodar no ambiente operacional.

## Amostra reproduzível

    npm ci
    node server/shopping/liga-diagnostic.mjs

O comando faz uma única amostra pequena por loja, segue apenas links do próprio lojista, espera entre requisições, para em desafio/bloqueio e registra os cabeçalhos de diagnóstico quando presentes. Não publica dados. Para uma loja, passe seu ID. A saída de sucesso exige uma variante com preço e quantidade explícitos; não significa validação de toda a loja.

O conector pode enriquecer listagens sem variantes abrindo as páginas individuais quando configurado com hydrateVariants: true (política da loja ou opção do construtor). O padrão continua conservador. Todos os pedidos são contabilizados pelo orçamento existente. Não habilitar em massa até validar acesso, precisão e custo; 35 mil produtos exigiriam aproximadamente 35 mil páginas de detalhe por varredura. Investigar catálogo com variantes, feed público ou atualização seletiva antes de escolher a frequência.

## Matriz a concluir
- HTTP direto: executar diagnóstico em ambiente operacional, registrar códigos e cf-ray/cf-mitigated; se bloqueado, parar.
- Browser convencional: validar uma amostra em sessão legítima, sem exportar cookies/credenciais, com autorização e respeito às restrições do lojista.
- Verificar diferenças de estrutura de produto, paginação, idioma, condição, edição e foil em pelo menos cinco lojas; conferir preço/quantidade no HTML e na interface.
- Se uma fonte direta não permitir a coleta, procurar exportação/feed documentado, ou acesso autorizado. Não usar preço agregado como preço de variante.
- Só depois executar sincronização e consultar uma lista no agente, com timestamp, URL e ofertas reais. As fixtures não são evidência de disponibilidade real.

## Fonte complementar: MoxLand

Catálogo JSON confirmou 536 produtos (página 536 de 1 item presente; 537 vazia; páginas 268 e 269 com limite 2 confirmaram o fim). Exemplos de detalhe e página pública conferidos nesta sessão; preço e quantidade variam. O endpoint de lista não informa quantidade exata; o conector consulta cada produto, preserva ID da variante, e só oferece estoque quantitativo explícito. Idioma/condição não informados não são inventados. Execute `seed`, `sample moxland`, depois `full moxland` com orçamento suficiente. A primeira etapa não publica; a coleta completa passa pela mesma validação atômica e fica disponível para `search_offers` e otimização. Não confundir com cobertura LigaMagic.

Outras vitrines verificadas por leitura de página: Magic Domain, UG CardShop e X1 Arena também retornaram bot_blocked. Neutral Ground e uma URL candidata de Mulligan não resolveram; não contam como bloqueadas. Oito lojas com bloqueio observado no total. Nenhuma delas foi descartada definitivamente.

## Execução em GitHub Actions

Run 46315179694 confirmou explicitamente `server: cloudflare` e `cf-mitigated: challenge` em cinco lojas (CardTutor, Mox Vault, Epic One, Bazar e Bolsa do Infinito), na primeira requisição. Na MoxLand, o coletor registrou 35 variantes com preço e quantidade conhecidos, 21 compráveis, em 20 produtos, antes de interromper por descrição com labels separados por BR em vez de LI. O parser foi atualizado e recebeu teste de regressão. A amostra não foi publicada.

A atualização de um produto MoxLand por handle público conhecido (`refresh-product moxland <handle>`) publica somente as variantes observadas, mesmo antes de uma varredura integral; não altera itens ausentes nem certifica cobertura total. Uma política explícita habilita o bootstrap seletivo. O smoke E2E usa essa rota com SQLite temporário e o otimizador real. Uma instalação existente deve preservar suas políticas e habilitar seletivamente o bootstrap se o operador assim decidir.

A prévia em modo catálogo pode habilitar `SHOPPING_LIVE_REFRESH=1` para consultar a MoxLand pelo nome exato antes de buscar/otimizar uma lista pequena, com cache de índice, limite de variantes e orçamento de requisições. Não ativa consultas às vitrines bloqueadas. Em interface exposta, exige a chave de prévia. Planos e buscas incluem cobertura por loja para não confundir base parcial com estoque esgotado.

## Resultado confirmado do smoke anterior

Run 46316139940: 3 de 3 unidades alocadas, total R$ 661,81, usando cinco variantes observadas em três produtos (duas esgotadas), no catálogo SQLite e otimizador reais. Amostra de três páginas: 30 produtos, 51 variantes, 100% com preço e quantidade conhecidos e 31 compráveis; 33 requisições; execução completa sem colisões. A etapa posterior inclui o fluxo de comandos do agente em cima dessas ofertas e uma varredura integral separada. Nenhum resultado representa estoque LigaMagic.

Pesquisa adicional: https://runebi.com/guias/dados-da-ligamagic documenta relatórios de estoque no painel do lojista; formato real precisa ser fornecido com autorização. https://reefapi.com/ligamagic-api depende do marketplace e não atende à restrição original. A navegação convencional no Bazar também encontrou desafio na home. Não há evidência de uma API pública independente comum às vitrines.

## Resultado integral (run 46316869450)

536 produtos, 992 variantes, 562 compráveis, 100% com preço e quantidade conhecidos, 590 requisições, 54 páginas, zero colisões, aproximadamente 29 min. O agente cumpriu 5/5 unidades por R$ 104,81. O teste não importou a base Scryfall (matched=0); não confundir identidade de nome/edição declarada pelo lojista com correspondência Scryfall completa. Artefato verificado: https://github.com/efddrsn/mtg-tracker/actions/runs/46316869450.

## Captura local de página LigaMagic (contingência, não automatiza acesso)

A rota `import-liga-html <id> <arquivo.html> <url> <nome> <data-ISO> [--dry-run]` usa HTML de uma página de produto já acessada legitimamente por um operador. Confirme o nome, link público do produto e horário real da observação. Não utilize páginas de desafio, login, carrinho ou HTML gerado. O parser aceita apenas linhas com preço e quantidade explícitos e identidade do produto corroborada no título. A captura não desbloqueia o coletor, não certifica o catálogo completo, não invalida variantes ausentes e não substitui observações mais novas. Proveniência browser_capture fica registrada separadamente em ofertas e histórico. Não há HTML real de uma vitrine validado nesta sessão: o teste é de integração com fixture; não declarar como fonte operacional. Se a loja disponibilizar exportação, utilizar a rota separada de exportação autorizada.

## Prioridade exclusiva: CardTutor, Epic One, Mox Vault, Bazar, Bolsa do Infinito

O usuário excluiu parcerias e pediu priorizar as vitrines LigaMagic, não novas plataformas. Nova matriz observada: navegador remoto convencional (CardTutor, Epic One, Mox Vault), perfil avançado (as mesmas três), e conexão brasileira (CardTutor) não renderizaram produto. A tentativa brasileira encontrou bloqueio de tetravus.com.br, plataforma subjacente. A pesquisa de indexação pública não revelou páginas de produtos dessas lojas com preço e quantidade atuais. Não usar dados antigos do MagusMarket como estoque atual. Não há confirmação de que outro ambiente normal seja aceito.

Implementação independente: `node server/shopping/liga-local-browser.mjs cardtutor --open --limit=1` executa navegador visível local, coleta somente título e variantes públicas da página acessada, salva evidência JSON local, e interrompe em bloqueio. Instale dependências do repo e Chromium (`npm ci; npx playwright install chromium`). Sem `--open`, tenta uma navegação normal ao catálogo, segue links observados, com intervalo de 3s e limite de 1–100 produtos e até 10 páginas por execução. Não exporta cookies, não resolve desafios nem usa proxy. `--open` permite o operador abrir uma página normalmente antes de iniciar; não instruir contorno de uma recusa. Para validar remotamente, configure `SHOPPING_CAPTURE_ENDPOINT=https://<host>/api/collector/liga` e `SHOPPING_CAPTURE_KEY` (credencial de operador, separada da de comprador, mínimo 32 caracteres). Default dry-run; `--commit` publica apenas variantes observadas. O endpoint precisa de configuração explícita no servidor; desabilitado por padrão. Não declara cobertura integral e não limpa o estado de bloqueio do HTTP. O navegador local não está disponível na sessão atual do iPhone, logo o acesso real continua não validado. Não precisa de cooperação comercial do lojista.

## Teste na infraestrutura final

`SHOPPING_LIGA_HOST_PROBE=1` executa uma amostra única por vitrine no serviço Railway existente, com Chromium headless e o mesmo egress do futuro coletor. Começa na listagem pública, consulta no máximo uma página de produto por loja, usa SQLite temporário para validar a captura, para em bloqueio ou desafio e grava o relatório no volume. O marcador persistente impede repetição em redeploy. A ativação é explícita e usa o mesmo serviço.

## Teste externo em VPS brasileira

Railway California: 5/5 HTTP 403, `cf-mitigated: challenge` e `cf-ray` terminando em SJC; nenhuma oferta observada. Railway não lista regiões no Brasil: https://docs.railway.com/deployments/regions. Não migrar o serviço com volume nem contratar máquina permanente antes de verificar acesso.

O mesmo teste está disponível como imagem independente `Dockerfile.liga-probe` (Node 24 + Chromium, sem servidor HTTP público, sem segredo ou dependência da Railway). Executar em uma VPS Linux x86_64 com Docker, 2 GB de RAM disponíveis para o contêiner e espaço de disco suficiente para a imagem. O repositório é público:

    git clone --branch codex/mtg-whatsapp-agent --single-branch https://github.com/efddrsn/mtg-tracker.git
    cd mtg-tracker
    bash scripts/run-liga-vps-probe.sh ./liga-probe-results brazil-vps

Resultado em `liga-probe-results/liga-host-probe-v1.json`. A marca de tentativa persistente impede repetição após um bloqueio. A etiqueta de ambiente identifica a execução. Confirme a região da instância no painel do provedor.

## Critério de produção para as cinco lojas prioritárias

O teste requer resultado para as cinco lojas e pelo menos duas validações no runtime de catálogo. A prova registra carta, variante, URL, horário, texto exibido e valores normalizados. O processo grava a captura em SQLite, reabre o catálogo no servidor HTTP autenticado e reconsulta a página pública do produto com `/buscar`. O preço e o estoque da variante escolhida precisam concordar com a captura exibida. O teste confere o subtotal e o link devolvidos por `/comprar` e confirma que o plano limita a alocação mesmo quando a lista pede mais que o estoque verificado.

Para uma loja cuja reconsulta direta já foi validada no mesmo ambiente operacional, habilite `requireLiveRecheck: true` e `selectiveVerified: true` na política. Use `selectiveBootstrap: true` para autorizar a reconsulta de produtos já cadastrados antes da varredura integral. O agente consulta apenas links que a própria loja forneceu e exige confirmação atual antes de exibir preço ou alocar estoque. O cache de uma reconsulta bem-sucedida dura até 30 segundos. A consulta marca bloqueios e preserva observações anteriores para auditoria. Ofertas sem confirmação atual ficam fora do plano.

O relatório inclui bloqueios e resultados inconclusivos. O comando retorna código 2 se menos de duas lojas atenderem ao critério. Cada amostra cobre um produto. A base usada no teste é descartável. Sincronização integral, estabilidade e cobertura de todo o estoque exigem validação própria.

O preflight confirmou OIDC, Ubuntu 24.04 e o plano Lightsail de US$ 12/mês em São Paulo ([run 46774608997](https://github.com/efddrsn/mtg-tracker/actions/runs/46774608997)). A primeira tentativa de retorno autenticado iniciou e removeu a instância, mas terminou sem evidência das lojas ([run 46787739431](https://github.com/efddrsn/mtg-tracker/actions/runs/46787739431)). O fluxo seguinte fixa o commit da coleta, registra a etapa de execução, usa HTTPS para o relatório e preserva o resultado no GitHub Actions mesmo quando a cobertura fica abaixo de 3/5.

Em 02/12/2026, o runner autenticou na AWS e iniciou a instância em São Paulo. A conexão TCP à porta 443 falhou com a regra limitada ao IP do runner ([run 46879648656](https://github.com/efddrsn/mtg-tracker/actions/runs/46879648656)) e com a porta aberta para IPv4 e autenticação obrigatória de cliente via TLS mútuo ([run 46883792025](https://github.com/efddrsn/mtg-tracker/actions/runs/46883792025)). A segunda execução encerrou após três minutos sem receber um sinal de inicialização autenticado. A remoção de ambas as instâncias foi verificada. Nenhum dos dois runs produziu relatório das vitrines, portanto o acesso às lojas a partir de São Paulo continua indeterminado.

A validação segue em 0/5 lojas comprovadas. Uma execução separada testa o retorno por HTTPS de saída para dois artefatos do GitHub Actions, um para a inicialização e outro para o relatório final. A instância recebe URLs assinadas para os dois objetos da execução. O token do GitHub fica no runner, que verifica a assinatura e o commit de cada pacote. Esse fluxo usa a role Lightsail existente e a mesma exclusão verificada da instância.

O teste do canal entre processos do runner foi concluído sem uso da AWS ([run 46929660420](https://github.com/efddrsn/mtg-tracker/actions/runs/46929660420)). O primeiro teste de saída da instância iniciou o Lightsail e fechou as portas de entrada. O runner encerrou o teste após três minutos sem receber o pacote de inicialização e confirmou a remoção da máquina ([run 47023223158](https://github.com/efddrsn/mtg-tracker/actions/runs/47023223158)). O script foi alinhado ao cabeçalho `#!/bin/bash` documentado para lançamentos Linux no Lightsail. [Documentação da AWS](https://aws.amazon.com/blogs/compute/create-use-and-troubleshoot-launch-scripts-on-amazon-lightsail/)

O reteste com Ubuntu confirmou endereço e certificado temporário, sem chave pública de host ou pacote de inicialização ([run 47023875950](https://github.com/efddrsn/mtg-tracker/actions/runs/47023875950)). Com Amazon Linux 2023, o runner recebeu tanto o pacote autenticado de inicialização quanto o pacote de encerramento. A instalação e a construção da imagem terminaram. O fluxo parou ao localizar o arquivo de relatório do contêiner e confirmou a remoção da instância ([run 47024555415](https://github.com/efddrsn/mtg-tracker/actions/runs/47024555415)). O fluxo seguinte copia o arquivo do contêiner e preserva o erro de execução quando o relatório está ausente.

O diagnóstico identificou `EACCES` ao carregar o módulo do coletor. A imagem herdava os modos restritivos do checkout e executava o Node com usuário sem acesso aos arquivos. A construção da imagem agora concede leitura ao código e verifica que o usuário do coletor consegue ler o módulo e escrever no diretório de relatório. O Lightsail confirmou a remoção da instância de diagnóstico. [Run 47025162963](https://github.com/efddrsn/mtg-tracker/actions/runs/47025162963)

### Resultado em São Paulo em 03/12/2026

O coletor executou até o fim em Amazon Linux 2023, e o GitHub autenticou e publicou o relatório de 03:14:31 UTC. As cinco vitrines interromperam a leitura na página inicial do catálogo. O resultado foi **0/5 lojas verificadas**. A remoção da instância foi confirmada às 03:14:45 UTC. [Execução](https://github.com/efddrsn/mtg-tracker/actions/runs/47025748345) · [Relatório autenticado](https://github.com/efddrsn/mtg-tracker/actions/runs/47025748345/artifacts/15681727389)

| Loja | HTTP | `cf-mitigated` | `cf-ray` |
| --- | --- | --- | --- |
| CardTutor | 403 | challenge | `a63f66cb7f3dabfb-GRU` |
| Epic One | 403 | challenge | `a63f66cd1e7975cf-GRU` |
| Mox Vault | 403 | challenge | `a63f66ce5f3c23b4-GRU` |
| Bazar de Bagdá | 403 | challenge | `a63f66cfa9bd1d23-GRU` |
| Bolsa do Infinito | 403 | challenge | `a63f66d10f131d0d-GRU` |

Para retomar a validação, são necessárias duas fontes autorizadas que permitam consultar preço e quantidade por variante de forma recorrente. O projeto já suporta importação de exportações autorizadas e captura autenticada de páginas públicas acessíveis. Uma captura pontual permite testar a ingestão. A evidência de produção exige verificar a atualização recorrente e a exclusão de ofertas quando a fonte deixa de confirmar seus dados.

O relatório **Estoque** fica em **Gerenciais → Relatórios** no painel do lojista. O formato ainda precisa ser confirmado com um arquivo autorizado da loja, inclusive se traz preço de venda, quantidade, identificação da variante, link e data de observação. Um TSV genérico de importação ou um arquivo de pedidos não substitui um relatório atual de ofertas. [Procedimento de exportação](https://runebi.com/guias/dados-da-ligamagic)

O catálogo recusa publicações parciais que sobreponham dados da vitrine e exportações do lojista sem reconciliação de SKUs. Bases antigas com as duas fontes ficam fora da busca até uma coleta HTTP integral validada assumir a fonte de estoque da loja. Planos salvos que usam estoque misturado ou exportações substituídas precisam ser recalculados. Os registros anteriores continuam disponíveis para auditoria.

Em 02/12/2026, as cinco páginas iniciais retornaram HTTP 403 no ambiente Cloud. Os links de produto conhecidos do Sinete Arcano em CardTutor, Mox Vault e Epic One também retornaram 403. Essa execução confirmou o bloqueio de acesso do ambiente e não observou ofertas.

| Loja | HTTP | `cf-mitigated` na página inicial | `cf-ray` |
| --- | --- | --- | --- |
| CardTutor | 403 | challenge | `a63a3e5efbe20bf0-ORD` |
| Mox Vault | 403 | challenge | `a63a3e6139fb1d26-ORD` |
| Epic One | 403 | ausente | `a63a3e63dcc21e7d-ORD` |
| Bazar de Bagdá | 403 | challenge | `a63a3e663c9011fb-ORD` |
| Bolsa do Infinito | 403 | challenge | `a63a3e68887bacb2-ORD` |
