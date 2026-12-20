import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "@/generated/prisma/client";
import fixtureDocument from "@/fixtures/noma-dev-catalog.json";
import { isolatedDevelopmentDatabaseUrl } from "@/prisma/dev-db-safety";

type ShippingStrategy = "TABLE" | "FIXED";
type FixtureSupplier = {
  id: string;
  name: string;
  slug: string;
  adapterKey: string;
  shippingStrategy: ShippingStrategy;
};
type FixtureProduct = {
  productId: string;
  offerId: string;
  variantId: string;
  supplierId: string;
  supplierProductId: string;
  sku: string;
  slug: string;
  title: string;
  shippingStrategy: ShippingStrategy;
  sellingPrice: number;
  shippingCost: number | null;
  estimatedDeliveryMinDays: number | null;
  estimatedDeliveryMaxDays: number | null;
};
type FixtureDocument = {
  schemaVersion: number;
  environmentMarker: string;
  market: "BR";
  currency: "BRL";
  suppliers: FixtureSupplier[];
  products: FixtureProduct[];
};

const fixture = fixtureDocument as FixtureDocument;
const databaseUrl = isolatedDevelopmentDatabaseUrl();
validateFixture(fixture);

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
const now = new Date();
const requestedCategoryId = "dev_category_moveis_v1";
const requestedBrandId = "dev_brand_noma_lab_v1";

type DatabaseIdentity = {
  clusterName: string;
  databaseName: string;
  serverPort: number;
  serverAddress: string;
  dataDirectory: string;
};

async function assertIsolatedDatabaseIdentity() {
  const expectedDataDirectory = process.env.DEV_DB_DATA_PATH;
  if (!expectedDataDirectory) {
    throw new Error("Carga sintetica recusada: diretorio esperado do cluster ausente.");
  }

  const [identity] = await db.$queryRaw<DatabaseIdentity[]>`
    SELECT
      current_setting('cluster_name') AS "clusterName",
      current_database() AS "databaseName",
      inet_server_port() AS "serverPort",
      host(inet_server_addr()) AS "serverAddress",
      current_setting('data_directory') AS "dataDirectory"
  `;
  if (
    !identity
    || identity.clusterName !== "noma-commercial-dev"
    || identity.databaseName !== "noma_commercial_dev"
    || identity.serverPort !== 55432
    || identity.serverAddress !== "127.0.0.1"
    || identity.dataDirectory !== expectedDataDirectory
  ) {
    throw new Error("Carga sintetica recusada: identidade do cluster nao corresponde ao ambiente isolado.");
  }
}

