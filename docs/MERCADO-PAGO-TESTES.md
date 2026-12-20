# Mercado Pago Checkout Pro no ambiente isolado

Este documento registra a preparação das Fases 4A, 4B.1, a correção 4B.4 e a
ponte HTTPS mobile da Fase 5B.3A.

## Fase 5B.3A: ponte HTTPS neutra para o NOMAPP

As três `back_urls` da preferência agora apontam para a mesma rota HTTPS
controlada, `/mercado-pago/retorno`. O gateway encaminha somente essa rota,
remove todos os campos desconhecidos e aceita no máximo um `payment_id` ou
`collection_id` numérico, iguais quando ambos estiverem presentes. A consulta
ao MG com esse ID ocorre antes de o gateway redirecionar para a URL limpa; o ID
nunca entra no deep link nem permanece na barra do navegador.

A resposta é uma página HTML neutra, sem dados de pedido, resultado comercial
ou scripts. O único destino do botão é o literal
`nomapp://pedido/retorno`. `redirect`, URLs externas, `status`, referência,
tokens e demais parâmetros recebidos não são refletidos. A página usa
`private, no-store`, CSP restritiva, não pode ser enquadrada e explica que o
usuário pode permanecer no navegador se o aplicativo não estiver instalado.

O acesso a `/mercado-pago/retorno` sem query é também o preview seguro da fase:
ele não contém ID e, portanto, não chama a reconciliação. Não existe uma flag
ou parâmetro de preview capaz de ativar comportamento comercial. O teste manual
deve usar exatamente a URL exibida como `Preview neutro` por `status.sh`.

No retorno real futuro, a chegada à página continua sem valor probatório. O
servidor usa o ID oficial apenas para consultar a API autenticada do Mercado
Pago e conserva as validações de ID, vendedor, ambiente, referência externa,
moeda, subtotal, frete, total, ajustes, transição e idempotência. O Webhook
continua exigindo HMAC válido. O HTML permanece neutro mesmo se a consulta
autenticada confirmar aprovação.

### Validação sem pagamento em 20 de outubro de 2026

O backend sanitizado, gateway e ngrok foram iniciados somente durante o teste.
A URL efêmera sem query abriu no Chrome do emulador Android e retornou `200`,
`private, no-store` e CSP restritiva; `/api/checkout/mercado-pago` e `/admin`
retornaram `404` pela mesma origem. O botão abriu o development build instalado
e a rota `/pedido/retorno` mostrou o estado neutro sem credencial: “Nenhum
pedido disponível” e “Nenhum pagamento será presumido”.

O warm start abriu a tela diretamente. No cold start, o Dev Launcher pediu a
seleção do Metro local; depois disso, entregou o deep link pendente à mesma
tela. Essa etapa extra é própria do development build e não altera o contrato
do scheme. O teste não enviou query, ID, token ou `status`, não criou pedido,
preferência ou pagamento e não chamou reconciliação. Ao final, ngrok, gateway,
backend, Metro e emulador foram encerrados; o PostgreSQL isolado permaneceu no
estado anterior.

## Fase 4B.4: pagamento aprovado ainda não reconciliado

A evidência fornecida para o pagamento `184539127540` é `approved`, BRL,
`transaction_amount` de R$ 20,00, `shipping_amount` de R$ 169,00,
`transaction_details.total_paid_amount` de R$ 189,00, referência externa
correta e `Order.total` de R$ 189,00. Nenhuma reconciliação persistente deve ser
executada neste ciclo.

### Causa e regra monetária

No Checkout Pro por Preferences, o Payment retorna o valor dos itens em
`transaction_amount` e o frete separadamente em `shipping_amount`. O código
antigo comparava o primeiro campo com `Order.total`, portanto rejeitava o caso
R$ 20,00 + R$ 169,00. A reconciliação atual converte valores em centavos e
valida independentemente:

- `transaction_amount === Order.subtotal`;
- `shipping_amount === Order.shippingAmount`;
- subtotal mais frete igual a `Order.total`;
- `total_paid_amount`, quando presente, não pode ser menor que o total.

