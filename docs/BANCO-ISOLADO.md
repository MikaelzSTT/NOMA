# PostgreSQL isolado para o backend comercial da NOMA

Este documento descreve o ambiente local preparado nas fases anteriores. Na
auditoria de 19 de outubro de 2026, o cluster estava ativo, com as 14 migracoes
aplicadas, dois fornecedores e dois produtos sinteticos e nenhum pedido. A
Fase 4A executou apenas consultas de identidade, contagem e status; nao aplicou
migracao, seed nem qualquer outra escrita.

## Inventario e decisao

- Node.js 20 e npm estao disponiveis; o Prisma CLI 7.9.1 esta instalado apenas
  no projeto em `node_modules/.bin/prisma`.
- O cliente e o servidor PostgreSQL 14.22 estao instalados. `psql`, `createdb`,
  `pg_dump` e `pg_restore` estao no `PATH`; `postgres`, `initdb` e `pg_ctl`
  ficam no diretorio informado por `pg_config --bindir`.
- O cluster PostgreSQL do sistema esta ativo na porta 5432. Ele nao foi
  acessado e nao deve ser usado nestes testes.
- Docker, Docker Compose, Podman e Podman Compose nao estao disponiveis.
- O `docker-compose.yml` existente usa a porta 5432 e outro volume/nome de
  banco. Alem de Docker estar ausente, esse arquivo conflita com o cluster do
  sistema e nao faz parte deste procedimento.

O caminho escolhido e um segundo cluster PostgreSQL 14 pertencente ao usuario
do projeto. Ele e independente do servico do sistema:

| Item | Ambiente isolado |
| --- | --- |
| Marcador | `noma-isolated-development-v1` |
| Bind | `127.0.0.1` somente |
| Porta | `55432` |
| Banco | `noma_commercial_dev` |
| Role | `noma_dev` |
| Dados | `.runtime/noma-dev-db/postgres-14` (ignorado pelo Git) |
| Socket | `.runtime/noma-dev-db/socket` (ignorado pelo Git) |
| Nome interno do cluster | `noma-commercial-dev` |

Os scripts recusam qualquer alteracao nesses identificadores. Antes de
executar Prisma, seed ou a aplicacao, eles consultam somente o destino local e
confirmam nome do cluster, banco, porta, endereco, diretorio de dados e o
identificador fisico retornado pelo arquivo de controle e pelo servidor. O seed
repete a validacao de identidade antes de abrir sua transacao. A `DATABASE_URL`
e montada em memoria e nunca e lida da configuracao atual do projeto.

## Prisma atual

O schema usa o provider PostgreSQL e o Prisma Client gerado em
`generated/prisma`. `prisma.config.ts` le `DATABASE_URL`; o backend tambem a usa
por meio de `@prisma/adapter-pg`. Existe uma `DATABASE_URL` no `.env` atual,
mas seu valor nao foi exibido nem reutilizado. A configuracao generica atual
nao distingue producao de desenvolvimento, portanto nao use diretamente
`npm run db:migrate`, `npm run db:deploy`, `npm run db:studio` ou `npm run seed`
neste trabalho.

Pela ordem lexica, ha 14 migracoes. Em um banco vazio, `migrate deploy` aplica
toda a cadeia, inclusive:

1. `20260904000000_supplier_shipping_engine`, que cria as estrategias e
   cotacoes de frete;
2. as migracoes posteriores de variantes e compra assistida;
3. por ultimo, `20261018000000_order_status_credentials` (Fase 2), que adiciona
   hash, nonce, indice unico e a restricao de consistencia do token.

Para este banco vazio, usar `migrate deploy`, nao `migrate dev`: assim nao ha
shadow database nem geracao implicita de nova migracao. A Fase 2 nao faz
backfill de pedidos, e o seed isolado nao cria pedidos.

## Arquivos preparados

- `config/dev-db.example`: valores publicos fixos e placeholders de segredos.
- `scripts/dev-db/common.sh`: allowlist, montagem da URL e verificacao da
  identidade do destino.
- `scripts/dev-db/init.sh`, `start.sh`, `stop.sh` e `status.sh`: ciclo de vida do
  cluster proprio.
- `scripts/dev-db/migrate-status.sh` e `migrate.sh`: inspecao e aplicacao
  explicitamente confirmada das migracoes.
- `scripts/dev-db/seed.sh` e `prisma/seed.dev.ts`: carga idempotente, somente
  sintetica, protegida por uma segunda validacao em TypeScript.
- `scripts/dev-db/with-db.sh`: executa um comando filho com a URL isolada.
- `fixtures/noma-dev-catalog.json`: contrato deterministico compartilhavel com
  o NOMAPP; contem apenas IDs e dados sinteticos.

