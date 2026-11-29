# POC com o número de teste da Meta

Decisão aprovada em 28/11/2026. O serviço usa a [WhatsApp Cloud API da Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started/) com o número de teste e respondendo a destinatários verificados. O processo da POC roda separado do MTG Tracker.

## Configuração

1. Abra **WhatsApp → API Setup** no painel do app. Em **From**, selecione o número de teste que a Meta provisiona ao iniciar a Cloud API. Use o **Phone Number ID** desse remetente na configuração. Em **To**, cadastre e verifique o número de WhatsApp do participante que vai receber a mensagem. Para a POC, o número do participante pode continuar no WhatsApp que ele já usa. Associar telefone ou e-mail ao login da Meta é uma etapa independente. Se o acesso ao painel estiver em análise, retome por **API Setup** após a liberação. Separe também o token de teste e o **App Secret**. O token de teste expira e pode precisar ser substituído para uma rodada posterior. [Guia da Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started/) · [Recursos de teste](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform/#test-resources)
2. Crie um token aleatório para verificação do webhook, por exemplo com `openssl rand -hex 32`. Configure o ambiente privado do processo. Para desenvolvimento local, mantenha um arquivo `.env.shopping-meta.local` com permissão 600, fora do controle de versão. O processo precisa das seguintes variáveis.

| Variável | Valor |
|---|---|
| `SHOPPING_META_TEST_MODE` | `1`, com o número de teste provisionado pela Meta |
| `SHOPPING_META_PHONE_NUMBER_ID` | **Phone Number ID** da Meta |
| `SHOPPING_META_ACCESS_TOKEN` | Token de teste, com acesso ao número |
| `SHOPPING_META_APP_SECRET` | App Secret usado para validar notificações assinadas |
| `SHOPPING_META_VERIFY_TOKEN` | Token gerado para o desafio inicial do webhook |
| `SHOPPING_META_ALLOWED_RECIPIENTS` | Lista separada por vírgula de números verificados em formato internacional ou BSUIDs explicitamente aprovados |
| `SHOPPING_META_MODE` | `fixture` por padrão. Use `agent` para modelo e catálogo configurados |
| `SHOPPING_META_GRAPH_VERSION` | `v27.0` por padrão |
| `SHOPPING_META_HOST`, `PORT` | `127.0.0.1:3848` por padrão |
| `SHOPPING_DATA_DIR` | `.shopping-data` por padrão. Use uma pasta privada e persistente |

3. Inicie o processo com um único worker por pasta. Exponha a rota por um endpoint HTTPS de teste. Um proxy precisa encaminhar o corpo bruto e o cabeçalho `X-Hub-Signature-256`. Mantenha credenciais no ambiente do processo.

```sh
npm ci
node --env-file-if-exists=.env.shopping-meta.local server/shopping/meta-server.mjs
curl -fsS http://127.0.0.1:3848/health
```

4. No painel de **WhatsApp → Configuration**, configure a URL HTTPS terminando em `/webhooks/whatsapp`, informe o mesmo token de verificação e assine o campo **messages** do objeto WhatsApp Business Account. No API Setup, o exemplo `hello_world` é a forma documentada de abrir o primeiro contato com o destinatário de teste. Responda a ele pelo WhatsApp para abrir a janela de atendimento. A aplicação envia somente respostas dentro dessa janela, sem disparar templates. [Configuração do webhook](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/create-webhook-endpoint/) · [Recursos de teste](https://developers.facebook.com/documentation/business-messaging/whatsapp/about-the-platform/#test-resources)

## Exercício de entrega

O modo **fixture** usa respostas determinísticas, preserva listas reais por sessão e envia os formatos reais da Graph API quando as credenciais estão conectadas. Ofertas e links são identificados como demonstrativos, com imagens públicas de impressões Scryfall. URLs em `example.com` servem para checar o clique por carta. A validação de URLs de compra exige dados de ofertas reais.

| Envie ao número de teste | Resultado esperado |
|---|---|
| `2 Sol Ring` ou um arquivo `cartas.txt` UTF-8 com `2 Sol Ring` e `1 Lightning Bolt` em linhas separadas | A lista contém as quantidades recebidas |
| `/lista` e `/quantidade 4 Sol Ring` | Consulta e edição persistentes na mesma conversa |
| `/comprar` | Plano para a lista atual |
| `/carrossel 1` | Uma imagem com legenda e link |
| `/carrossel 2` | Um carrossel nativo de 2 cartas |
| `/carrossel 10` | Um carrossel nativo de 10 cartas |
| `/carrossel 11` | Dois carrosséis da mesma loja, de 9 e 2 cartas |
| `/lojas` | Dois carrosséis, um por lojista demonstrativo |
| `/limpar` | Reinício da lista |

O modo **agent** usa `SHOPPING_MODEL`, `SHOPPING_MODEL_API_KEY` e, opcionalmente, `SHOPPING_MODEL_ENDPOINT` para um endpoint compatível com Chat Completions. Configure um modelo autorizado para teste e a base descrita na [documentação do agente](mtg-shopping-agent.md). Os dois modos guardam sessão e fila em arquivos distintos.

Após cada cenário, registre cliente, versão, quantidade de cartas visíveis, imagens, URL aberta e eventuais falhas. Rode em iOS, Android e Web conforme disponibilidade. O estado `accepted` confirma aceite HTTP. `delivered` ou `read` confirma entrega pelo webhook, enquanto a captura no cliente confirma a renderização. Um carrossel rejeitado de forma definitiva pode virar imagens com links. Resultado incerto fica registrado sem reenvio automático.

```sh
node --env-file-if-exists=.env.shopping-meta.local server/shopping/meta-server.mjs --status
```

A fila confirma o POST após gravação local, mantém o ID de deduplicação por oito dias e remove o conteúdo da fila após processamento. O diagnóstico mostra contagens por estado. Os logs de falha registram a etapa e o motivo padronizado sem conteúdo da conversa. O banco de sessão usa a expiração configurada do agente.

## Evidência já disponível

Testes locais exercitam HTTP, assinatura, persistência, download de TXT, chamada a tools, isolamento, rejeição, envelopes Graph de 1/2/10/11 ofertas, loja por mensagem e correlação de entrega. Os testes usam respostas simuladas da Graph API. As 13 imagens demonstrativas responderam com HTTP 200 e tipo JPEG no CDN público da Scryfall. A vinculação do webhook, a entrega no número de teste e a renderização nos clientes dependem das credenciais Meta e do endpoint HTTPS.
