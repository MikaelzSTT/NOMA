# Sincronização Mercado Pago — revisão de 30/10/2026

Implementada em `/home/mikaelz/MG`. Sem deploy, migração aplicada, acesso a
credenciais, leitura de `.env`, consulta ao Neon ou operação comercial. Todos os
pagamentos dos testes são objetos simulados, inclusive quando usam os
identificadores fornecidos para reproduzir o caso de referência.

## Causa e evidências

- No commit base `8917845`, `applyMercadoPagoPaymentUpdate` em `lib/orders.ts`
  comparava `payment.transaction_amount` diretamente com `order.total` **antes
  de processar qualquer estado**. Quando a API separa produto e frete, R$ 20
  não coincide com R$ 189, e a função retorna `amount_mismatch` sem atualizar o
  pedido, mesmo em cancelamento. Verificação reproduzível, somente Git:
  `git show 8917845:lib/orders.ts`.
- O worktree `MG-release-web`, HEAD `6350f8e`, já contém a correção anterior do
  commit `24f1d53`. No início desta tarefa, seus arquivos centrais de pagamentos
  e os deste diretório eram equivalentes, salvo espaços finais. Essa correção
  foi aproveitada. O worktree de release permaneceu intacto.
- A correção anterior ainda exigia valores de liquidação para **todos** os
  estados. Por exemplo, `total_paid_amount=0` em Pix cancelado podia impedir o
  cancelamento local. Também rejeitava todo cupom, convertia estados desconhecidos
  em pendente e não persistia a versão oficial do pagamento.
- Não havia comando geral para recuperar pedidos sem notificação. O comando
  antigo em `scripts/dev-db/` contém outro par fixo de pedido/pagamento; ele não
  foi executado nem substituído.
- O Admin consulta `Order` no banco e exibe seus estados. Não consulta o Mercado
  Pago nem recupera notificações ao abrir a lista. Não existe ação de expedição
  no Admin atual; a única atribuição de `PAID` neste fluxo é feita pelo serviço
  após validar a resposta da API.

**Limite da investigação:** não foi consultado o pagamento real `184917529355`,
nem o registro real de `NOMA-BR86FA0CF18D514907`, nem os logs privados ou o painel.
A comparação incorreta e os bloqueios são comprovados no código e por testes;
não se pode afirmar qual notificação daquele pagamento chegou à produção ou
qual erro ocorreu nela sem essas evidências adicionais.

## Fluxo e correção

1. Checkout valida oferta, quantidade e cotação existente; persiste produto,
   frete, total, `externalReference` e chave de idempotência no pedido pendente.
2. Preferência recebe os itens, `shipments.cost`, a referência persistida e
   `notification_url`, construída a partir de `NEXT_PUBLIC_SITE_URL`. O ID da
   preferência fica no pedido. Esta tarefa não altera preços ou cálculo de frete.
3. Webhook exige `data.id` na query, `x-request-id` e HMAC-SHA256 válido em
   `x-signature`. Rejeita IDs contraditórios e duplicados. Nenhum estado enviado
   no corpo ou na URL é usado como confirmação financeira. IPN legado sem
   assinatura verificável não é aceito como substituto de Webhook.
4. Após autenticar a notificação, o serviço faz exclusivamente
   `GET /v1/payments/{id}`, sem cache, sem redirects e com timeout de 10 segundos.
   Exige ID exato, referência externa exata, vendedor configurado, ambiente,
   moeda BRL e consistência de preferência/metadata quando presentes.
5. Aprovação exige composição monetária em centavos. Aceita `20 + 169 = 189`
   e o total consolidado `189` com frete zero/ausente no Payment. Rejeita frete
   duplicado, valores fracionários inválidos, insuficiência e ajustes não
   comprovados. O subtotal já contém o preço de venda efetivo do checkout.
   Cupons declarados na API só são aceitos com bruto compatível com o pedido e
   `total_paid_amount + coupon_amount >= total`; cupom sem essa prova é recusado.
   Juros não substituem o principal nem o frete. O total local não é alterado.
6. Estados que não liberam pagamento dispensam campos de liquidação, mantendo
   as validações de identidade e vínculo. Assim, um cancelamento confirmado não
   fica bloqueado porque o total efetivamente pago é zero.
7. O serviço persiste status original, detalhe e `date_last_updated` oficial.
   Rejeita snapshots antigos e versões contraditórias. A atualização condicional
   compara estado, Payment ID, versão oficial e `updatedAt` local; relê o pedido
   em conflitos. Após três conflitos, responde 503 para permitir reenvio.
   Indisponibilidade da API também responde erro, sem escrita financeira.
8. Uma notificação de outra tentativa não cancela um pedido pago nem substitui
   arbitrariamente outra tentativa pendente. Uma nova aprovação integral válida
   pode recuperar um pedido antes rejeitado/cancelado. Um reembolso prevalece
   sobre aprovações atrasadas. Duplicatas não repetem a transição ou o evento de
   compra. Evidência mais nova pode ser atualizada sem mudar o estado comercial.
