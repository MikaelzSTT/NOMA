import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import parseConnectionString from 'pg-connection-string';

const repoDir = path.resolve(process.argv[2] || process.cwd());
const mode = process.argv[3] || '';
const stateFile = path.resolve(process.argv[4] || '');
const backupFile = path.resolve(process.argv[5] || '');
const invokedAsScript = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const OFFICIAL_HOST = 'ep-dry-dream-aehzdsps.c-2.us-east-2.aws.neon.tech';
const EXPECTED_DATABASE = 'neondb';
const EXPECTED_SCHEMA = 'public';
const EXPECTED_ROLE = 'neondb_owner';
const EXPECTED_POSTGRES_MAJOR = '18';
const EXPECTED_PG_CLIENT_VERSION = '18.6';
const PRODUCTION_CLIENT_DIR = '/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin';
const TARGET_MIGRATIONS = [
  '20261018000000_order_status_credentials',
  '20261020000000_checkout_channel',
];
const CHECKOUT_DEFAULT_EXPRESSION = `$q$'WEB'::"CheckoutChannel"$q$`;
const LOCK_TIMEOUT_MS = 5000;
const STATEMENT_TIMEOUT_MS = 1800000;
const TLS_QUERY = `
      SELECT ssl, version
      FROM pg_stat_ssl
      WHERE pid = pg_backend_pid()
    `;

class TlsVerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TlsVerificationError';
  }
}

function fail(message) {
  process.stderr.write(`ERRO: ${message}\n`);
  process.exit(2);
}

