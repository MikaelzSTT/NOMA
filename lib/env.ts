import { z } from "zod";

const optionalPositiveInt = (fallback: number) =>
  z.coerce.number().int().positive().default(fallback);
const optionalSecret = (minimum: number) => z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().min(minimum).optional(),
);
const optionalEmail = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.email().optional(),
);
const optionalBooleanString = z.preprocess(
  (value) => typeof value === "string" ? value.trim().toLowerCase() : value,
  z.enum(["true", "false"]).default("false"),
);
const optionalNumericIdentifier = z.preprocess(
  (value) => value === "" ? undefined : value,
  z.string().regex(/^\d{5,32}$/).optional(),
);

const ISOLATED_DEVELOPMENT_TARGET = "noma-isolated-development-v1";
const MERCADO_PAGO_TEST_CREDENTIAL_SOURCE = "developers-test-credentials-tab";

const environmentSchema = z.object({
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://vitrineo:vitrineo@localhost:5432/vitrineo?schema=public"),
  NEXT_PUBLIC_SITE_URL: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().default("http://localhost:3000"),
  ),
  PUBLIC_MAINTENANCE_MODE: optionalBooleanString,
  SUPPLIER_CONFIG_ENCRYPTION_KEY: optionalSecret(32),
  AUTH_SECRET: optionalSecret(32),
  ADMIN_EMAIL: optionalEmail,
  ADMIN_PASSWORD_HASH: z.preprocess((value) => value === "" ? undefined : value, z.string().optional()),
  SESSION_TTL_HOURS: optionalPositiveInt(8),
  CRON_SECRET: optionalSecret(24),
  NOMA_DATABASE_TARGET: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.literal(ISOLATED_DEVELOPMENT_TARGET).optional(),
  ),
  MERCADO_PAGO_ACCESS_TOKEN: optionalSecret(20),
  MERCADO_PAGO_WEBHOOK_SECRET: optionalSecret(16),
  MERCADO_PAGO_MOBILE_CHECKOUT_ENABLED: optionalBooleanString,
  MERCADO_PAGO_CREDENTIAL_ENVIRONMENT: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.enum(["test", "production"]).optional(),
  ),
  MERCADO_PAGO_SELLER_USER_ID: optionalNumericIdentifier,
  MERCADO_PAGO_TEST_APPLICATION_ID: optionalNumericIdentifier,
  MERCADO_PAGO_TEST_SELLER_USER_ID: optionalNumericIdentifier,
  MERCADO_PAGO_TEST_CREDENTIAL_SOURCE: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.literal(MERCADO_PAGO_TEST_CREDENTIAL_SOURCE).optional(),
  ),
  ORDER_STATUS_TOKEN_SECRET: optionalSecret(32),
  SYNC_PRICE_CRON: z.string().default("0 */6 * * *"),
  SYNC_AVAILABILITY_CRON: z.string().default("30 */6 * * *"),
  SYNC_CATALOG_CRON: z.string().default("0 3 * * *"),
  SYNC_BATCH_SIZE: optionalPositiveInt(100),
  SYNC_REQUESTS_PER_SECOND: optionalPositiveInt(2),
  SYNC_MAX_RETRIES: optionalPositiveInt(3),
  SYNC_STALE_HOURS: optionalPositiveInt(24),
  PUBLIC_RATE_LIMIT_PER_MINUTE: optionalPositiveInt(60),
  ADMIN_RATE_LIMIT_PER_MINUTE: optionalPositiveInt(20),
}).superRefine((value, context) => {
  const isIsolatedDevelopment = value.NOMA_DATABASE_TARGET === ISOLATED_DEVELOPMENT_TARGET;
  const isMercadoPagoTest = value.MERCADO_PAGO_CREDENTIAL_ENVIRONMENT === "test";
  const hasMercadoPagoCredential = Boolean(
    value.MERCADO_PAGO_ACCESS_TOKEN || value.MERCADO_PAGO_WEBHOOK_SECRET,
  );
  const hasMercadoPagoTestMetadata = Boolean(
    value.MERCADO_PAGO_TEST_APPLICATION_ID
    || value.MERCADO_PAGO_TEST_SELLER_USER_ID
    || value.MERCADO_PAGO_TEST_CREDENTIAL_SOURCE,
  );

  if (isIsolatedDevelopment && hasMercadoPagoCredential && !isMercadoPagoTest) {
    context.addIssue({
      code: "custom",
      path: ["MERCADO_PAGO_CREDENTIAL_ENVIRONMENT"],
      message: "credenciais do Mercado Pago no banco isolado exigem ambiente test explicito",
    });
  }
  if (isMercadoPagoTest && !isIsolatedDevelopment) {
    context.addIssue({
      code: "custom",
      path: ["NOMA_DATABASE_TARGET"],
      message: "credenciais de teste do Mercado Pago exigem o banco isolado",
    });
  }
  if (hasMercadoPagoTestMetadata && !isMercadoPagoTest) {
    context.addIssue({
      code: "custom",
      path: ["MERCADO_PAGO_CREDENTIAL_ENVIRONMENT"],
      message: "metadados de teste do Mercado Pago exigem ambiente test explicito",
    });
  }
  if (!isMercadoPagoTest) return;

  const requiredTestFields = [
    ["MERCADO_PAGO_ACCESS_TOKEN", value.MERCADO_PAGO_ACCESS_TOKEN],
    ["MERCADO_PAGO_WEBHOOK_SECRET", value.MERCADO_PAGO_WEBHOOK_SECRET],
    ["MERCADO_PAGO_TEST_APPLICATION_ID", value.MERCADO_PAGO_TEST_APPLICATION_ID],
    ["MERCADO_PAGO_TEST_SELLER_USER_ID", value.MERCADO_PAGO_TEST_SELLER_USER_ID],
    ["MERCADO_PAGO_TEST_CREDENTIAL_SOURCE", value.MERCADO_PAGO_TEST_CREDENTIAL_SOURCE],
  ] as const;
  for (const [path, field] of requiredTestFields) {
    if (!field) {
      context.addIssue({
        code: "custom",
        path: [path],
        message: "campo obrigatorio no ambiente de teste do Mercado Pago",
      });
    }
  }

  let publicBaseUrl: URL | null = null;
  try {
    publicBaseUrl = new URL(value.NEXT_PUBLIC_SITE_URL);
  } catch {
    // A mensagem generica de URL HTTPS abaixo evita expor o valor recebido.
  }
  if (
    !publicBaseUrl
    || publicBaseUrl.protocol !== "https:"
    || publicBaseUrl.username
    || publicBaseUrl.password
    || publicBaseUrl.search
    || publicBaseUrl.hash
    || ["localhost", "127.0.0.1", "::1"].includes(publicBaseUrl.hostname)
  ) {
    context.addIssue({
      code: "custom",
      path: ["NEXT_PUBLIC_SITE_URL"],
      message: "Mercado Pago test exige uma origem HTTPS publica sem credenciais ou query string",
    });
  }
});

const parsed = environmentSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Variaveis de ambiente invalidas: ${details}`);
}

export const env = parsed.data;

export function requireAdminEnvironment() {
  if (!env.AUTH_SECRET || !env.ADMIN_EMAIL || !env.ADMIN_PASSWORD_HASH) {
    throw new Error(
      "Admin nao configurado. Defina AUTH_SECRET, ADMIN_EMAIL e ADMIN_PASSWORD_HASH.",
    );
  }

  return {
    secret: env.AUTH_SECRET,
    email: env.ADMIN_EMAIL,
    passwordHash: env.ADMIN_PASSWORD_HASH,
  };
}
