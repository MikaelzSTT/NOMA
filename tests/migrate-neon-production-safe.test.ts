import tls from 'node:tls';
import { describe, expect, it, vi } from 'vitest';

// The helper is intentionally exercised without importing the executor as a
// process: importing it must not read stdin, connect, back up, or run Prisma.
import {
  TLS_QUERY,
  TlsVerificationError,
  CHECKOUT_DEFAULT_EXPRESSION,
  clientConfig,
  normalizeTlsConnectionString,
  nodeTlsSocketState,
  pgDumpEnvironment,
  prismaMigrateEnvironment,
  requireClient,
  validateClientCapability,
  validateTlsEvidence,
  validateTlsConnectionParameters,
  verifyTlsSession,
} from '../scripts/migrate-neon-production-safe.mjs';

const target = {
  url: new URL('postgresql://neondb_owner:secret@example.test:5432/neondb?sslmode=require&channel_binding=require'),
  host: 'example.test',
  port: '5432',
  database: 'neondb',
  role: 'neondb_owner',
  sslmode: 'verify-full',
};

function fakeTlsSocket(overrides: Record<string, unknown> = {}) {
  const stream = Object.create(tls.TLSSocket.prototype) as tls.TLSSocket & Record<string, unknown>;
  Object.assign(stream, {
    encrypted: true,
    authorized: true,
    authorizationError: null,
    servername: 'example.test',
    getProtocol: () => 'TLSv1.3',
    getPeerCertificate: () => ({
      subjectaltname: 'DNS:example.test',
      valid_from: 'Jan 01 00:00:00 2020 GMT',
      valid_to: 'Jan 01 00:00:00 2099 GMT',
      issuer: { CN: 'test-ca' },
      fingerprint256: 'test-fingerprint',
    }),
    ...overrides,
  });
  return stream;
}

function activeClient(socket = fakeTlsSocket()) {
  return {
    connectionParameters: { host: 'example.test' },
    connection: { stream: socket },
    query: vi.fn().mockResolvedValue({ rows: [{ ssl: true, version: 'TLSv1.3' }] }),
  };
}

