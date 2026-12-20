const EXPECTED_TARGET = "noma-isolated-development-v1";

export function isolatedDevelopmentDatabaseUrl() {
  if (process.env.NOMA_DATABASE_TARGET !== EXPECTED_TARGET) {
    throw new Error("Carga sintetica recusada: marcador do banco isolado ausente.");
  }

  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("Carga sintetica recusada: DATABASE_URL ausente.");

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Carga sintetica recusada: DATABASE_URL invalida.");
  }

  const valid = (
    ["postgres:", "postgresql:"].includes(url.protocol)
    && url.hostname === "127.0.0.1"
    && url.port === "55432"
    && decodeURIComponent(url.username) === "noma_dev"
    && decodeURIComponent(url.pathname) === "/noma_commercial_dev"
    && url.searchParams.get("schema") === "public"
  );
  if (!valid) throw new Error("Carga sintetica recusada: destino nao pertence ao ambiente isolado.");
  return value;
}