9. `canReleaseOrderForShipping` exige aprovação, Payment ID, data de pagamento e
   evidência oficial persistida. É o contrato obrigatório para uma futura ação
   de expedição; hoje não existe integração de despacho a conectar. Pedidos em
   mediação ou com reembolso ficam bloqueados. Atualizar evidência de um pedido
   já enviado não regride seu estado para `PAID`.

| Estado oficial de Payment | Pagamento local | Pedido local |
| --- | --- | --- |
| `approved`, sem reembolso | `APPROVED` | `PAID`, preservando expedição já registrada |
| `pending` | `PENDING` | `PENDING_PAYMENT` |
| `authorized`, `in_process`, `in_mediation` | `IN_PROCESS` | `PENDING_PAYMENT`; mediação preserva expedição física existente |
| `rejected` | `REJECTED` | `CANCELLED` |
| `cancelled`, inclusive detalhe `expired` | `CANCELLED` | `CANCELLED` |
| `refunded`, `charged_back` | `REFUNDED` | `REFUNDED` |
| `approved` com reembolso parcial comprovado | `REFUNDED` | `REFUNDED`, bloqueio conservador |
| Desconhecido | Sem alteração; motivo registrado | Sem alteração |

Expiração do Pix usa o estado real `cancelled` com detalhe `expired`; não se
inventa um status de Payment por conta do relógio local. O schema atual não tem
enum de reembolso parcial: o bloqueio usa `REFUNDED`, preservando o status/detalhe
original para distinguir o caso. Não representa cálculo de restituição integral.

## Reconciliação segura, preparada mas não executada

O novo `scripts/reconcile-mercado-pago.ts` recebe o número público do pedido
**sem** o prefixo `NOMA-`. Não lê `.env` automaticamente: as variáveis devem ser
injetadas por um mecanismo seguro, sem valores em argumentos, histórico ou logs.
Exige banco, token, vendedor e ambiente explícitos. Não há nova rota pública.

Somente consulta e simulação, para execução futura autorizada:

```bash
node --conditions=react-server --import tsx scripts/reconcile-mercado-pago.ts \
  --check BR86FA0CF18D514907 184917529355
```

Sem Payment ID, `--check BR86FA0CF18D514907` descobre candidatos pela referência
persistida usando `GET /v1/payments/search`. Só prossegue automaticamente quando
há um único candidato e a resposta está completa. Múltiplos candidatos exigem
seleção explícita; a busca nunca prova pagamento. Cada candidato escolhido é
consultado pelo seu ID e validado pelo mesmo serviço do Webhook.

Depois de analisar a simulação e obter autorização específica para alterar
aquele pedido, o modo de aplicação exige confirmação do par exato:

```bash
node --conditions=react-server --import tsx scripts/reconcile-mercado-pago.ts \
  --apply BR86FA0CF18D514907 184917529355 \
  confirm:BR86FA0CF18D514907:184917529355
```

A aplicação consulta novamente a API e revalida o estado local; não reaproveita
uma fotografia de simulação nem aceita estado/valor fornecido pelo operador.
Pode confirmar pagamento e gerar evento de compra se a API comprovar aprovação.
**Nenhum dos comandos acima foi executado contra serviços reais nesta tarefa.**
É uma ferramenta operacional por pedido; agendamento automático em produção
não foi configurado. Pagamentos sem notificação exigem essa reconciliação.

## Produção e painel do Mercado Pago

Consulta pública sem escrita em 30/10/2026:
`OPTIONS https://www.nomarooms.com/api/webhooks/mercado-pago` respondeu HTTP 204,
sem redirecionamento. Isso confirma a rota acessível, não a versão implantada,
a configuração privada ou o processamento de um pagamento.

Antes de publicar, conferir na aplicação e vendedor corretos do Mercado Pago:

- Webhooks em modo produção com evento **Pagamentos / payment** e URL
  `https://www.nomarooms.com/api/webhooks/mercado-pago`.
- O segredo gerado nessa aplicação deve corresponder a
  `MERCADO_PAGO_WEBHOOK_SECRET` no ambiente publicado. Não compartilhar seu valor.
- `NEXT_PUBLIC_SITE_URL=https://www.nomarooms.com`, ambiente
  `MERCADO_PAGO_CREDENTIAL_ENVIRONMENT=production`, vendedor em
  `MERCADO_PAGO_SELLER_USER_ID` e token da mesma conta. O vendedor agora é
  obrigatório para processar atualizações; ausência retorna 503 para reenvio.
- Conferir a `notification_url` das preferências históricas por leitura
  autorizada: a URL passada na preferência tem precedência sobre a do painel.
  Corrigir o painel não altera automaticamente preferências antigas.