describe('comprovação TLS do executor seguro', () => {
  it('comprova TLS válido pelo TLSSocket, certificado, hostname e protocolo', async () => {
    const client = activeClient();

    const evidence = await verifyTlsSession(client, target.host);

    expect(client.query).toHaveBeenCalledWith(TLS_QUERY);
    expect(evidence).toMatchObject({
      ssl: true,
      version: 'TLSv1.3',
      backendTls: true,
      backendTlsVersion: 'TLSv1.3',
      backendTlsContradictory: false,
      socket: {
        available: true,
        tlsSocket: true,
        encrypted: true,
        authorized: true,
        protocol: 'TLSv1.3',
        servername: 'example.test',
        certificate: { present: true, valid: true, hostnameMatches: true },
      },
    });
  });

  it('não trata um socket TCP sem TLS como conexão segura', () => {
    expect(() => validateTlsEvidence(
      { rows: [{ ssl: false, version: null }] },
      { available: true, tlsSocket: false, encrypted: false },
      target.host,
    )).toThrow('não é um TLSSocket');
  });

  it('bloqueia certificado não autorizado ou inválido', () => {
    for (const socket of [
      fakeTlsSocket({ authorized: false, authorizationError: 'CERT_UNTRUSTED' }),
      fakeTlsSocket({ getPeerCertificate: () => ({ subjectaltname: 'DNS:example.test' }) }),
    ]) {
      expect(() => validateTlsEvidence(
        { rows: [{ ssl: true, version: 'TLSv1.3' }] },
        nodeTlsSocketState(activeClient(socket), target.host),
        target.host,
      )).toThrow();
    }
  });

  it('bloqueia hostname divergente mesmo com certificado autorizado', () => {
    const client = activeClient(fakeTlsSocket({
      servername: 'other.test',
      getPeerCertificate: () => ({
        subjectaltname: 'DNS:other.test',
        valid_from: 'Jan 01 00:00:00 2020 GMT',
        valid_to: 'Jan 01 00:00:00 2099 GMT',
      }),
    }));

    expect(() => validateTlsEvidence(
      { rows: [{ ssl: true, version: 'TLSv1.3' }] },
      nodeTlsSocketState(client, target.host),
      target.host,
    )).toThrow('hostname do certificado');
  });

  it('usa a prova criptográfica do cliente quando o proxy contradiz pg_stat_ssl', () => {
    const evidence = validateTlsEvidence(
      { rows: [{ ssl: false, version: null }] },
      nodeTlsSocketState(activeClient(), target.host),
      target.host,
    );

    expect(evidence).toMatchObject({
      ssl: true,
      backendTls: false,
      backendTlsVersion: null,
      backendTlsContradictory: true,
    });
  });

  it('bloqueia resultado SQL ausente, múltiplo, malformado ou internamente inválido', () => {
    for (const result of [
      { rows: [] },
      { rows: [{ ssl: true, version: 'TLSv1.3' }, { ssl: true, version: 'TLSv1.3' }] },
      { rows: [{ ssl: 't', version: 'TLSv1.3' }] },
      { rows: [{ ssl: true, version: null }] },
    ]) {
      expect(() => validateTlsEvidence(
        result,
        nodeTlsSocketState(activeClient(), target.host),
        target.host,
      )).toThrow(TlsVerificationError);
    }
  });

  it('bloqueia protocolo TLS ausente', () => {
    expect(() => validateTlsEvidence(
      { rows: [{ ssl: false, version: null }] },
      nodeTlsSocketState(activeClient(fakeTlsSocket({ getProtocol: () => null })), target.host),
      target.host,
    )).toThrow('protocolo TLS');
  });

  it('converte falha da consulta TLS em falha segura sem expor o erro original', async () => {
    const client = { query: vi.fn().mockRejectedValue(new Error('senha e endpoint não devem aparecer')) };

    await expect(verifyTlsSession(client, target.host)).rejects.toThrow('consultar o estado TLS na mesma sessão');
    await expect(verifyTlsSession(client, target.host)).rejects.not.toThrow('senha e endpoint');
  });

  it('força verify-full efetivo, certificado e hostname, sem aceitar no-verify', () => {
    const config = clientConfig(target, target.url.toString());

    expect(config.ssl).toMatchObject({
      rejectUnauthorized: true,
      servername: 'example.test',
      checkServerIdentity: tls.checkServerIdentity,
    });
    expect(config.enableChannelBinding).toBe(true);
    expect(config.ssl.rejectUnauthorized).not.toBe(false);

    const normalized = new URL(normalizeTlsConnectionString(target.url.toString()));
    expect(normalized.searchParams.get('sslmode')).toBe('verify-full');
    expect(normalized.searchParams.get('channel_binding')).toBe('require');
  });

  it('converte somente sslmode e preserva identidade e os demais parâmetros Neon', () => {
    const input = 'postgresql://neondb_owner:secret@example.test:5432/neondb?sslmode=require&channel_binding=require&application_name=noma%20safe';
    const original = new URL(input);
    const normalized = new URL(normalizeTlsConnectionString(input));

    expect(normalized.username).toBe(original.username);
    expect(normalized.password).toBe(original.password);
    expect(normalized.hostname).toBe(original.hostname);
    expect(normalized.pathname).toBe(original.pathname);
    expect(normalized.searchParams.get('sslmode')).toBe('verify-full');
    expect(normalized.searchParams.get('channel_binding')).toBe('require');
    expect(normalized.searchParams.get('application_name')).toBe('noma safe');
  });

  it('rejeita modos, parâmetros SSL e channel binding inseguros ou contraditórios', () => {
    const rejected = [
      'sslmode=disable',
      'sslmode=prefer',
      'sslmode=verify-ca',
      'sslmode=no-verify',
      'sslmode=require&sslmode=disable',
      'sslmode=require&ssl=0',
      'sslmode=require&ssl=no-verify',
      'sslmode=require&channel_binding=prefer',
      'sslmode=require&channel_binding=disable',
      'sslmode=require',
      'sslmode=require&channel_binding=require&sslrootcert=/tmp/other-ca.crt',
      'sslmode=require&uselibpqcompat=true',
    ];

    for (const query of rejected) {
      expect(() => validateTlsConnectionParameters(
        `postgresql://neondb_owner:secret@example.test:5432/neondb?${query}`,
      )).toThrow(TlsVerificationError);
    }
  });

  it('configura pg_dump/libpq e Prisma separadamente com verify-full', () => {
    const dumpEnv = pgDumpEnvironment(target, target.url.toString());
    const prismaEnv = prismaMigrateEnvironment(target, target.url.toString());
    const prismaDatabaseUrl = prismaEnv.DATABASE_URL;

    expect(dumpEnv.PGSSLMODE).toBe('verify-full');
    expect(dumpEnv.PGCHANNELBINDING).toBe('require');
    expect(dumpEnv.PGSSLROOTCERT).toBe('system');
    expect(dumpEnv.DATABASE_URL).toBeUndefined();
    expect(prismaEnv.PGSSLMODE).toBe('verify-full');
    expect(prismaEnv.PGCHANNELBINDING).toBe('require');
    expect(prismaDatabaseUrl).toBeDefined();
    if (!prismaDatabaseUrl) throw new Error('DATABASE_URL de Prisma ausente no teste.');
    expect(new URL(prismaDatabaseUrl).searchParams.get('sslmode')).toBe('verify-full');
    expect(prismaEnv.DIRECT_URL).toBeUndefined();
  });

  it('rejeita um cliente PostgreSQL 18 sem SSL mesmo quando a versão parece compatível', () => {
    expect(() => validateClientCapability({
      dumpVersion: 'pg_dump (PostgreSQL) 18.6',
      restoreVersion: 'pg_restore (PostgreSQL) 18.6',
      dumpLibraries: 'libpq.so.5 => /tmp/client/lib/libpq.so.5',
      restoreLibraries: 'libpq.so.5 => /tmp/client/lib/libpq.so.5',
      libpqLibraries: 'libc.so.6 => /lib/x86_64-linux-gnu/libc.so.6',
      sslLibrary: 'NONE',
      sslProbeStatus: 1,
      sslProbeOutput: 'sslmode value "verify-full" invalid when SSL support is not compiled in',
    })).toThrow('não expôs OpenSSL');
  });

  it('aceita somente o cliente PostgreSQL 18.6 corrigido instalado localmente', () => {
    const client = requireClient('/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin');

    expect(client).toMatchObject({
      pgDump: '/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin/pg_dump',
      pgRestore: '/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/bin/pg_restore',
      libpq: '/home/mikaelz/.local/share/noma-pg18-client-18.6-openssl/lib/libpq.so.5',
      dumpVersion: 'pg_dump (PostgreSQL) 18.6',
      restoreVersion: 'pg_restore (PostgreSQL) 18.6',
      sslLibrary: 'OpenSSL',
      channelBinding: 'require',
    });
  });

  it('rejeita o cliente PostgreSQL 18.6 anterior sem suporte SSL', () => {
    expect(() => requireClient('/home/mikaelz/.local/share/noma-pg18-client-18.6/bin'))
      .toThrow('não expôs OpenSSL');
  });
});

describe('verificação pós-migração', () => {
  it('usa um literal PostgreSQL válido para o default WEB do enum', () => {
    expect(CHECKOUT_DEFAULT_EXPRESSION).toBe('$q$\'WEB\'::"CheckoutChannel"$q$');
    expect(CHECKOUT_DEFAULT_EXPRESSION).not.toContain("''WEB");
  });
});