function decoded(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function localMigrations() {
  const migrationsDir = path.join(repoDir, 'prisma', 'migrations');
  const names = fs.readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(migrationsDir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort();

  const checksums = new Map(names.map((name) => [name, sha256File(path.join(migrationsDir, name, 'migration.sql'))]));
  return { names, checksums };
}

function localMigrationLockChecksum() {
  return sha256File(path.join(repoDir, 'prisma', 'migrations', 'migration_lock.toml'));
}

function parseAndValidateConnection(connectionString) {
  if (!connectionString) fail('connection string ausente. Informe-a somente no terminal oculto.');

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    fail('connection string inválida ou não-URI.');
  }

  let tlsParameters;
  try {
    tlsParameters = validateTlsConnectionParameters(url);
  } catch (error) {
    if (error instanceof TlsVerificationError) fail(error.message);
    fail('parâmetros TLS inválidos.');
  }

  const protocol = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const database = decoded(url.pathname.replace(/^\//, ''));
  const role = decoded(url.username);

  if (protocol !== 'postgres:' && protocol !== 'postgresql:') fail('protocolo PostgreSQL obrigatório.');
  if (host !== OFFICIAL_HOST) fail('host não corresponde ao endpoint direto NOMA/production autorizado.');
  if (host.includes('pooler') || host.includes('localhost') || host.includes('closely') || host.includes('noma-dev')) {
    fail('endpoint recusado: pooler, localhost, Closely ou ambiente de desenvolvimento.');
  }
  if (url.port && url.port !== '5432') fail('porta recusada: esperado 5432.');
  if (database !== EXPECTED_DATABASE) fail('banco recusado: esperado neondb.');
  if (role !== EXPECTED_ROLE) fail('role recusada: esperado neondb_owner.');
  if (!url.password) fail('a connection string não contém senha.');
  if (url.searchParams.has('schema') && url.searchParams.get('schema') !== EXPECTED_SCHEMA) {
    fail('schema recusado: esperado public.');
  }

  return {
    url,
    host,
    port: url.port || '5432',
    database,
    role,
    sslmode: tlsParameters.sslmode,
    channelBinding: tlsParameters.channelBinding,
  };
}

function validateTlsConnectionParameters(input) {
  const url = input instanceof URL ? new URL(input.toString()) : new URL(input);
  const sslmodes = url.searchParams.getAll('sslmode').map((value) => value.toLowerCase());
  if (sslmodes.length !== 1 || !['require', 'verify-full'].includes(sslmodes[0])) {
    throw new TlsVerificationError('SSL obrigatório: use sslmode=require ou sslmode=verify-full.');
  }

  const sslValues = url.searchParams.getAll('ssl').map((value) => value.toLowerCase());
  if (sslValues.some((value) => !['true', '1'].includes(value))) {
    throw new TlsVerificationError('parâmetro ssl inseguro ou contraditório.');
  }
  if (url.searchParams.has('uselibpqcompat')) {
    throw new TlsVerificationError('uselibpqcompat não é permitido: a política TLS deve ser explícita.');
  }
  if (url.searchParams.has('sslrootcert')) {
    throw new TlsVerificationError('sslrootcert não é permitido na connection string; o executor usa as CAs do sistema.');
  }

  const channelBindings = url.searchParams.getAll('channel_binding').map((value) => value.toLowerCase());
  if (channelBindings.length !== 1 || channelBindings[0] !== 'require') {
    throw new TlsVerificationError('channel_binding inseguro ou contraditório; use channel_binding=require.');
  }

  return {
    url,
    sslmode: sslmodes[0],
    channelBinding: channelBindings[0] || null,
  };
}

function clientConfig(target, connectionString) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new TlsVerificationError('validação TLS global do Node está desabilitada; conexão recusada.');
  }

  let parsed;
  try {
    parsed = parseConnectionString(normalizeTlsConnectionString(connectionString));
  } catch {
    throw new TlsVerificationError('não foi possível preparar a configuração TLS.');
  }

  if (parsed.ssl === false || parsed.ssl === undefined || parsed.ssl === null) {
    throw new TlsVerificationError('a configuração efetiva do cliente não habilitou TLS.');
  }

  const ssl = parsed.ssl === true ? {} : { ...parsed.ssl };
  if (ssl.rejectUnauthorized === false) {
    throw new TlsVerificationError('validação de certificado TLS desabilitada; conexão recusada.');
  }
  ssl.rejectUnauthorized = true;
  ssl.servername = target.host;
  ssl.checkServerIdentity = tls.checkServerIdentity;

  return {
    host: target.host,
    port: Number(target.port),
    database: target.database,
    user: target.role,
    password: decoded(target.url.password),
    ssl,
    enableChannelBinding: parsed.channel_binding === 'require',
    connectionTimeoutMillis: 10000,
    query_timeout: 30000,
    statement_timeout: 30000,
    application_name: 'noma-production-migration-safe',
  };
}

function normalizeTlsConnectionString(connectionString) {
  const { url: normalizedUrl } = validateTlsConnectionParameters(connectionString);
  normalizedUrl.searchParams.set('sslmode', 'verify-full');
  return normalizedUrl.toString();
}

function childEnv(target, includeDatabaseUrl = false, connectionString = '') {
  const env = { ...process.env };
  for (const key of [
    'DATABASE_URL', 'DIRECT_URL', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
    'PGHOSTADDR', 'PGOPTIONS', 'PGPASSWORD', 'PGHOST', 'PGPORT', 'PGDATABASE',
    'PGUSER', 'PGSSLMODE', 'PGCHANNELBINDING', 'PGSSLROOTCERT',
    'NODE_TLS_REJECT_UNAUTHORIZED',
  ]) delete env[key];

  env.PGHOST = target.host;
  env.PGPORT = target.port;
  env.PGDATABASE = target.database;
  env.PGUSER = target.role;
  env.PGPASSWORD = decoded(target.url.password);
  env.PGSSLMODE = 'verify-full';
  env.PGCHANNELBINDING = 'require';
  env.PGSSLROOTCERT = 'system';
  env.PGAPPNAME = 'noma-production-migration-safe';
  env.PGCONNECT_TIMEOUT = '10';
  env.PGOPTIONS = `-c lock_timeout=${LOCK_TIMEOUT_MS} -c statement_timeout=${STATEMENT_TIMEOUT_MS}`;
  if (connectionString) {
    const { channelBinding } = validateTlsConnectionParameters(connectionString);
    if (channelBinding !== 'require') throw new TlsVerificationError('PGCHANNELBINDING=require é obrigatório.');
  }
  if (includeDatabaseUrl) env.DATABASE_URL = normalizeTlsConnectionString(connectionString);
  return env;
}

function pgDumpEnvironment(target, connectionString) {
  const env = childEnv(target, false, connectionString);
  if (env.PGSSLMODE !== 'verify-full' || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new TlsVerificationError('a configuração TLS do pg_dump não é verify-full.');
  }
  return env;
}

function prismaMigrateEnvironment(target, connectionString) {
  const env = childEnv(target, true, connectionString);
  if (env.PGSSLMODE !== 'verify-full'
    || new URL(env.DATABASE_URL).searchParams.get('sslmode') !== 'verify-full'
    || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new TlsVerificationError('a configuração TLS do Prisma migrate deploy não é verify-full.');
  }
  return env;
}

function securePath(filePath, expectedMode) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink()) fail(`arquivo de proteção é link simbólico: ${filePath}`);
  if ((stat.mode & 0o777) !== expectedMode) fs.chmodSync(filePath, expectedMode);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd || repoDir,
    env: options.env || process.env,
    stdio: options.stdio || 'inherit',
    encoding: options.encoding,
  });
  if (result.error) throw result.error;
  return result;
}

function clientRuntimeEnvironment(clientDir) {
  const env = { ...process.env, LD_LIBRARY_PATH: path.resolve(clientDir, '../lib') };
  delete env.LD_PRELOAD;
  delete env.LD_AUDIT;
  return env;
}

