# Mercado Pago: reconciliação e rotação — procedimento bloqueado

Este documento é um runbook para uma execução futura autorizada. Não foi
executado durante a correção local e não autoriza deploy, alteração de banco,
reenvio de Webhook ou chamada comercial.

## Reconciliação do pedido histórico

1. Confirmar independentemente o `Order`, sua `externalReference`, subtotal,
   frete, total, moeda, `mercadoPagoPreferenceId` e estado atual.
2. Fazer somente o GET autenticado do Payment ID informado pelo operador. Não
   usar `status` da URL de retorno, `external_reference` recebido do navegador,
   `total_paid_amount` isolado ou taxa líquida como prova.
3. Conferir `approved`, `currency_id=BRL`, ID retornado igual ao solicitado,
   referência externa exata, `collector_id` esperado, ambiente, composição de
   subtotal + frete e ausência de desconto/excedente não suportados.
4. Se o Payment fornecer `preference_id`, exigir igualdade com a preferência
   persistida. Se não fornecer, manter as validações de referência e vendedor;
   não inventar uma associação com outra preferência.
5. Obter autorização explícita, por escrito, para aquele par exato de pedido e
   Payment ID. A autorização deve dizer que a operação pode marcar o pedido como
   pago e gerar o evento de compra confirmado.
6. Encerrar o gateway/túnel público, executar uma única aplicação atômica e
   registrar o resultado. Se qualquer leitura mudar, parar e repetir a análise;
   não forçar estado.

Até o passo 5, o único resultado permitido é inspeção sem escrita. O caso
`184539127540` permanece pendente até essa autorização; este projeto não o
atualizou.

## Compatibilidade de rotas

- `/api/checkout/mercado-pago` continua sendo a rota WEB histórica.
- `/api/web/checkout/mercado-pago` usa o mesmo contrato e o mesmo canal WEB.
- `/api/mobile/checkout/mercado-pago` permanece desativada enquanto
  `MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED` não for explicitamente `true`.
- A ponte `/mercado-pago/retorno` é neutra; retorno do navegador nunca confirma
  pagamento. A confirmação depende do GET autenticado e das mesmas proteções do
  Webhook.

## Rotação coordenada sem interromper a loja

Tratar o Access Token do Mercado Pago e a senha do Neon como potencialmente
expostos. Não copiar valores para issues, logs, commits, comandos ou este
documento.

1. Preparar janela, responsáveis, rollback e monitoramento. Antes da troca,
   confirmar que checkout, Webhook assinado e conexões atuais estão saudáveis.
2. Criar/obter o novo Access Token na aplicação e vendedor corretos. Validar
   apenas em ambiente isolado ou por GET de leitura autorizado; nunca fazer
   pagamento de teste comercial. Configurar o novo segredo no mecanismo de
   segredos, sem imprimir o valor.
3. Fazer a troca coordenada do token e do segredo de Webhook, mantendo a
   validação de assinatura ativa. Se o Mercado Pago permitir janela de
   coexistência, manter o antigo somente até confirmar Webhooks e checkout com
   o novo; depois revogar o antigo. Se não permitir coexistência, trocar o
   consumidor e o segredo na mesma janela curta e monitorar falhas 401/503.
4. Para o Neon, preferir uma credencial/role nova com os mesmos privilégios
   mínimos. Atualizar a conexão da aplicação de forma gradual, testar leitura e
   escrita normal sem executar migração, e só então revogar a senha antiga.
   Conexões já abertas devem ser drenadas de forma controlada; não matar o banco
   nem alterar o schema.
5. Confirmar métricas de checkout, Webhook, erros de autenticação, latência e
   conexão por uma janela definida. Revogar credenciais antigas, invalidar
   cópias temporárias e registrar apenas identificadores não secretos.

Essa rotação exige uma mudança operacional posterior nas variáveis do ambiente;
nenhuma variável da Vercel ou credencial foi alterada nesta tarefa.