Frete zero é aceito com `shipping_amount` zero ou ausente; frete não nulo
ausente falha fechado. Cupom não configurado pelo checkout, excedente explícito
e reembolso parcial ainda apresentado como aprovado interrompem a atualização.
Juros/parcelamento do comprador não substituem a composição do pedido e não
fazem o sistema somar frete novamente. Pagamentos cujo status autenticado seja
`refunded` ou `charged_back` continuam seguindo a transição atômica própria.

Também são exigidos `collector_id`, `live_mode` booleano, ID do pagamento,
referência externa e moeda. O vendedor esperado pode ser configurado por
`MERCADO_PAGO_SELLER_USER_ID` (ou pelo User ID de teste no ambiente isolado).
Se o Payment fornecer `preference_id`, ele precisa coincidir com a preferência
salva no pedido; a ausência desse campo não é tratada como prova de associação,
pois o GET de Payment não o garante. A referência externa e o vendedor continuam
obrigatórios mesmo quando a preferência não aparece na resposta.

### Por que `live_mode: true` apareceu

`live_mode: true` continua significando que o recurso foi processado no modo
produtivo da plataforma; ele não foi ignorado. A documentação oficial do CLI
explica que o ambiente reportado reflete o tipo do token e que token de conta
de teste pode aparecer como `production`. A documentação de credenciais afirma
separadamente que credenciais de teste não realizam transações reais.

Antes de qualquer publicação, uma leitura autenticada autorizada deverá confirmar:

- token e pagamento vinculados ao vendedor configurado;
- vendedor e comprador com identidade de usuário `TEST`;
- preferência vinculada à aplicação e ao vendedor configurados;
- pagamento vinculado à mesma preferência, referência externa e vendedor;
- valores fictícios consistentes entre preferência, pedido comercial e Payment.

Assim, o `true` descreve o modo do recurso/token usado pelo Checkout Pro, não
converte esta operação entre duas contas de teste em cobrança econômica real.
Essa conclusão vale somente para esta identidade autenticada; a reconciliação
rejeita vendedor divergente e produção configurada com `live_mode: false`.

### Retorno HTTPS

O gateway removia toda a query antes de encaminhar a página autenticada, por
isso o Server Component nunca recebia `payment_id` nem `collection_id`. Agora o
gateway primeiro redireciona para uma URL canônica contendo no máximo um desses
campos numéricos e só então encaminha essa query mínima ao MG. `status`,
`external_reference`, tokens e qualquer campo desconhecido são descartados;
IDs repetidos, inválidos ou conflitantes também são descartados. Sem o cookie
HttpOnly específico do pedido, o gateway continua redirecionando para a página
neutra sem consultar o MG.

O valor `status=approved` da URL nunca é usado. O backend usa o ID apenas para
um `GET /v1/payments/{id}` com Bearer no header e repete todas as verificações
antes da escrita condicional.

### Procedimento bloqueado até nova autorização

O utilitário de uso único está fixado no código aos dois identificadores acima;
ele não aceita outro pedido ou pagamento. O modo abaixo é somente leitura:

```bash
cd /home/mikaelz/MG
scripts/dev-db/reconcile-existing-mercado-pago-payment.sh --check
```

Ele deve retornar `ready:true`, os estados atuais pendentes e os próximos
estados aprovados, sem executar `update`, evento ou conversão. A aplicação do
pedido histórico fica bloqueada: somente depois de autorização explícita que
identifique exatamente o número do pedido e o Payment ID, com túnel/gateway
público encerrados, o operador poderá usar um procedimento de aplicação de uso
único. A autorização deve ser registrada antes do comando; sem ela, nenhum
`update`, evento, conversão ou reenvio de Webhook é permitido. **Nenhum pedido
histórico foi atualizado neste ciclo.**

## Fase 4B.1: HTTPS temporário restrito ao ciclo de retorno