O wrapper tambem define como vazias as credenciais de Mercado Pago, Vercel
Blob e fornecedores. Como variaveis do processo tem precedencia sobre arquivos
`.env` no Next.js 16.3.2, chamadas comerciais externas permanecem
desabilitadas. A Fase 4A adicionou uma allowlist separada, inerte e opt-in para
credenciais exclusivamente de teste. O launcher sem argumentos preserva o
comportamento seguro original. Consulte `docs/MERCADO-PAGO-TESTES.md`; nao use
credenciais atuais nem ative o modo de teste sem autorizacao da Fase 4B.

## Procedimento de bootstrap (historico; nao repetir sem autorizacao)

### 1. Criar a configuracao local

```bash
cd /home/mikaelz/MG
install -m 600 config/dev-db.example config/dev-db.local
db_secret="$(openssl rand -hex 32)"
status_secret="$(openssl rand -hex 32)"
sed -i "s/^NOMA_DEV_DB_PASSWORD=.*/NOMA_DEV_DB_PASSWORD=$db_secret/" config/dev-db.local
sed -i "s/^NOMA_DEV_ORDER_STATUS_TOKEN_SECRET=.*/NOMA_DEV_ORDER_STATUS_TOKEN_SECRET=$status_secret/" config/dev-db.local
unset db_secret status_secret
```

Depois, confirme que os dois placeholders foram substituidos. O arquivo local
e ignorado pelo Git. Nao copie valores do `.env` atual.

### 2. Criar o cluster e o banco vazios

```bash
scripts/dev-db/init.sh
scripts/dev-db/start.sh
scripts/dev-db/status.sh
```

`init.sh` cria somente o cluster local, a role administradora local e o banco
vazio; ele termina com o cluster parado. Nao aplica schema ou seed.

### 3. Revisar e aplicar as migracoes

Com o cluster iniciado:

```bash
scripts/dev-db/migrate-status.sh
NOMA_CONFIRM_MIGRATIONS=noma_commercial_dev scripts/dev-db/migrate.sh --apply
scripts/dev-db/migrate-status.sh
```

O primeiro status deve listar as 14 migracoes pendentes. O segundo deve
confirmar que a cadeia inteira, incluindo a Fase 2, foi aplicada. Nenhum desses
scripts aceita URL, host, porta ou banco pela linha de comando.

### 4. Inserir somente dados sinteticos

```bash
NOMA_CONFIRM_SEED=noma_commercial_dev scripts/dev-db/seed.sh --apply
```

A carga cria dois fornecedores e dois produtos idempotentes:

- `dev-poltrona-frete-table`, com estrategia `TABLE` e tabela regional local;
- `dev-mesa-frete-fixed`, com estrategia `FIXED`, frete de R$ 149,90 e prazo
  de 7 a 12 dias.

Nao sao criados clientes, enderecos, pedidos, pagamentos, tokens de fornecedor
ou referencias a registros atuais.

### 5. Executar o MG apontando explicitamente para o banco isolado

```bash
scripts/dev-db/serve-app.sh
```

Esse launcher usa exclusivamente `127.0.0.1:3001`, uma copia de runtime e um
ambiente de processo sanitizado. Use `scripts/dev-db/with-db.sh` para outro
comando que realmente precise do banco. Testes unitarios comuns continuam
independentes: o Vitest esta com `envDir: false` e usa mocks/fixtures em
memoria.

### 6. Integracao futura do NOMAPP

O NOMAPP nao foi alterado. Na etapa autorizada, ele deve apontar sua base URL
para esta instancia local do MG e obter os produtos em
`/api/catalog/products?market=BR&selection=all&page=1&pageSize=24`. Os IDs de
oferta retornados pela API sao os mesmos `offerId` do manifesto
`fixtures/noma-dev-catalog.json`; detalhe, frete e checkout devem reutilizar
esses IDs, sem misturar IDs copiados de outro ambiente.

Em emulador/dispositivo, o endereco do host pode diferir de `127.0.0.1`; ajuste
somente a base URL do cliente na futura etapa do NOMAPP. Banco, IDs e backend
continuam sendo os deste ambiente isolado.

### 7. Interromper

Encerre o Next.js com `Ctrl+C` e execute:

```bash
scripts/dev-db/stop.sh
scripts/dev-db/status.sh
```

Nao foi criado script de destruicao. Remover o cluster ou recriar o banco e uma
acao destrutiva e deve receber autorizacao especifica.

## Estado atual e criterios antes da proxima autorizacao

- O cluster, o banco, as migracoes e o seed sintetico ja estao presentes e
  foram validados sem escrita. Nao os recrie nem reaplique nesta etapa.
- A porta 55432 pertence ao cluster isolado; o backend isolado usa 3001 e a
  instancia original continua em 3000.
- Obter e conferir as credenciais exclusivas de teste conforme
  `docs/MERCADO-PAGO-TESTES.md`. O prefixo do token nao diferencia teste de
  producao; ate a autorizacao da Fase 4B, Mercado Pago permanece desabilitado.
- Docker/Compose so sao requisitos se a equipe preferir trocar o caminho
  nativo por conteiner; nao sao necessarios para o ambiente atual.