- Examinar histórico de entregas do pagamento de referência: respostas
  400/401/500/503, ausência de `data.id`, IPN legado, segredo e domínio incorretos.
  Registrar apenas códigos e identificadores necessários, nunca cabeçalhos
  completos, token, segredo ou payload com dados pessoais.
- Fazer simulações somente contra ambiente isolado com dados simulados. Não
  usar o simulador do painel de produção com o ID de um pagamento real: a rota
  consulta esse pagamento e pode atualizar o pedido real.

O painel e variáveis privadas **não foram acessados**. Esses itens são
verificações operacionais pendentes, não configurações já confirmadas.

## Testes e revisão

- Suíte completa Vitest: **488 aprovados, 1 ignorado** (importação externa ao vivo, já ignorada no projeto).
- Inclui HMAC real, API simulada e persistência condicional simulada: Pix
  aprovado/expirado/cancelado, rejeição, pendência, autorização, mediação,
  reembolso, chargeback, cupom, divergências, falsificação, duplicata,
  concorrência, versões antigas e falha temporária da API.
- `tsc --noEmit`, ESLint completo e validação Prisma: aprovados.
- Prisma Client gerado localmente com configuração temporária explícita sem
  importar dotenv. Nenhuma migração ou consulta ao banco foi executada.
- Build de produção e integração com PostgreSQL real não foram executados.
  Os testes desabilitam carregamento de arquivos `.env` (`envDir: false`).

Arquivos desta correção:

- `lib/orders.ts`, `lib/mercado-pago.ts`;
- `app/api/webhooks/mercado-pago/route.ts`;
- `lib/mercado-pago-reconciliation-cli.ts`, `scripts/reconcile-mercado-pago.ts`;
- `prisma/schema.prisma` e migração `20261030000000_mercado_pago_payment_evidence`;
- `tests/orders.test.ts`, `tests/mercado-pago-test-environment.test.ts`;
- `tests/mercado-pago-sync.test.ts`, `tests/mercado-pago-reconciliation-cli.test.ts`;
- este relatório e `docs/reviews/mercado-pago-sync-20261030.patch`.

As demais alterações já presentes no diretório foram preservadas. O patch de
revisão é contra `6350f8e` do worktree de release e inclui também os pré-requisitos
já existentes aqui: migrações `20261018000000_order_status_credentials` e
`20261020000000_checkout_channel`, além de `envDir: false` nos testes. Esses
pré-requisitos não foram criados nesta tarefa. Não inclui catálogo ou Android.

## Publicação posterior à aprovação

1. Revisar o patch de pagamentos em branch/worktree isolado a partir de
   `6350f8e`. Não publicar todo o diretório MG: ele já contém outras alterações.
   Preservar os commits anteriores de reconciliação e dependências do release.
   Validar `git apply --check` antes de aplicar o patch.
2. Validar migrações já aplicadas no banco por leitura autorizada. O release
   antigo contém campos de credencial de consulta e canal sem suas migrações;
   incluir os dois pré-requisitos citados. Se já foram aplicados fora do histórico,
   revisar e regularizar o histórico antes de executar qualquer DDL. Não usar
   `db push`, reset, seed ou migração destrutiva em produção.
3. Em staging isolado, aplicar a cadeia aprovada, gerar Prisma Client, executar
   testes/typecheck/lint e build. Exercitar Webhook com API/dados simulados,
   incluindo reenvio após falha e disputa posterior à aprovação.
4. Confirmar configurações de produção no painel/gerenciador de segredos, sem
   revelar valores. Planejar backup, janela e rollback; solicitar a aprovação
   de publicação com esse resultado concreto.
5. Só depois da aprovação, aplicar a migração aditiva revisada antes de liberar
   o novo código. As três colunas de evidência são opcionais; pedidos antigos
   não são alterados por essa migração. Publicar manualmente o release validado.
6. Monitorar códigos/motivos de Webhook, latência e falhas de assinatura/API.
   Reconciliar o pedido histórico primeiro em `--check`; obter autorização
   específica antes de `--apply`. Publicar a correção não corrige automaticamente
   todos os pedidos históricos.
7. Em rollback, retornar ao código anterior e manter as colunas aditivas.
   Não desfazer pagamentos/estados ou remover colunas para reverter a aplicação.

Referências oficiais consultadas:

- [Notificações Checkout Pro e assinatura](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-preferences/payment-notifications).
- [Estados e detalhes de pagamentos](https://www.mercadopago.com.br/developers/pt/docs/checkout-api-payments/response-handling/query-results?scope=prod).
- [Consulta de pagamento e versão oficial](https://www.mercadopago.com.br/developers/en/reference/online-payments/subscriptions/get-payment/get).
- [Busca de pagamentos por referência](https://www.mercadopago.com.br/developers/en/reference/online-payments/subscriptions/search-payments/get).
- [IPN e migração para Webhooks](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro-orders/resources/notifications/ipn).