A solução escolhida é o `ngrok` 3 já instalado e autenticado nesta máquina. Ele
publica somente o gateway em `127.0.0.1:3002`; nunca aponta o ngrok diretamente
para o Next.js, para a porta 3000 nem para o PostgreSQL. O gateway tem destino
fixo em `127.0.0.1:3001` e uma allowlist fechada:

- `POST /api/webhooks/mercado-pago`, preservando a query bruta e somente os
  headers necessários à assinatura;
- `GET /br/pedido/BR{16 hex}/{sucesso|pendente|falha}`, somente com o cookie
  HttpOnly específico daquele pedido;
- `POST /api/orders/BR{16 hex}/return-session`, que valida o Bearer token no MG,
  cria o cookie host-only na origem HTTPS e redireciona exclusivamente para um
  domínio HTTPS oficial do Mercado Pago;
- `GET /api/orders/BR{16 hex}/status`, somente com Bearer token, para o app;
- `GET /_next/static/...`, sem cookies nem Authorization, para os ativos das
  páginas autenticadas;
- `GET /mercado-pago/retorno`, página neutra sem dados de pedido para retornos
  sem cookie, inclusive no navegador aberto pelo aplicativo.

```text
Internet HTTPS -> ngrok -> 127.0.0.1:3002 (gateway)
                            -> allowlist mínima -> 127.0.0.1:3001 (MG isolado)
                            -> retorno sem cookie -> página neutra no gateway
                            -> qualquer outra rota ou método -> bloqueado
```

O gateway limita o Webhook a 64 KiB, a ponte de cookie a 4 KiB, respostas do
upstream a 1 MiB, o alvo da requisição a 2 KiB, os headers a 16 KiB, aplica
limites independentes por classe de rota, limita concorrência e usa timeouts.
Antes de publicar a porta 3002, o launcher aquece localmente as três páginas
dinâmicas do Next dev com um número de pedido fictício e exige 404; isso evita
que a primeira volta real exceda o timeout durante compilação e não grava nada.
Ele não registra headers, query string ou corpo. Queries de retorno são
reduzidas à allowlist numérica de `payment_id`/`collection_id`, e respostas
`Set-Cookie` do Next.js são descartadas. O
gateway impõe CSP sem destinos externos nas páginas autenticadas e o MG não
registra tráfego/analytics nesses retornos, evitando enviar o caminho do pedido
ao GTM ou Google Ads. O ngrok é iniciado
com `--inspect=false`, desabilitando a captura de requisições no inspetor HTTP.
O backend também não inclui o ID de pagamento nos seus logs do Webhook.
PID, logs operacionais e a URL efêmera ficam em
`.runtime/noma-webhook-gateway/`, com diretório `700` e arquivos `600`, todos
ignorados pelo Git.

O endereço atual deve ser lido com:

```bash
scripts/dev-webhook-gateway/status.sh
```

Ele é efêmero: reiniciar o ngrok pode mudar a origem. Não grave a URL em código
nem a reutilize depois de encerrar o túnel.

### Compatibilidade de Pagamentos (legacy)

O rótulo **Pagamentos** no menu Webhooks corresponde ao tópico `payment` e é
suportado pelo Checkout Pro. Embora o painel/documentação possa associá-lo a
um produto “legacy”, uma notificação enviada pela configuração **Webhooks** usa
JSON com `type: payment`, `action: payment.*`, `data.id` e os headers
`x-signature` e `x-request-id`. Esse é o formato aceito e autenticado pelo MG.

Isso não torna IPN compatível. O IPN clássico, com `id`/`topic` na query, não
permite validar a origem com o segredo da aplicação, mesmo quando contém um
header chamado `x-signature`. O endpoint agora exige HMAC válido para toda
notificação de pagamento: ausência do segredo retorna `503`, e assinatura
ausente, incompleta, expirada ou inválida retorna `401`, sempre antes de
consultar a API ou alterar pedido. Assim, IPN legado permanece bloqueado. Use
somente **Webhooks > Modo de teste**, nunca a seção IPN.

### Iniciar e encerrar somente gateway e túnel