function commandOutput(command, args, env) {
  const result = run(command, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (result.error || result.status === null) {
    throw new TlsVerificationError('não foi possível inspecionar as bibliotecas do cliente PostgreSQL.');
  }
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function validateClientCapability({
  dumpVersion,
  restoreVersion,
  dumpLibraries,
  restoreLibraries,
  libpqLibraries,
  sslLibrary,
  sslProbeStatus,
  sslProbeOutput,
}) {
  const versionPattern = new RegExp(`PostgreSQL\\) ${EXPECTED_PG_CLIENT_VERSION.replace('.', '\\.')}(?:\\s|$)`);
  if (!versionPattern.test(dumpVersion) || !versionPattern.test(restoreVersion)) {
    throw new TlsVerificationError('cliente de backup incompatível: pg_dump e pg_restore PostgreSQL 18.6 são obrigatórios.');
  }

  for (const libraries of [dumpLibraries, restoreLibraries]) {
    if (!libraries.includes('libpq.so.5 => ') || libraries.includes('not found')) {
      throw new TlsVerificationError('cliente de backup recusado: pg_dump/pg_restore não carregam a libpq esperada.');
    }
  }
  if (!libpqLibraries.includes('libc.so.6') || libpqLibraries.includes('not found')) {
    throw new TlsVerificationError('cliente de backup recusado: libpq não foi carregado de forma verificável.');
  }
  if (sslLibrary !== 'OpenSSL') {
    throw new TlsVerificationError('cliente de backup recusado: libpq não expôs OpenSSL.');
  }
  if (sslProbeStatus === 0
    || /SSL support is not compiled in/i.test(sslProbeOutput)
    || /channel binding.*not supported|not supported.*channel binding/i.test(sslProbeOutput)) {
    throw new TlsVerificationError('cliente de backup recusado: SSL/TLS ou channel binding não estão disponíveis.');
  }
}

function requireClient(clientDir = PRODUCTION_CLIENT_DIR) {
  const pgDump = path.join(clientDir, 'pg_dump');
  const pgRestore = path.join(clientDir, 'pg_restore');
  if (!fs.existsSync(pgDump) || !fs.existsSync(pgRestore)) fail('pg_dump/pg_restore compatíveis não encontrados.');

  const env = clientRuntimeEnvironment(clientDir);
  const dumpText = commandOutput(pgDump, ['--version'], env);
  const restoreText = commandOutput(pgRestore, ['--version'], env);
  const dumpLibraries = commandOutput('/usr/bin/ldd', [pgDump], env);
  const restoreLibraries = commandOutput('/usr/bin/ldd', [pgRestore], env);
  const libpqPath = path.join(clientDir, '../lib/libpq.so.5');
  const libpqLibraries = commandOutput('/usr/bin/ldd', [libpqPath], env);
  const sslLibrary = commandOutput('/usr/bin/python3', ['-c', [
    'import ctypes, sys',
    'lib = ctypes.CDLL(sys.argv[1])',
    'lib.PQsslAttribute.restype = ctypes.c_char_p',
    'value = lib.PQsslAttribute(None, b"library")',
    'print(value.decode("ascii") if value else "NONE")',
  ].join('; '), path.resolve(libpqPath)], env).trim();
  const probeEnv = { ...env };
  for (const key of [
    'DATABASE_URL', 'DIRECT_URL', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE',
    'PGHOSTADDR', 'PGOPTIONS', 'PGPASSWORD', 'PGHOST', 'PGPORT', 'PGDATABASE',
    'PGUSER', 'PGAPPNAME', 'PGSSLMODE', 'PGCHANNELBINDING', 'PGSSLROOTCERT',
  ]) delete probeEnv[key];
  probeEnv.PGSSLMODE = 'verify-full';
  probeEnv.PGCHANNELBINDING = 'require';
  const sslProbe = run(pgDump, [
    '--schema-only',
    '--no-password',
    '--dbname=postgresql://noma_client_probe@127.0.0.1:1/postgres',
  ], {
    env: probeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (sslProbe.error || sslProbe.status === null) {
    throw new TlsVerificationError('não foi possível executar o probe local de SSL do cliente PostgreSQL.');
  }
  const sslProbeOutput = `${sslProbe.stdout || ''}${sslProbe.stderr || ''}`;
  validateClientCapability({
    dumpVersion: dumpText,
    restoreVersion: restoreText,
    dumpLibraries,
    restoreLibraries,
    libpqLibraries,
    sslLibrary,
    sslProbeStatus: sslProbe.status,
    sslProbeOutput,
  });
  return {
    pgDump,
    pgRestore,
    libpq: path.resolve(libpqPath),
    env,
    dumpVersion: dumpText.trim(),
    restoreVersion: restoreText.trim(),
    sslLibrary,
    channelBinding: 'require',
  };
}

function nodeTlsSocketState(client, expectedHost = client?.connectionParameters?.host) {
  const stream = client?.connection?.stream;
  if (!stream) return { available: false };

  const state = {
    available: true,
    tlsSocket: stream instanceof tls.TLSSocket,
  };
  if (typeof stream.encrypted === 'boolean') {
    state.encrypted = stream.encrypted;
  }
  if (typeof stream.authorized === 'boolean') {
    state.authorized = stream.authorized;
  }
  if (stream.authorizationError !== undefined) {
    state.authorizationError = stream.authorizationError;
  }
  if (typeof stream.servername === 'string' || stream.servername === null) {
    state.servername = stream.servername;
  }
  if (typeof stream.getProtocol === 'function') {
    try {
      state.protocol = stream.getProtocol();
    } catch {
      state.protocol = null;
    }
  }
  if (typeof stream.getPeerCertificate === 'function') {
    try {
      const certificate = stream.getPeerCertificate(true);
      const validFrom = certificate?.valid_from ? Date.parse(certificate.valid_from) : NaN;
      const validTo = certificate?.valid_to ? Date.parse(certificate.valid_to) : NaN;
      state.certificate = {
        present: Boolean(certificate && Object.keys(certificate).length > 0),
        valid: Number.isFinite(validFrom) && Number.isFinite(validTo)
          && validFrom <= Date.now() && Date.now() <= validTo,
        hostnameMatches: false,
      };
      if (state.certificate.present && typeof expectedHost === 'string') {
        state.certificate.hostnameMatches = !tls.checkServerIdentity(
          expectedHost,
          certificate,
        );
      }
    } catch {
      state.certificate = { present: false, valid: false, hostnameMatches: false };
    }
  }
  return state;
}

function validateTlsEvidence(result, socketState, expectedHost) {
  if (!result || !Array.isArray(result.rows) || result.rows.length !== 1) {
    throw new TlsVerificationError('a consulta de estado TLS retornou um resultado inválido.');
  }

  const row = result.rows[0];
  if (typeof row.ssl !== 'boolean') {
    throw new TlsVerificationError('a consulta de estado TLS retornou um resultado inválido.');
  }
  if (row.ssl === true && (typeof row.version !== 'string' || row.version.trim() === '')) {
    throw new TlsVerificationError('a consulta de estado TLS retornou um resultado contraditório.');
  }

  if (socketState?.tlsSocket !== true) {
    throw new TlsVerificationError('a conexão Node não é um TLSSocket.');
  }
  if (socketState.encrypted !== true) {
    throw new TlsVerificationError('o socket Node não está criptografado.');
  }
  if (socketState.authorized !== true || socketState.authorizationError) {
    throw new TlsVerificationError('o certificado TLS não foi autorizado pelo Node.');
  }
  if (socketState.certificate?.present !== true || socketState.certificate.valid !== true) {
    throw new TlsVerificationError('o certificado TLS está ausente ou fora da validade.');
  }
  if (!expectedHost || socketState.certificate.hostnameMatches !== true) {
    throw new TlsVerificationError('o hostname do certificado TLS não corresponde ao endpoint esperado.');
  }
  if (socketState.servername !== expectedHost) {
    throw new TlsVerificationError('o SNI TLS não corresponde ao endpoint esperado.');
  }
  if (typeof socketState.protocol !== 'string' || socketState.protocol.trim() === '') {
    throw new TlsVerificationError('o socket Node não comprovou um protocolo TLS.');
  }

  return {
    ssl: true,
    version: socketState.protocol,
    backendTls: row.ssl,
    backendTlsVersion: row.version || null,
    backendTlsContradictory: row.ssl !== true,
    socket: socketState,
  };
}

async function verifyTlsSession(client, expectedHost) {
  let result;
  try {
    result = await client.query(TLS_QUERY);
  } catch {
    throw new TlsVerificationError('não foi possível consultar o estado TLS na mesma sessão.');
  }
  return validateTlsEvidence(result, nodeTlsSocketState(client, expectedHost), expectedHost);
}

async function withReadOnlyClient(target, callback, connectionString) {
  let config;
  try {
    config = clientConfig(target, connectionString);
  } catch (error) {
    if (error instanceof TlsVerificationError) fail(error.message);
    throw error;
  }
  const client = new Client(config);

  let inTransaction = false;
  try {
    await client.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    inTransaction = true;
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);
    await client.query(`SET LOCAL statement_timeout = '30s'`);
    const lockSetting = await client.query('SHOW lock_timeout');
    const statementSetting = await client.query('SHOW statement_timeout');
    let tls;
    try {
      tls = await verifyTlsSession(client, target.host);
    } catch (error) {
      if (error instanceof TlsVerificationError) fail(error.message);
      throw error;
    }

    const result = await callback(client, {
      lockTimeout: lockSetting.rows[0].lock_timeout,
      statementTimeout: statementSetting.rows[0].statement_timeout,
      tls,
    });
    await client.query('ROLLBACK');
    inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) {
      try { await client.query('ROLLBACK'); } catch {}
    }
    if (error?.code === '57014' || error?.code === '55P03') {
      fail('preflight excedeu timeout de consulta ou lock; nenhuma migração foi executada.');
    }
    throw error;
  } finally {
    try { await client.end(); } catch {}
  }
}

async function collectAudit(target, connectionString) {
  const local = localMigrations();
  if (local.names.length !== 15) fail(`esperadas 15 migrações locais; encontradas ${local.names.length}.`);

  const preflight = await withReadOnlyClient(target, async (client, timeouts) => {
    const identity = await client.query(`
      SELECT current_database() AS database_name,
             current_schema() AS schema_name,
             current_user AS role_name,
             current_setting('server_version') AS server_version,
             inet_server_port() AS server_port
    `);
    const identityRow = identity.rows[0];
    if (identityRow.database_name !== EXPECTED_DATABASE
      || identityRow.schema_name !== EXPECTED_SCHEMA
      || identityRow.role_name !== EXPECTED_ROLE
      || String(identityRow.server_port) !== '5432'
      || !String(identityRow.server_version).startsWith(`${EXPECTED_POSTGRES_MAJOR}.`)) {
      fail('a identidade retornada pelo banco não corresponde ao destino esperado.');
    }

    const migrationResult = await client.query(`
      SELECT migration_name, checksum, started_at, finished_at, rolled_back_at
      FROM public."_prisma_migrations"
      ORDER BY started_at, migration_name
    `);
    const rows = migrationResult.rows;
    const byName = new Map(rows.map((row) => [row.migration_name, row]));
    const duplicateNames = rows.length - new Set(rows.map((row) => row.migration_name)).size;
    const unexpectedRemote = rows.map((row) => row.migration_name).filter((name) => !local.names.includes(name));
    const failedRows = rows.filter((row) => !row.finished_at || row.rolled_back_at);
    const checksumMismatches = rows
      .filter((row) => local.checksums.has(row.migration_name) && row.finished_at)
      .filter((row) => row.checksum !== local.checksums.get(row.migration_name))
      .map((row) => row.migration_name);
    const pending = TARGET_MIGRATIONS.filter((name) => !byName.has(name));
    const nonTargetPending = local.names.filter((name) => !byName.has(name) && !TARGET_MIGRATIONS.includes(name));
    if (duplicateNames || unexpectedRemote.length || failedRows.length || checksumMismatches.length || nonTargetPending.length
      || pending.length !== TARGET_MIGRATIONS.length || rows.length !== local.names.length - TARGET_MIGRATIONS.length) {
      fail('histórico Prisma, checksums ou conjunto de migrações pendentes não conferem.');
    }

    const conflicts = await client.query(`
      SELECT
        to_regclass('public."Order"') IS NULL AS order_table_missing,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public."Order"'::regclass AND attname IN ('orderStatusTokenHash', 'orderStatusTokenNonce', 'checkoutChannel') AND NOT attisdropped) AS target_columns_present,
        EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typname = 'CheckoutChannel') AS checkout_enum_present,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'Order_orderStatusTokenHash_key') AS target_index_present,
        EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public' AND r.relname = 'Order' AND c.conname = 'Order_orderStatusCredential_complete_check') AS target_check_present
    `);
    const conflict = conflicts.rows[0];
    if (conflict.order_table_missing || conflict.target_columns_present || conflict.checkout_enum_present || conflict.target_index_present || conflict.target_check_present) {
      fail('há divergência ou conflito de schema antes das migrações autorizadas.');
    }

    const blockers = await client.query(`
      WITH target_relations AS (
        SELECT c.oid
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN ('Order', '_prisma_migrations')
      )
      SELECT
        count(*) FILTER (WHERE l.pid <> pg_backend_pid())::int AS relation_lock_count,
        count(*) FILTER (WHERE l.pid <> pg_backend_pid() AND a.state = 'idle in transaction')::int AS idle_in_transaction_count
      FROM pg_locks l
      JOIN target_relations r ON r.oid = l.relation
      LEFT JOIN pg_stat_activity a ON a.pid = l.pid
    `);
    const blocker = blockers.rows[0];
    if (Number(blocker.relation_lock_count) !== 0 || Number(blocker.idle_in_transaction_count) !== 0) {
      fail('há lock ou transação potencialmente bloqueadora em Order/_prisma_migrations.');
    }

    const orders = await client.query(`
      SELECT count(*)::bigint AS order_count,
             coalesce(sum(quantity), 0)::numeric AS quantity_sum,
             coalesce(sum(total), 0)::numeric AS total_sum,
             max("createdAt") AS max_created_at,
             clock_timestamp() AS observed_at,
             md5(coalesce(string_agg("id" || ':' || status::text || ':' || "paymentStatus"::text, '|' ORDER BY "id"), '')) AS status_payment_hash
      FROM public."Order"
    `);
    const statusGroups = await client.query(`
      SELECT status::text AS status, "paymentStatus"::text AS payment_status, count(*)::bigint AS order_count
      FROM public."Order"
      GROUP BY status, "paymentStatus"
      ORDER BY status::text, "paymentStatus"::text
    `);

    return {
      identity: {
        host: target.host,
        database: identityRow.database_name,
        schema: identityRow.schema_name,
        role: identityRow.role_name,
        serverVersion: identityRow.server_version,
        port: Number(identityRow.server_port),
        tls: true,
        tlsVersion: timeouts.tls.version,
        tlsSocket: timeouts.tls.socket,
      },
      timeouts,
      migrations: {
        localCount: local.names.length,
        remoteCount: rows.length,
        pending,
        applied: rows.filter((row) => row.finished_at).map((row) => ({
          name: row.migration_name,
          checksum: row.checksum,
          finishedAt: row.finished_at,
        })),
        localChecksums: Object.fromEntries(local.checksums),
        migrationLockChecksum: localMigrationLockChecksum(),
      },
      orders: {
        count: Number(orders.rows[0].order_count),
        quantitySum: String(orders.rows[0].quantity_sum),
        totalSum: String(orders.rows[0].total_sum),
        maxCreatedAt: orders.rows[0].max_created_at,
        observedAt: orders.rows[0].observed_at,
        statusPaymentHash: orders.rows[0].status_payment_hash,
        groups: statusGroups.rows.map((row) => ({
          status: row.status,
          paymentStatus: row.payment_status,
          orderCount: Number(row.order_count),
        })),
      },
      schemaConflicts: false,
      blockers: { relationLockCount: 0, idleInTransactionCount: 0 },
    };
  }, connectionString);
  return preflight;
}

function runBackup(target, client, audit, connectionString) {
  if (!backupFile || !stateFile) fail('caminhos de backup/estado ausentes.');
  const backupDir = path.dirname(backupFile);
  securePath(backupDir, 0o700);
  const relativeBackupDir = path.relative(repoDir, backupDir);
  if (!relativeBackupDir || (!relativeBackupDir.startsWith('..') && !path.isAbsolute(relativeBackupDir))) {
    fail('backup recusado: o diretório não pode estar dentro do repositório.');
  }
  if (fs.existsSync(backupFile)) fail('arquivo de backup já existe; não será sobrescrito.');
  const backupEnv = {
    ...pgDumpEnvironment(target, connectionString),
    LD_LIBRARY_PATH: path.resolve(path.dirname(client.pgDump), '../lib'),
  };

  const dump = run(client.pgDump, [
    '--format=custom',
    '--file', backupFile,
    '--no-password',
  ], { cwd: repoDir, env: backupEnv, stdio: 'inherit' });
  if (dump.status !== 0) fail('pg_dump falhou; Prisma não será executado.');
  securePath(backupFile, 0o600);
  const stat = fs.statSync(backupFile);
  if (!stat.isFile() || stat.size <= 0) fail('backup vazio ou inválido.');

  const list = run(client.pgRestore, ['--list', '--no-password', backupFile], {
    cwd: repoDir,
    env: backupEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  if (list.status !== 0) fail('pg_restore --list falhou; Prisma não será executado.');
  const listText = list.stdout || '';
  if (!listText.includes('_prisma_migrations') || !listText.includes('Order')) {
    fail('backup validado, mas não contém as estruturas esperadas.');
  }

  const backup = {
    file: backupFile,
    sizeBytes: stat.size,
    sha256: sha256File(backupFile),
    pgDumpPath: client.pgDump,
    pgRestorePath: client.pgRestore,
    libpqPath: client.libpq,
    pgDumpVersion: client.dumpVersion,
    pgRestoreVersion: client.restoreVersion,
    sslLibrary: client.sslLibrary,
    channelBinding: client.channelBinding,
    restoreListValidated: true,
  };
  fs.writeFileSync(stateFile, JSON.stringify({ ...audit, backup }, null, 2), { mode: 0o600, flag: 'wx' });
  securePath(stateFile, 0o600);
  return backup;
}

function validateBackupFromState() {
  if (!stateFile || !fs.existsSync(stateFile)) fail('estado seguro do preflight ausente.');
  securePath(stateFile, 0o600);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  if (!state.backup?.file || !fs.existsSync(state.backup.file)) fail('backup atualizado ausente.');
  securePath(state.backup.file, 0o600);
  if (sha256File(state.backup.file) !== state.backup.sha256) fail('SHA-256 do backup mudou; escrita bloqueada.');
  return state;
}

async function verifyPostMigration(target, state, connectionString) {
  return withReadOnlyClient(target, async (client, timeouts) => {
    const local = localMigrations();
    const migrationResult = await client.query(`
      SELECT migration_name, checksum, finished_at, rolled_back_at
      FROM public."_prisma_migrations"
      ORDER BY started_at, migration_name
    `);
    const rows = migrationResult.rows;
    const failed = rows.filter((row) => !row.finished_at || row.rolled_back_at);
    const names = new Set(rows.map((row) => row.migration_name));
    const expectedAll = [...local.names];
    const checksumMismatches = rows
      .filter((row) => local.checksums.has(row.migration_name))
      .filter((row) => row.checksum !== local.checksums.get(row.migration_name))
      .map((row) => row.migration_name);
    const allApplied = rows.length === expectedAll.length
      && expectedAll.every((name) => names.has(name))
      && failed.length === 0
      && checksumMismatches.length === 0;
    const targetTimes = Object.fromEntries(TARGET_MIGRATIONS.map((name) => [name, rows.find((row) => row.migration_name === name)?.finished_at || null]));
    if (!allApplied || Object.values(targetTimes).some((value) => !value)) fail('histórico Prisma posterior não contém 15 migrações concluídas.');

    const schema = await client.query(`
      SELECT
        EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typname = 'CheckoutChannel' AND EXISTS (SELECT 1 FROM pg_enum e WHERE e.enumtypid = t.oid AND e.enumlabel = 'WEB') AND EXISTS (SELECT 1 FROM pg_enum e WHERE e.enumtypid = t.oid AND e.enumlabel = 'MOBILE')) AS checkout_enum_ok,
        EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = 'public."Order"'::regclass AND a.attname = 'checkoutChannel' AND NOT a.attisdropped AND a.attnotnull AND a.atttypid = 'public."CheckoutChannel"'::regtype) AS checkout_column_ok,
        EXISTS (SELECT 1 FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum WHERE d.adrelid = 'public."Order"'::regclass AND a.attname = 'checkoutChannel' AND pg_get_expr(d.adbin, d.adrelid) = ${CHECKOUT_DEFAULT_EXPRESSION}) AS checkout_default_ok,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public."Order"'::regclass AND attname = 'orderStatusTokenHash' AND NOT attisdropped) AS hash_column_ok,
        EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public."Order"'::regclass AND attname = 'orderStatusTokenNonce' AND NOT attisdropped) AS nonce_column_ok,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'Order_orderStatusTokenHash_key' AND c.relkind = 'i') AS index_ok,
        EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE n.nspname = 'public' AND r.relname = 'Order' AND c.conname = 'Order_orderStatusCredential_complete_check') AS check_ok
    `);
    const schemaRow = schema.rows[0];
    if (!schemaRow.checkout_enum_ok || !schemaRow.checkout_column_ok || !schemaRow.checkout_default_ok
      || !schemaRow.hash_column_ok || !schemaRow.nonce_column_ok || !schemaRow.index_ok || !schemaRow.check_ok) {
      fail('verificação posterior do schema falhou.');
    }

    const orders = await client.query(`
      SELECT count(*)::bigint AS order_count,
             coalesce(sum(quantity), 0)::numeric AS quantity_sum,
             coalesce(sum(total), 0)::numeric AS total_sum,
             count(*) FILTER (WHERE "createdAt" <= $1 AND "checkoutChannel" = 'WEB')::bigint AS prior_web_count,
             count(*) FILTER (WHERE "createdAt" <= $1 AND "checkoutChannel" <> 'WEB')::bigint AS prior_non_web_count,
             md5(coalesce(string_agg("id" || ':' || status::text || ':' || "paymentStatus"::text, '|' ORDER BY "id") FILTER (WHERE "createdAt" <= $1), '')) AS status_payment_hash
      FROM public."Order"
    `, [state.orders.observedAt]);
    const orderRow = orders.rows[0];
    const postCount = Number(orderRow.order_count);
    const baselineCount = Number(state.orders.count);
    const priorNonWeb = Number(orderRow.prior_non_web_count);
    const statusPaymentUnchanged = orderRow.status_payment_hash === state.orders.statusPaymentHash;
    const quantityPreserved = String(orderRow.quantity_sum) === String(state.orders.quantitySum);
    if (postCount < baselineCount || priorNonWeb !== 0 || !quantityPreserved) fail('integridade dos pedidos anteriores não foi preservada.');

    const result = {
      migrations: { count: rows.length, failedCount: failed.length, checksumMismatches, targetFinishedAt: targetTimes },
      schema: {
        checkoutEnum: 'WEB/MOBILE',
        checkoutChannelNotNullDefaultWeb: true,
        orderStatusTokenHash: true,
        orderStatusTokenNonce: true,
        orderStatusTokenHashUniqueIndex: true,
        orderStatusCredentialCheck: true,
      },
      orders: {
        baselineCount,
        postCount,
        delta: postCount - baselineCount,
        baselineQuantitySum: state.orders.quantitySum,
        postQuantitySum: String(orderRow.quantity_sum),
        quantityPreserved,
        priorOrdersClassifiedWeb: Number(orderRow.prior_web_count),
        priorOrdersNotWeb: priorNonWeb,
        statusPaymentHashUnchanged: statusPaymentUnchanged,
        note: statusPaymentUnchanged ? 'nenhuma alteração observada nos status/status de pagamento dos pedidos anteriores' : 'diferença observada; pode refletir concorrência legítima e não é atribuída automaticamente à migração',
      },
      timeouts,
    };
    return result;
  }, connectionString);
}

async function main(connectionString) {
  if (!['preflight', 'execute', 'verify-tls'].includes(mode)) fail('modo inválido.');
  if (!fs.existsSync(repoDir) || !fs.existsSync(path.join(repoDir, 'prisma.config.ts'))) fail('repositório NOMA inválido.');
  const target = parseAndValidateConnection(connectionString);

  if (mode === 'verify-tls') {
    const tls = await withReadOnlyClient(target, async (_client, timeouts) => timeouts.tls, connectionString);
    process.stdout.write(`TLS=OK\n`);
    process.stdout.write(`TLS_SOCKET=${tls.socket.tlsSocket ? 'TLSSocket' : 'NAO'}\n`);
    process.stdout.write(`TLS_ENCRYPTED=${tls.socket.encrypted ? 'SIM' : 'NAO'}\n`);
    process.stdout.write(`TLS_AUTHORIZED=${tls.socket.authorized ? 'SIM' : 'NAO'}\n`);
    process.stdout.write(`TLS_CERTIFICATE=${tls.socket.certificate?.valid ? 'VALIDO' : 'INVALIDO'}\n`);
    process.stdout.write(`TLS_HOSTNAME=${tls.socket.certificate?.hostnameMatches ? 'OK' : 'DIVERGENTE'}\n`);
    process.stdout.write(`TLS_PROTOCOL=${tls.version}\n`);
    process.stdout.write(`TLS_BACKEND_PG_STAT_SSL=${tls.backendTls ? 'SIM' : 'NAO'}\n`);
    return;
  }

  const pgClient = requireClient(PRODUCTION_CLIENT_DIR);

  if (mode === 'preflight') {
    const audit = await collectAudit(target, connectionString);
    const backup = runBackup(target, pgClient, audit, connectionString);
    process.stdout.write(`IDENTITY=${audit.identity.host}|${audit.identity.database}|${audit.identity.schema}|${audit.identity.role}\n`);
    process.stdout.write(`POSTGRES_VERSION=${audit.identity.serverVersion}\n`);
    process.stdout.write(`MIGRATIONS_LOCAL=${audit.migrations.localCount}\n`);
    process.stdout.write(`MIGRATIONS_PENDING=${audit.migrations.pending.join(',')}\n`);
    process.stdout.write(`LOCK_TIMEOUT=${audit.timeouts.lockTimeout}\n`);
    process.stdout.write(`PG_DUMP=${pgClient.pgDump}\n`);
    process.stdout.write(`PG_RESTORE=${pgClient.pgRestore}\n`);
    process.stdout.write(`LIBPQ=${pgClient.libpq}\n`);
    process.stdout.write(`PG_CLIENT_VERSION=18.6\n`);
    process.stdout.write(`PG_CLIENT_SSL=${pgClient.sslLibrary}\n`);
    process.stdout.write(`PG_CLIENT_CHANNEL_BINDING=${pgClient.channelBinding}\n`);
    process.stdout.write(`BACKUP_SIZE_BYTES=${backup.sizeBytes}\n`);
    process.stdout.write(`BACKUP_SHA256=${backup.sha256}\n`);
    process.stdout.write('BACKUP_RESTORE_LIST=OK\n');
    process.stdout.write('VERCEL_DATABASE_URL_IDENTITY=NAO_COMPROVADA\n');
    return;
  }

  const state = validateBackupFromState();
  const audit = await collectAudit(target, connectionString);
  if (audit.migrations.pending.length !== TARGET_MIGRATIONS.length) fail('as duas migrações autorizadas não estão mais pendentes; escrita bloqueada.');
  const prismaEnv = prismaMigrateEnvironment(target, connectionString);
  process.stdout.write('PRISMA_ADVISORY_LOCK=preservado; nenhum lock customizado será adquirido\n');
  process.stdout.write(`PGOPTIONS_LOCK_TIMEOUT=${prismaEnv.PGOPTIONS}\n`);
  process.stdout.write('PRISMA_MIGRATE_DEPLOY_TENTATIVA=1\n');
  const prisma = run(path.join(repoDir, 'node_modules', '.bin', 'prisma'), ['migrate', 'deploy'], {
    cwd: repoDir,
    env: prismaEnv,
    stdio: 'inherit',
  });
  if (prisma.error) fail('não foi possível iniciar Prisma migrate deploy; não haverá nova tentativa.');
  const post = await verifyPostMigration(target, state, connectionString);
  process.stdout.write(`PRISMA_EXIT_CODE=${prisma.status}\n`);
  process.stdout.write(`POST_MIGRATION_COUNT=${post.migrations.count}\n`);
  process.stdout.write(`POST_MIGRATION_FAILED=${post.migrations.failedCount}\n`);
  process.stdout.write(`ORDER_COUNT_BASELINE=${post.orders.baselineCount}\n`);
  process.stdout.write(`ORDER_COUNT_POST=${post.orders.postCount}\n`);
  process.stdout.write(`PRIOR_ORDERS_WEB=${post.orders.priorOrdersClassifiedWeb}\n`);
  process.stdout.write(`PRIOR_ORDERS_NOT_WEB=${post.orders.priorOrdersNotWeb}\n`);
  process.stdout.write(`STATUS_PAYMENT_HASH_UNCHANGED=${post.orders.statusPaymentHashUnchanged ? 'SIM' : 'NAO'}\n`);
  if (prisma.status !== 0) process.exitCode = prisma.status || 1;
}

if (invokedAsScript) {
  const connectionString = fs.readFileSync(0, 'utf8').split(/\r?\n/, 1)[0];
  main(connectionString).catch((error) => {
    const sqlState = error && typeof error === 'object' && 'code' in error
      && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
      ? error.code
      : null;
    fail(sqlState
      ? `falha inesperada na verificação local (SQLSTATE ${sqlState}); detalhes da conexão não serão exibidos.`
      : 'falha inesperada; detalhes da conexão não serão exibidos.');
  });
}

export {
  TLS_QUERY,
  TlsVerificationError,
  clientConfig,
  CHECKOUT_DEFAULT_EXPRESSION,
  normalizeTlsConnectionString,
  nodeTlsSocketState,
  pgDumpEnvironment,
  prismaMigrateEnvironment,
  validateTlsConnectionParameters,
  validateTlsEvidence,
  verifyTlsSession,
  requireClient,
  validateClientCapability,
};
