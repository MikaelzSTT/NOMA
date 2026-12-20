# NOMA — Fase 2: status seguro e compra assistida

Esta fase prepara o MG para emitir uma credencial individual de consulta e para
responder ao aplicativo sem expor dados pessoais, endereço ou credenciais do
Mercado Pago. A migração foi preparada, mas não deve ser considerada aplicada.

## Configuração obrigatória

Antes de publicar o código e depois de revisar a migração, configure
`ORDER_STATUS_TOKEN_SECRET` com pelo menos 32 bytes aleatórios. O valor é
exclusivo do servidor e não pode usar o prefixo `NEXT_PUBLIC_`, ser enviado ao
aplicativo ou ser compartilhado com o NOMAPP.

O segredo é usado com HMAC-SHA-256 e um nonce aleatório de 32 bytes por pedido.
O banco armazena somente o nonce não secreto e o hash SHA-256 do token. O token
opaco original nunca é persistido. O nonce permite reproduzir a mesma credencial
em um retry idempotente sem criar uma API de recuperação.

Rotacionar esse segredo invalida todos os tokens emitidos. Uma rotação futura
exige uma estratégia explícita de versionamento de chaves; não basta trocar a
variável em produção.

## Checkout

`POST /api/checkout/mercado-pago` mantém o corpo atual e o header opcional
`Idempotency-Key`. Nenhum campo novo é obrigatório para o site. O aplicativo
deve gerar e reter uma chave aleatória estável por tentativa de compra; quando o
header é omitido o site continua compatível, mas não é possível garantir um
retry após uma resposta perdida porque a chave gerada pelo servidor não chega
ao cliente.

Resposta de checkout automático (200):

```json
{
  "type": "checkout",
  "orderNumber": "BR...",
  "redirectUrl": "https://www.mercadopago.com.br/...",
  "statusAccessToken": "noma_ord_..."
}
```

O aplicativo deve guardar `statusAccessToken` em armazenamento seguro do
dispositivo. O token não deve entrar em URLs, analytics, logs ou mensagens. Em
um retry com a mesma chave e os mesmos dados autoritativos, o MG devolve o mesmo
pedido e o mesmo token. Pedidos legados podem retornar a resposta sem
`statusAccessToken`; isso preserva o site, mas não habilita consulta pelo app.

Para preservar os retornos web do Mercado Pago sem voltar a usar o número como
credencial, o endpoint também grava o token em cookie HttpOnly, `SameSite=Lax`,
com `Secure` em HTTPS. Páginas web e o polling de conversão exigem esse cookie
nos pedidos novos. O token não é colocado nas URLs de retorno.

Resposta de compra assistida (200):

```json
{
  "type": "assisted_purchase",
  "reason": "high_value",
  "message": "Esta compra precisa de atendimento personalizado.",
  "assistance": {
    "channel": "whatsapp",
    "url": "https://wa.me/5511993595887?text=..."
  }
}
```

`reason` também pode ser `shipping_required`. A URL é validada no MG e usa o
mesmo número e a mesma mensagem do site. A decisão usa preço, variante,
quantidade e frete calculados no backend. Totais a partir de R$ 10.000,00 não
criam pedido nem preferência do Mercado Pago.

## Consulta de status

`GET /api/orders/{order}/status`

Headers:

```http
Authorization: Bearer noma_ord_...
```

O token não é aceito em query string. Tanto o checkout quanto a consulta exigem
HTTPS, exceto em
`http://localhost`, `127.0.0.1` ou `::1` durante `NODE_ENV=development`.

Resposta autorizada (200):

```json
{
  "orderNumber": "BR...",
  "status": "pending",
  "updatedAt": "2026-10-18T12:00:00.000Z"
}
```

Estados possíveis: `pending`, `processing`, `approved`, `rejected`,
`cancelled` e `refunded`. Eles são projeções diretas de `PaymentStatus`; a rota
somente lê o PostgreSQL. O webhook e a reconciliação autenticada existente com
o Mercado Pago continuam responsáveis por persistir atualizações.

Pedido inexistente, token ausente/incorreto, token de outro pedido e pedido
legado retornam a mesma resposta 404:

```json
{ "error": "order_not_found" }
```

Todas as respostas usam `Cache-Control: private, no-store`; a API limita
tentativas por IP e par IP/pedido. O limitador atual é por processo. Em uma
implantação com múltiplas instâncias, deve ser substituído por Redis/KV ou outro
armazenamento distribuído antes de considerar a função pronta para produção.

## Migração e pedidos antigos

A migração `20261018000000_order_status_credentials` adiciona duas colunas
nullable, um índice único e uma restrição de consistência. Não atualiza linhas
existentes. Por isso, pedidos antigos permanecem compatíveis com o site, mas não
podem ser consultados pelo novo endpoint. Não há recuperação por número público.

As páginas web legadas continuam aceitando pedidos antigos sem hash para não
quebrar retornos já emitidos pelo Mercado Pago. Não existe uma forma segura de
entregar retroativamente uma nova credencial a esses compradores sem outra
prova de identidade. Pedidos criados após a migração exigem o cookie HttpOnly
derivado do token também nas páginas web e no endpoint de conversão; o número
público isolado deixa de conceder acesso a esses pedidos.

Passos futuros:

1. Revisar o SQL e fazer backup no ambiente apropriado.
2. Configurar `ORDER_STATUS_TOKEN_SECRET` no backend.
3. Aplicar a migração pelo pipeline autorizado (não por esta implementação).
4. Gerar/publicar o Prisma Client junto com o código.
5. Validar checkout, retry, webhook e consulta em staging usando pagamentos de
   teste, sem cobranças reais.
6. Confirmar TLS e adotar rate limit distribuído se houver mais de uma instância.

Até esses passos serem concluídos, a Fase 2 não está pronta para produção.