Pré-condições: PostgreSQL isolado validado em `127.0.0.1:55432` e backend
isolado já ativo em `127.0.0.1:3001`. O launcher do gateway também confere, no
ambiente do processo 3001, o marcador isolado, host, porta e nome do banco.

```bash
cd /home/mikaelz/MG
scripts/dev-webhook-gateway/start-gateway.sh
scripts/dev-webhook-gateway/start-tunnel.sh
scripts/dev-webhook-gateway/status.sh
```

Para encerrar apenas a exposição pública e o gateway, sem parar o backend ou o
banco:

```bash
scripts/dev-webhook-gateway/stop.sh
```

O script de parada só envia `SIGTERM` aos PIDs que ele registrou depois de
conferir os argumentos dos processos. Se o PID tiver sido reutilizado por
outro programa, ele se recusa a encerrar qualquer coisa.

### Gate de credenciais antes da primeira notificação

`config/mercado-pago-test.local` continua obrigatório e deve ter modo `600`.
Não coloque segredo na linha de comando, no histórico do shell ou nos logs.
Copie o template e edite localmente com um editor confiável:

```bash
install -m 600 config/mercado-pago-test.example config/mercado-pago-test.local
```

Use exclusivamente o Access Token da aba **Testes > Credenciais de teste**, o
segredo exibido para Webhooks da aplicação NOMAROOMS sem clicar em redefinir,
os IDs de teste esperados e a origem HTTPS mostrada pelo comando de status.
Depois valide sem chamada externa:

```bash
scripts/dev-db/validate-mercado-pago-test.sh
```

Enquanto esse arquivo não existir e o backend não for reiniciado no modo de
teste confirmado, o endpoint público fica fail-closed e não consulta nenhum
pagamento. Não use o simulador e não envie uma notificação nesse estado. Após
o operador aprovar a troca da URL e completar o arquivo, reinicie somente o
backend isolado com:

```bash
NOMA_CONFIRM_MERCADO_PAGO_TEST=noma-mercado-pago-test-v1 \
  scripts/dev-db/serve-app.sh --with-mercado-pago-test
```

O gateway não expõe `/api/checkout`, catálogo, frete, eventos, conversões ou
administração, mesmo nesse modo. Esta fase não autoriza
chamar essa rota localmente nem criar preferência.

### Configuração manual no painel

1. Confirme que o gateway, túnel e backend isolado estão ativos e que o arquivo
   local passou na validação estrutural.
2. Abra a aplicação **NOMAROOMS > Webhooks > Configurar notificações**.
3. Não toque em **Modo de produção**, não abra IPN e não redefina o segredo.
4. Somente depois da aprovação do operador, informe em **URL modo teste** a URL
   completa exibida por `status.sh`, terminada em
   `/api/webhooks/mercado-pago`.
5. Selecione somente **Pagamentos** (`payment`) e salve.
6. Confira novamente que o segredo dessa configuração é exatamente o que foi
   armazenado localmente. Se o painel criar o primeiro segredo apenas ao
   salvar, mantenha o backend fail-closed, copie-o com segurança e reinicie o
   backend isolado antes de usar **Simular**.

Não substitua a URL de teste já existente antes dessa aprovação. A URL de
produção deve permanecer inalterada.

## Estado auditado

O MG usa Checkout Pro pela Preferences API:

1. `POST /api/checkout/mercado-pago` valida a entrada e limita requisições.
2. `lib/orders.ts` relê produto, oferta, variante, estoque, quantidade, frete e
   endereço no servidor. O total autoritativo é subtotal mais frete.
3. Totais menores que R$ 10.000 podem seguir para Mercado Pago. Subtotal ou
   total com frete igual ou superior a R$ 10.000 retorna compra assistida pelo
   WhatsApp, antes da criação do pedido ou da preferência.
4. O pedido pendente recebe `external_reference`, chave de idempotência e uma
   credencial opaca para consulta de status.