async function seedDevelopmentData() {
  await assertIsolatedDatabaseIdentity();
  await db.$transaction(async (tx) => {
    const category = await tx.category.upsert({
      where: { slug: "moveis" },
      update: { name: "Moveis sinteticos", slug: "moveis" },
      create: { id: requestedCategoryId, name: "Moveis sinteticos", slug: "moveis" },
    });
    const brand = await tx.brand.upsert({
      where: { slug: "noma-lab" },
      update: { name: "NOMA Lab", slug: "noma-lab" },
      create: { id: requestedBrandId, name: "NOMA Lab", slug: "noma-lab" },
    });

    for (const supplier of fixture.suppliers) {
      const shippingConfig = supplier.shippingStrategy === "TABLE"
        ? {
            brRegionTable: {
              serviceCode: "dev-region-table",
              serviceName: "Entrega sintetica por regiao",
              ratesByUf: { SP: 39.9, RJ: 59.9, MG: 69.9, PR: 79.9, BA: 99.9, AM: 129.9 },
            },
          }
        : null;
      await tx.supplier.upsert({
        where: { id: supplier.id },
        update: {
          name: supplier.name,
          slug: supplier.slug,
          adapterKey: supplier.adapterKey,
          active: true,
          authorized: true,
          credentialsEncrypted: null,
          shippingStrategy: supplier.shippingStrategy,
          shippingActive: true,
          shippingCheckoutEnabled: true,
          shippingOriginPostalCode: "01310100",
          shippingConfig: shippingConfig ?? Prisma.DbNull,
          capabilities: ["synthetic-catalog", "shipping"],
          supportedMarkets: ["BR"],
        },
        create: {
          id: supplier.id,
          name: supplier.name,
          slug: supplier.slug,
          adapterKey: supplier.adapterKey,
          active: true,
          authorized: true,
          credentialsEncrypted: null,
          shippingStrategy: supplier.shippingStrategy,
          shippingActive: true,
          shippingCheckoutEnabled: true,
          shippingOriginPostalCode: "01310100",
          shippingConfig: shippingConfig ?? Prisma.DbNull,
          capabilities: ["synthetic-catalog", "shipping"],
          supportedMarkets: ["BR"],
        },
      });
    }

    for (const product of fixture.products) {
      const supplier = fixture.suppliers.find((item) => item.id === product.supplierId)!;
      const productData = {
        supplierProductId: product.supplierProductId,
        supplierName: supplier.name,
        sku: product.sku,
        slug: product.slug,
        title: product.title,
        shortDescription: "Produto sintetico para validar catalogo e frete no ambiente isolado.",
        description: "Fixture sem dados pessoais, pedidos ou referencias ao ambiente de producao.",
        costPrice: product.sellingPrice * 0.6,
        sellingPrice: product.sellingPrice,
        currency: fixture.currency,
        stock: 10,
        availability: "AVAILABLE" as const,
        shippingCost: product.shippingCost,
        estimatedDelivery: product.shippingStrategy === "FIXED" ? "7 a 12 dias uteis" : "Calculado por regiao",
        attributes: { fixture: true, shippingStrategy: product.shippingStrategy },
        source: "synthetic-dev-fixture",
        active: true,
        featured: true,
        archivedAt: null,
        syncStatus: "SYNCED" as const,
        lastSyncedAt: now,
        supplierId: product.supplierId,
        categoryId: category.id,
        brandId: brand.id,
      };
      await tx.product.upsert({
        where: { id: product.productId },
        update: productData,
        create: { id: product.productId, ...productData },
      });

      const offerData = {
        productId: product.productId,
        market: fixture.market,
        supplierId: product.supplierId,
        supplierProductId: product.supplierProductId,
        sku: product.sku,
        title: product.title,
        slug: product.slug,
        shortDescription: "Oferta sintetica para testes locais.",
        currency: fixture.currency,
        costPrice: product.sellingPrice * 0.6,
        sellingPrice: product.sellingPrice,
        stockQuantity: 10,
        availability: "AVAILABLE" as const,
        shippingCost: product.shippingCost,
        estimatedDeliveryMinDays: product.estimatedDeliveryMinDays,
        estimatedDeliveryMaxDays: product.estimatedDeliveryMaxDays,
        active: true,
        featured: true,
        syncStatus: "SYNCED" as const,
        lastSyncedAt: now,
      };
      await tx.productMarketOffer.upsert({
        where: { id: product.offerId },
        update: offerData,
        create: { id: product.offerId, ...offerData },
      });

      const variantData = {
        label: "Padrao sintetico",
        sku: `${product.sku}-PADRAO`,
        attributes: { fixture: true, acabamento: "Padrao" },
        costPrice: product.sellingPrice * 0.6,
        salePrice: product.sellingPrice,
        stock: 10,
        active: true,
        availability: "AVAILABLE" as const,
        isDefault: true,
        position: 0,
        offerId: product.offerId,
      };
      await tx.productMarketOfferVariant.upsert({
        where: { id: product.variantId },
        update: variantData,
        create: { id: product.variantId, ...variantData },
      });
    }
  });

  console.info(`Carga sintetica concluida: ${fixture.suppliers.length} fornecedores e ${fixture.products.length} produtos.`);
  for (const product of fixture.products) {
    console.info(`${product.shippingStrategy}: slug=${product.slug} offerId=${product.offerId} variantId=${product.variantId}`);
  }
}

function validateFixture(document: FixtureDocument) {
  if (
    document.schemaVersion !== 1
    || document.environmentMarker !== "noma-isolated-development-v1"
    || document.market !== "BR"
    || document.currency !== "BRL"
    || document.suppliers.length !== 2
    || document.products.length !== 2
  ) {
    throw new Error("Manifesto sintetico invalido.");
  }
  const supplierIds = new Set(document.suppliers.map((supplier) => supplier.id));
  const ids = document.products.flatMap((product) => [product.productId, product.offerId, product.variantId]);
  const supplierStrategies = new Map(document.suppliers.map((supplier) => [supplier.id, supplier.shippingStrategy]));
  if (
    new Set(ids).size !== ids.length
    || document.products.some((product) => (
      !supplierIds.has(product.supplierId)
      || supplierStrategies.get(product.supplierId) !== product.shippingStrategy
    ))
  ) {
    throw new Error("IDs sinteticos duplicados ou fornecedor inconsistente.");
  }
}

seedDevelopmentData()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "Falha na carga sintetica.");
    process.exitCode = 1;
  })
  .finally(async () => db.$disconnect());
