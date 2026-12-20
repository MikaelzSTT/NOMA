# Cliente PostgreSQL 18 do executor NOMA

O executor de produção usa exclusivamente:

```text
/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin/pg_dump
/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin/pg_restore
/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/lib/libpq.so.5
```

O cliente anterior continua instalado, mas não é usado pelo executor:
`/home/mikaelz/.local/share/noma-pg18-client-18.6`. O banco local de
desenvolvimento e seus clientes não foram alterados.

## Causa

O cliente anterior era PostgreSQL 18.6 compilado da fonte oficial com:

```text
--prefix=/tmp/noma-pg18-client.9RetCw/install
--without-icu --without-readline --without-zlib --without-ldap
```

O `config.status` registra `with_ssl=no`. Seu `libpq` não carregava OpenSSL e
`pg_dump` reproduzia `sslmode value "verify-full" invalid when SSL support is
not compiled in`. A versão 18.6, por si só, não garante que o cliente tenha
SSL compilado.

O novo cliente foi construído a partir do tarball PostgreSQL 18.6 publicado
pelos servidores oficiais, cujo SHA-256 conferido foi
`983ee554ec53dbeb9b70797bef9fcf4e67e117e7e48ca1463cc80b3ff8e8ff3f`, com
`--with-openssl --with-zlib --disable-rpath`. O OpenSSL usado é o OpenSSL 3
do sistema.

## Validações locais

As validações do executor exigem simultaneamente PostgreSQL 18.6 em ambos os
binários, `libpq.so.5` carregada pelo caminho dedicado, `PQsslAttribute(NULL,
"library") = OpenSSL`, `PGSSLMODE=verify-full`, `PGCHANNELBINDING=require` e
ausência da mensagem de cliente sem SSL. A validação ocorre antes de qualquer
backup ou execução do Prisma; uma falha interrompe o fluxo.

O executor continua definindo `PGSSLMODE=verify-full` e
`PGCHANNELBINDING=require`, além de `PGSSLROOTCERT=system` para usar as CAs
do sistema sem desabilitar a validação de certificado ou hostname. Não há
fallback para `/usr/bin/pg_dump`, para o cliente anterior ou para outra versão.

## Backup anterior

O arquivo abaixo foi encontrado durante a auditoria e não é backup válido:

```text
/home/mikaelz/.local/state/noma-production-migration/run.5HqHTb/noma-neondb-production.dump
```

Ele tem 0 bytes, é vazio e não possui estado de preflight associado. O
diretório foi preservado; uma nova execução deve criar um novo diretório de
estado e um novo arquivo.

## Retomada manual

Depois de confirmar independentemente o snapshot Neon e obter a connection
string diretamente do operador, o comando seguro é:

```bash
cd /home/mikaelz/MG
./scripts/migrate-neon-production-safe.sh
```

O script solicita a connection string em entrada oculta, executa o preflight e
cria/valida um novo backup antes de pedir a confirmação literal
`NOMA/production`. Esta etapa de correção não executou o executor completo nem
`prisma migrate deploy`.