5. O backend envia `POST https://api.mercadopago.com/checkout/preferences` com
   Bearer Access Token, `x-idempotency-key`, itens, frete, referência externa,
   `notification_url`, três `back_urls`, `auto_return: approved` e metadados.
6. A resposta só é aceita se o `init_point` for HTTPS em domínio do Mercado
   Pago. Em modo de teste, `client_id` e `collector_id` também devem coincidir
   com a Application ID e o User ID do vendedor de teste configurados.
7. O Webhook extrai somente um ID numérico de pagamento e exige HMAC-SHA256
   válido com `data.id`, `x-request-id` e `ts`; a janela máxima local é de 10
   minutos. Sem assinatura válida, nunca chama a API. Depois da validação,
   relê o pagamento pela API autenticada e compara ID, referência externa,
   moeda e valor com o pedido.
8. As transições de status usam escrita condicional, rejeitam eventos
   duplicados, pagamentos concorrentes e regressões fora de ordem. A conversão
   de compra possui chave de deduplicação.

As páginas de sucesso, pendência e falha são `back_urls` web. O parâmetro de
status da URL não é autoritativo: quando há `payment_id`, o servidor consulta o
Mercado Pago e só então atualiza o pedido. A página exibe o status persistido.

## Segredos e identificação do ambiente

Os segredos necessários no backend são:

- Access Token de teste da aplicação Checkout Pro;
- segredo de assinatura do Webhook de teste;
- `ORDER_STATUS_TOKEN_SECRET`, que já é exclusivo do banco isolado.

Também são obrigatórios, mas não são segredos, a Application ID, o User ID do
vendedor de teste e uma origem HTTPS pública autorizada. Public Key não é
necessária no fluxo atual, pois a preferência é criada integralmente no
backend. Nenhum desses valores deve ser colocado no NOMAPP. Access Token e
segredo de Webhook jamais podem usar prefixo `EXPO_PUBLIC_` ou `NEXT_PUBLIC_`.

O prefixo não distingue ambientes: a documentação atual informa que Access
Tokens de teste e de produção do Checkout Pro podem começar com `APP_USR`.
Por isso, a proteção não toma decisão apenas pelo prefixo. Ela exige:

- marcador físico e lógico do banco isolado;
- modo `test` explícito;
- arquivo separado e com permissão `600`;
- confirmação de que o valor veio da aba **Testes > Credenciais de teste** da
  aplicação escolhida;
- Application ID e User ID do vendedor de teste esperados;
- origem HTTPS pública sem usuário, senha, query string ou fragmento;
- na futura resposta de criação da preferência, igualdade de `client_id` e
  `collector_id` com os IDs esperados.

Essa última conferência é uma segunda barreira, não uma autorização para criar
preferências nesta fase. Antes de qualquer POST futuro, o operador ainda deve
conferir no painel que o par de credenciais pertence à aplicação correta. Na
Fase 4B, recomenda-se também uma consulta autenticada, somente leitura, para
comparar a identidade do token com o User ID do vendedor de teste antes de
liberar o endpoint de checkout.

## Configuração local preparada, ainda desabilitada

O template versionado é `config/mercado-pago-test.example`. O arquivo real é
`config/mercado-pago-test.local`, ignorado pelo Git. Ele não existe nesta fase.

Depois da aprovação do operador e de obter os valores no painel:

```bash
cd /home/mikaelz/MG
install -m 600 config/mercado-pago-test.example config/mercado-pago-test.local
```

O operador deverá substituir todos os marcadores `REPLACE_WITH_...` no arquivo
local, sem copiar nenhum valor do `.env` comercial. Para obter os valores:

1. entrar em **Mercado Pago Developers > Suas integrações**;
2. abrir a aplicação destinada ao teste da NOMA;
3. anotar a Application ID dessa aplicação;
4. em **Testes > Credenciais de teste**, ativar as credenciais se necessário e
   copiar apenas o Access Token de teste;
5. em **Contas de teste**, selecionar o vendedor brasileiro associado e anotar
   seu User ID;
6. em **Webhooks > Configurar notificações**, usar a URL do modo teste e obter
   o segredo gerado para essa configuração, nunca o segredo produtivo.

A validação estrutural, que não chama o Mercado Pago, será:

```bash
scripts/dev-db/validate-mercado-pago-test.sh
```

O launcher normal continua zerando as credenciais:

```bash
scripts/dev-db/serve-app.sh
```

O modo preparado exige simultaneamente flag e confirmação. Ele só deve ser
executado depois de preencher e validar o arquivo local:

```bash
NOMA_CONFIRM_MERCADO_PAGO_TEST=noma-mercado-pago-test-v1 \
  scripts/dev-db/serve-app.sh --with-mercado-pago-test
```

Sem o arquivo, com permissão diferente de `600`, chave desconhecida, campo
ausente, placeholder, URL local, modo incoerente ou banco não isolado, o
processo termina antes de iniciar o Next.js. O launcher inicia de ambiente
vazio e injeta apenas a allowlist; não herda credenciais comerciais.

## URLs de retorno e Webhooks

As URLs são derivadas de `NEXT_PUBLIC_SITE_URL`:

- sucesso, pendência e falha: `/mercado-pago/retorno`;
- Webhook: `/api/webhooks/mercado-pago`.

As rotas legadas `/br/pedido/{pedido}/{sucesso|pendente|falha}` permanecem na
allowlist do gateway para preservar sessões web já existentes, mas novas
preferências não as recebem em `back_urls`. Sem o cookie HttpOnly exato do
pedido, elas convergem para a página neutra e removem o número do pedido da URL.

O Mercado Pago exige HTTPS para `notification_url` e desaconselha
`localhost`/`127.0.0.1` em `back_urls`. Na Fase 4B.1:

1. a origem HTTPS temporária aponta somente ao gateway restrito;
2. antes de sair do navegador web local, o frontend envia por POST o token
   opaco e o `redirectUrl` já criado à ponte do gateway; o token nunca entra na
   URL e a ponte só redireciona a um host oficial do Mercado Pago;
3. as páginas detalhadas só chegam ao MG com o cookie HttpOnly exato daquele
   pedido; sem ele, o gateway remove pedido/query da URL visível e entrega uma
   página neutra sem consultar o banco;
4. o NOMAPP conserva o token recebido na resposta privada e consulta o status
   com `Authorization: Bearer`; ele não depende de cookie;
5. o gateway não registra payloads, headers de assinatura nem segredos, e a
   inspeção HTTP do túnel permanece desabilitada;
6. inserir a origem exibida por `status.sh` em
   `NOMA_MP_TEST_PUBLIC_BASE_URL`;
7. configurar manualmente no painel a **URL modo teste** para o evento
   Pagamentos e guardar seu segredo separado;
8. conferir que `notification_url` da preferência tem prioridade sobre a URL
   do painel e aponta para a mesma origem isolada;
9. só então testar uma notificação oficial ou uma compra de teste autorizada.

Não se deve colocar token na URL. O endpoint recebe notificações externas sem
cookie e autentica sua origem pela assinatura. A ponte recebe o token somente
no corpo POST, confirma-o no endpoint de status e emite cookie `HttpOnly`,
`Secure`, `SameSite=Lax`, host-only e limitado ao caminho do pedido. O payload
do Webhook não confirma nada por si só: o ID é usado para o GET autenticado do
pagamento. Respostas duplicadas e fora de ordem permanecem idempotentes. A
validade temporal da assinatura reduz replay; a máquina de estados e as chaves
únicas impedem que um replay válido repita a aprovação ou a conversão.

O túnel pode ser iniciado temporariamente pelos scripts acima. Nenhum Webhook
foi configurado automaticamente no painel.

Para testar somente a ponte, sem preferência, pedido, pagamento ou
reconciliação:

```bash
scripts/dev-webhook-gateway/start-gateway.sh
scripts/dev-webhook-gateway/start-tunnel.sh
scripts/dev-webhook-gateway/status.sh
# abrir somente a URL "Preview neutro" no navegador Android
scripts/dev-webhook-gateway/stop.sh
```

Não acrescente query string ao preview e não use IDs de pagamentos anteriores.
O `stop.sh` encerra somente ngrok e gateway; backend e PostgreSQL isolados não
são alterados.

## Retorno ao NOMAPP em fase futura

O desenho recomendado usa uma URL HTTPS estável como `back_url`, associada ao
aplicativo por Android App Links e iOS Universal Links. Assim, o mesmo endereço
abre o NOMAPP quando instalado e apresenta a página web de fallback quando o
app não está instalado ou a associação falha. O domínio deverá publicar
`/.well-known/assetlinks.json` e `/.well-known/apple-app-site-association`, e o
NOMAPP deverá declarar os identificadores nativos correspondentes.

O Checkout Pro deve abrir no navegador do sistema com `expo-web-browser`, não
em WebView. Após o retorno, o NOMAPP usa o número do pedido e o token opaco que
recebeu da resposta privada do checkout para consultar
`GET /api/orders/{pedido}/status` com `Authorization: Bearer`. O token não vai
em `back_urls`, query string, logs ou armazenamento público.

Enquanto App Links/Universal Links não forem configurados, o gateway temporário
aceita essa consulta autenticada e mostra uma página web neutra quando o retorno
não contém o cookie web. Isso é compatível com o fluxo móvel sem fingir que o
ngrok já é um domínio estável associado ao aplicativo.

Se o usuário fechar o navegador antes do retorno, cancelar o Custom Tab/Safari
View Controller ou reabrir o app depois, o pedido não muda de estado por causa
do cliente. O NOMAPP conserva com segurança o número e o token, consulta o
backend ao voltar ao primeiro plano e mostra pendência até o Webhook ou a
reconciliação autenticada confirmar outro status.

## Fontes oficiais consultadas até 20 de outubro de 2026

- [Criar preferência — API do Mercado Pago](https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-pro-preferences/create-preference/post)
- [Configurar URLs de retorno](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/configure-back-urls)
- [Contas de teste](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/test-accounts)
- [Credenciais](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/resources/credentials)
- [Notificações do Checkout Pro](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/payment-notifications)
- [Webhooks e URL modo teste](https://www.mercadopago.com.br/developers/pt/docs/subscriptions/additional-content/your-integrations/notifications/webhooks)
- [Checkout Pro com React Native Expo](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/mobile-integration/react-native-expo-go)
- [Obter pedido comercial](https://www.mercadopago.com.br/developers/pt/reference/online-payments/checkout-pro-preferences/merchant-orders/get-merchant-order/get)
- [Credenciais de teste não realizam transações reais](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-orders/resources/credentials)
- [Mercado Pago CLI: ambiente do token e conta de teste](https://www.mercadopago.com.br/developers/pt/docs/mp-cli/install-mp-cli)
- [Expo WebBrowser](https://docs.expo.dev/versions/latest/sdk/webbrowser/)
- [Expo App Links e Universal Links](https://docs.expo.dev/linking/overview/)

## Pendências e riscos antes da Fase 4B

- criar/confirmar a aplicação de teste correta e as contas vendedor/comprador
  brasileiras;
- obter Access Token de teste e segredo da URL de Webhook em modo teste;
- conferir Application ID e User ID sem confiar no prefixo do token;
- manter a URL efêmera sincronizada entre o arquivo local e o Modo de teste;
- verificar identidade do token por leitura autenticada antes do primeiro POST;
- configurar e testar App Links/Universal Links no NOMAPP em fase própria;
- decidir a política operacional para rotação do segredo de Webhook;
- considerar persistência de IDs de entrega do Webhook se for necessária uma
  barreira de replay além da janela temporal e da idempotência de negócio;
- observar que o pedido pendente é criado antes da chamada da preferência; em
  caso de falha segura de identidade, ele permanece sem URL e pode exigir
  limpeza operacional futura, nunca automática nesta fase.

Até essas pendências serem autorizadas e concluídas, pagamentos permanecem
desabilitados no launcher isolado.
