import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  db: {
    productMarketOffer: { findMany: vi.fn(), findFirst: vi.fn(), count: vi.fn() },
    category: { findMany: vi.fn() },
    brand: { findMany: vi.fn() },
  },
}));
vi.mock("@/lib/db", () => ({ db: mocks.db }));

import * as listing from "@/app/api/catalog/products/route";
import * as details from "@/app/api/catalog/products/[slug]/route";
import * as categories from "@/app/api/catalog/categories/route";
import { catalogGet } from "@/lib/public-catalog/http";
import { imagePolicy, publicImageUrl, publicText } from "@/lib/public-catalog/presentation";
import { shouldBypassPublicMaintenance } from "@/lib/maintenance-mode";
import { listProducts } from "@/lib/catalog";
import { productFilterSchema } from "@/lib/validation/product";

type Row = Record<string, unknown>;
let rows: ReturnType<typeof fixture>[];
const category = { id: "category-fixture", slug: "moveis", name: "Móveis" };

// Synthetic data only. Real catalog mapping and real route handlers run against
// an in-memory Prisma boundary; no connection or environment file is loaded.
function fixture(id = "fixture-a") {
  return {
    id, productId: `product-${id}`, market: "BR", currency: "BRL", slug: id,
    title: "Peça de teste", active: true, sellingPrice: 120, compareAtPrice: 150,
    discountPercent: 99, stockQuantity: 2, availability: "AVAILABLE", featured: true,
    popularityScore: 1, createdAt: new Date("2026-01-01"), updatedAt: new Date("2026-01-01"),
    sku: "PRIVATE-SKU", internalNotes: "PRIVATE-NOTE", costPrice: 55,
    supplier: { active: false, credentialsEncrypted: "PRIVATE-CREDENTIAL" },
    images: [{ url: "/media/fixture.jpg", alt: "Peça de teste", position: 0 }],
    description: "Descrição pública de teste.", shortDescription: "Texto público.",
    shippingCost: null, estimatedDelivery: null, estimatedDeliveryMinDays: null, estimatedDeliveryMaxDays: null,
    variants: [{
      id: "variant-fixture", label: "Opção de teste", active: true, isDefault: true,
      salePrice: 100, compareAtPrice: 125, stock: 2, availability: "AVAILABLE", sku: "PRIVATE-SKU",
      attributes: { cor: "PRIVATE-CREDENTIAL", metadata: { token: "PRIVATE-TOKEN" } },
      costPrice: 50, imageUrl: "/media/variant.jpg", position: 0, createdAt: new Date("2026-01-01"),
    }],
    product: {
      id: `product-${id}`, slug: id, title: "Peça de teste", active: true, archivedAt: null as Date | null,
      sku: "PRIVATE-SKU", supplierName: "PRIVATE-SUPPLIER", internalNotes: "PRIVATE-NOTE",
      description: "Descrição canônica.", shortDescription: null, subcategory: null as string | null,
      attributes: { cor: "PRIVATE-CREDENTIAL", internalNotes: "PRIVATE-NOTE" },
      rating: null, reviewCount: null, installmentText: null, updatedAt: new Date("2026-01-01"),
      hasColorMaterialOptions: true, categoryId: category.id, brandId: null, category, brand: null,
      images: [{ id: "image-fixture", url: "/media/canonical.jpg", alt: null, position: 0, isPrimary: true }],
      colorMaterialOptions: [{ id: "finish-fixture", name: "Acabamento de teste", colorHex: "#aabbcc", textureImageUrl: null, sortOrder: 0 }],
      variants: [],
    },
  };
}

// Evaluate query predicates over fixtures so visibility tests fail if a required
// publication predicate is removed, including the predicates in nested relations.
function matches(value: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== "object" || condition instanceof Date) return value === condition;
  const row = value as Row | null;
  return Object.entries(condition as Row).every(([key, expected]) => {
    if (key === "AND") return (expected as unknown[]).every((part) => matches(value, part));
    if (key === "OR") return (expected as unknown[]).some((part) => matches(value, part));
    if (key === "not") return !matches(value, expected);
    if (key === "in") return (expected as unknown[]).includes(value);
    if (key === "gte") return Number(value) >= Number(expected);
    if (key === "lte") return Number(value) <= Number(expected);
    if (key === "gt") return Number(value) > Number(expected);
    if (key === "contains") return typeof value === "string" && value.toLowerCase().includes(String(expected).toLowerCase());
    if (key === "mode") return true;
    if (key === "some") return Array.isArray(value) && value.some((item) => matches(item, expected));
    return matches(row?.[key], expected);
  });
}

function compare(a: Row, b: Row, order: Row[]): number {
  for (const item of order) {
    const [key, direction] = Object.entries(item)[0];
    if (typeof direction === "object") {
      const result = compare(a[key] as Row, b[key] as Row, [direction as Row]);
      if (result) return result;
    } else {
      const left = a[key] instanceof Date ? (a[key] as Date).getTime() : a[key] as string | number;
      const right = b[key] instanceof Date ? (b[key] as Date).getTime() : b[key] as string | number;
      if (left !== right) return (left < right ? -1 : 1) * (direction === "desc" ? -1 : 1);
    }
  }
  return 0;
}

function select(row: Row, selection: Row): Row {
  return Object.fromEntries(Object.entries(selection).map(([key, spec]) => {
    const value = row[key];
    if (spec === true || value == null) return [key, value];
    const relation = spec as { select: Row; where?: Row; take?: number; orderBy?: Row | Row[] };
    if (Array.isArray(value)) {
      const sorted = value.filter((item) => !relation.where || matches(item, relation.where));
      if (relation.orderBy) sorted.sort((a, b) => compare(a, b, Array.isArray(relation.orderBy) ? relation.orderBy : [relation.orderBy!]));
      return [key, sorted.slice(0, relation.take).map((item) => select(item, relation.select))];
    }
    return [key, select(value as Row, relation.select)];
  }));
}

function request(query = "", path = "/products", headers?: HeadersInit) {
  return new Request(`https://catalog.example.com/api/catalog${path}${query ? `?${query}` : ""}`, { headers });
}
function detail(slug: string, query = "") {
  return details.GET(request(query, `/products/${slug}`), { params: Promise.resolve({ slug }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://catalog.example.com");
  vi.stubEnv("CATALOG_IMAGE_ORIGINS", "https://cdn.example.com");
  vi.stubEnv("CATALOG_CORS_ORIGINS", "https://app.example.com");
  vi.stubEnv("CATALOG_TRUST_PROXY", "false");
  (globalThis as unknown as { requestBuckets: Map<string, unknown> }).requestBuckets.clear();
  rows = [fixture()];
  mocks.db.brand.findMany.mockResolvedValue([]);
  mocks.db.productMarketOffer.findMany.mockImplementation(async ({ where, select: projection, orderBy, skip, take }) =>
    rows.filter((row) => matches(row, where)).sort((a, b) => compare(a, b, orderBy)).slice(skip, skip + take).map((row) => select(row, projection)));
  mocks.db.productMarketOffer.count.mockImplementation(async ({ where }) => rows.filter((row) => matches(row, where)).length);
  mocks.db.productMarketOffer.findFirst.mockImplementation(async ({ where, select: projection }) => {
    const row = rows.find((row) => matches(row, where));
    return row ? select(row, projection) : null;
  });
  mocks.db.category.findMany.mockImplementation(async ({ where }) => {
    const candidate = { ...category, products: rows.map((row) => ({ ...row.product, offers: [row] })) };
    return matches(candidate, where) ? [category] : [];
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("API pública BR — visibilidade e contrato", () => {
  it("preserva a consulta existente do site quando as opções da API não são usadas", async () => {
    const result = await listProducts(productFilterSchema.parse({}), "BR");
    expect(result.products).toHaveLength(1);
    expect(mocks.db.brand.findMany).toHaveBeenCalledOnce();
    const query = mocks.db.productMarketOffer.findMany.mock.lastCall?.[0];
    expect(query.orderBy).toEqual([{ featured: "desc" }, { popularityScore: "desc" }]);
    expect(query.select.variants).not.toHaveProperty("take");
    expect(query.select.product.select.images).not.toHaveProperty("take");
  });

  it("limita relações da API sem consultar marcas ou fornecedores", async () => {
    await listing.GET(request("pageSize=60&page=200"));
    const query = mocks.db.productMarketOffer.findMany.mock.lastCall?.[0];
    expect(query).toMatchObject({ skip: 11940, take: 60 });
    expect(query.select.variants).toMatchObject({ take: 201, where: { active: true } });
    expect(query.select.product.select.images.take).toBe(30);
    expect(query.select.product.select.colorMaterialOptions.take).toBe(61);
    expect(query.select.product.select.variants.take).toBe(201);
    expect(query.select).not.toHaveProperty("supplier");
    expect(query.select).not.toHaveProperty("costPrice");
    expect(query.select.variants.select).not.toHaveProperty("costPrice");
    expect(mocks.db.brand.findMany).not.toHaveBeenCalled();
  });

  it.each(["unpublished", "offer-inactive", "product-inactive", "archived", "removed", "us"])("exclui %s de lista, detalhe e categorias", async (kind) => {
    const row = rows[0];
    if (kind === "unpublished") Object.assign(row, { sellingPrice: null });
    if (kind === "offer-inactive") row.active = false;
    if (kind === "product-inactive") row.product.active = false;
    if (kind === "archived") row.product.archivedAt = new Date();
    if (kind === "removed") row.availability = "REMOVED";
    if (kind === "us") Object.assign(row, { market: "US", currency: "USD" });
    const response = await listing.GET(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ products: [], total: 0, totalPages: 1 });
    expect((await detail(row.slug)).status).toBe(404);
    expect(await (await categories.GET(request("", "/categories"))).json()).toMatchObject({ categories: [] });
  });

  it("retorna 404 para slug inexistente", async () => {
    expect((await detail("missing")).status).toBe(404);
  });

  it("preserva encomenda e estoque zero sem exigir fornecedor ativo", async () => {
    rows[0].availability = "PREORDER";
    rows[0].stockQuantity = 0;
    Object.assign(rows[0].variants[0], { availability: "PREORDER", stock: 0 });
    const body = await (await listing.GET(request())).json();
    expect(body.products[0]).toMatchObject({ availability: "PREORDER", inStock: false });
    expect((await (await listing.GET(request("available=true"))).json()).products).toEqual([]);
    expect((await (await listing.GET(request("available=false"))).json()).products).toHaveLength(1);
  });

  it("resolve preço/promoção da variante e projeta exclusivamente campos públicos", async () => {
    const response = await detail(rows[0].slug);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.product).toMatchObject({
      id: "fixture-a", market: "BR", currency: "BRL", sellingPrice: 100, compareAtPrice: 125, discountPercent: 20,
      description: "Descrição pública de teste.", image: { url: "https://catalog.example.com/media/fixture.jpg" },
      variants: [{ salePrice: 100, isDefault: true }], colorMaterialOptions: [{ colorHex: "#aabbcc" }],
    });
    expect(Object.keys(body.product).sort()).toEqual([
      "id", "productId", "slug", "title", "market", "currency", "sellingPrice", "compareAtPrice", "discountPercent",
      "availability", "inStock", "image", "category", "shortDescription", "description", "images", "variants", "colorMaterialOptions",
    ].sort());
    expect(Object.keys(body.product.variants[0]).sort()).toEqual([
      "id", "label", "salePrice", "compareAtPrice", "discountPercent", "availability", "inStock", "imageUrl", "isDefault",
    ].sort());
    expect(JSON.stringify(body)).not.toMatch(/PRIVATE|sku|attributes|supplier|costPrice|internalNotes|credentials|stockQuantity/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.db.brand.findMany).not.toHaveBeenCalled();
  });

  it("usa primeira variante ativa quando a padrão está inativa", async () => {
    rows[0].variants.push({ ...rows[0].variants[0], id: "variant-b", isDefault: false, salePrice: 80 });
    rows[0].variants[0].active = false;
    const body = await (await detail(rows[0].slug)).json();
    expect(body.product.sellingPrice).toBe(80);
    expect(body.product.variants).toHaveLength(1);
  });

  it("não inventa promoção a partir de discountPercent antigo", async () => {
    rows[0].variants = [];
    rows[0].compareAtPrice = 110;
    const body = await (await listing.GET(request())).json();
    expect(body.products[0]).toMatchObject({ sellingPrice: 120, compareAtPrice: null, discountPercent: null });
  });

  it("paginação estável, limites, busca e filtros são aplicados na consulta", async () => {
    rows = [fixture("fixture-c"), fixture("fixture-a"), fixture("fixture-b")];
    const page1 = await (await listing.GET(request("pageSize=2"))).json();
    const page2 = await (await listing.GET(request("pageSize=2&page=2"))).json();
    expect(page1.products.map((p: Row) => p.id)).toEqual(["fixture-a", "fixture-b"]);
    expect(page2.products.map((p: Row) => p.id)).toEqual(["fixture-c"]);
    expect(page2).toMatchObject({ total: 3, totalPages: 2, page: 2, pageSize: 2 });
    expect(mocks.db.productMarketOffer.findMany.mock.lastCall?.[0]).toMatchObject({ skip: 2, take: 2, orderBy: [{ featured: "desc" }, { popularityScore: "desc" }, { createdAt: "desc" }, { id: "asc" }] });
    expect((await (await listing.GET(request("page=4&pageSize=2"))).json()).products).toEqual([]);
    expect((await (await listing.GET(request("selection=colchoes"))).json()).products).toEqual([]);
    expect((await (await listing.GET(request("category=moveis&q=inexistente"))).json()).products).toEqual([]);
    rows[0].title = "Padova de teste";
    expect((await (await listing.GET(request("selection=sofas&q=Padova"))).json()).products).toHaveLength(1);
    expect((await (await listing.GET(request("selection=sofas&q=inexistente"))).json()).products).toEqual([]);
  });

  it("reutiliza filtros e ordenação de preço da oferta do site", async () => {
    rows = [fixture("fixture-a"), fixture("fixture-b")];
    rows[0].sellingPrice = 300;
    const result = await (await listing.GET(request("minPrice=110&maxPrice=250&sort=price-asc"))).json();
    expect(result.products.map((p: Row) => p.id)).toEqual(["fixture-b"]);
    const ordered = await (await listing.GET(request("sort=price-desc"))).json();
    expect(ordered.products.map((p: Row) => p.id)).toEqual(["fixture-a", "fixture-b"]);
  });

  it("categorias retornam apenas taxonomia pública e filtros suportados", async () => {
    const body = await (await categories.GET(request("", "/categories"))).json();
    expect(body.categories).toEqual([category]);
    expect(body.filters.selections).toEqual(["all", "sofas", "moveis", "colchoes"]);
    expect(body.pagination).toEqual({ defaultPageSize: 24, maxPageSize: 60, maxPage: 200 });
    expect(mocks.db.category.findMany.mock.lastCall?.[0].take).toBe(2);
  });
});

describe("validação e redução de exposição", () => {
  it.each(["market=US", "page=0", "page=-1", "page=201", "page=1.5", "page=1e2", "pageSize=61", "pageSize=0", "page=", "page=1&page=2", "selection=invalid", "category=sofas", "selection=moveis&category=colchoes", "sort=sql", "available=0", "minPrice=-1", "minPrice=NaN", "minPrice=Infinity", "minPrice=200&maxPrice=100", "maxPrice=0", "supplier=private", "__proto__=x", "q=a", "q=%25%25", `q=${"x".repeat(121)}`])("rejeita %s antes do banco", async (query) => {
    expect((await listing.GET(request(query))).status).toBe(400);
    expect(mocks.db.productMarketOffer.findMany).not.toHaveBeenCalled();
  });

  it("valida detalhe, categorias e tamanho total da URL", async () => {
    expect((await detail("invalid/slug")).status).toBe(400);
    expect((await detail("fixture-a", "market=US")).status).toBe(400);
    expect((await categories.GET(request("market=US", "/categories"))).status).toBe(400);
    expect((await listing.GET(request(`q=${"x".repeat(2050)}`))).status).toBe(400);
    expect(mocks.db.productMarketOffer.findFirst).not.toHaveBeenCalled();
  });

  it.each(["Custo interno: 50", "Fornecedor privado: teste", "token: bearer secret", "Contato: cliente@example.com", "postgresql://user:pass@db/private", "<p>Texto</p><!-- segredo -->", "&lt;script&gt;", "Observação interna: margem 40%"])("omite texto suspeito: %s", async (text) => {
    rows[0].description = text;
    const body = await (await detail(rows[0].slug)).json();
    expect(body.product.description).toBeNull();
    expect(JSON.stringify(body)).not.toContain(text);
  });

  it("mantém texto público simples e limita comprimento", () => {
    expect(publicText("Madeira maciça. Acabamento natural.", 800)).toBe("Madeira maciça. Acabamento natural.");
    expect(publicText("x".repeat(801), 800)).toBeNull();
  });

  it.each(["http://cdn.example.com/a.jpg", "https://user:pass@cdn.example.com/a.jpg", "https://unknown.example.com/a.jpg", "https://127.0.0.1/a.jpg", "https://cdn.example.com/a.jpg?token=secret", "/api/private.jpg", "/images/noma/products.webp", "data:image/png,secret", "//evil.example.com/a.jpg", "/media/a.jpg#secret", "https://blob.vercel-storage.com.evil.example/a.jpg", "https://bucket.public.blob.vercel-storage.com/private/a.jpg"])("omite URL imprópria: %s", (url) => {
    expect(publicImageUrl(url, imagePolicy())).toBeNull();
  });

  it("publica imagem HTTPS armazenada no Vercel Blob sem liberar origens externas", async () => {
    delete process.env.CATALOG_IMAGE_ORIGINS;
    const blobUrl = "https://abc.public.blob.vercel-storage.com/products/cadeira.webp";
    rows[0].images = [{ url: blobUrl, alt: "Foto armazenada", position: 0 }];

    const body = await (await listing.GET(request())).json();

    expect(body.products[0].image).toEqual({ url: blobUrl, alt: "Foto armazenada" });
    expect(publicImageUrl("https://unknown.example.com/a.jpg", imagePolicy())).toBeNull();
  });

  it("retorna imagem null para sprite, preserva ordem e aceita CDN aprovada", async () => {
    rows[0].images = [{ url: "/images/noma/products.webp", alt: "Sprite", position: 0 }];
    expect((await (await listing.GET(request())).json()).products[0].image).toBeNull();
    rows[0].images.push({ url: "https://cdn.example.com/fixture.jpg", alt: "Foto pública", position: 1 });
    expect((await (await listing.GET(request())).json()).products[0].image.url).toBe("https://cdn.example.com/fixture.jpg");
  });

  it.each(["currency", "price", "relations"])("falha de forma fechada com %s inválido", async (kind) => {
    if (kind === "currency") rows[0].currency = "USD";
    if (kind === "price") rows[0].variants[0].salePrice = -1;
    if (kind === "relations") rows[0].variants = Array.from({ length: 201 }, () => ({ ...rows[0].variants[0] }));
    expect((await listing.GET(request())).status).toBe(503);
  });

  it("mantém a listagem disponível sem origem HTTPS e omite imagens relativas", async () => {
    delete process.env.NEXT_PUBLIC_SITE_URL;
    const response = await listing.GET(request("market=BR&page=1&pageSize=2"));
    expect(response.status).toBe(200);
    expect((await response.json()).products[0].image).toBeNull();
    expect(mocks.db.productMarketOffer.findMany).toHaveBeenCalledOnce();
  });

  it("falhas do banco não revelam SQL, credenciais ou detalhes internos", async () => {
    for (const [method, invoke] of [
      [mocks.db.productMarketOffer.findMany, () => listing.GET(request())],
      [mocks.db.productMarketOffer.findFirst, () => detail("fixture-a")],
      [mocks.db.category.findMany, () => categories.GET(request("", "/categories"))],
    ] as const) {
      method.mockRejectedValueOnce(new Error("Prisma SELECT costPrice postgresql://user:secret@db/private"));
      const response = await invoke();
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "CATALOG_UNAVAILABLE", message: "Catálogo indisponível no momento." } });
    }
  });

  it("limita requisições mesmo com IP forjado e não acessa banco após limite", async () => {
    for (let i = 0; i < 60; i++) await listing.GET(request("page=0", "/products", { "x-forwarded-for": `198.51.100.${i}` }));
    const response = await listing.GET(request());
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(mocks.db.productMarketOffer.findMany).not.toHaveBeenCalled();
  });

  it("limita consultas concorrentes e libera vagas após concluir", async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise((done) => { resolve = done; });
    const requests = Array.from({ length: 8 }, () => catalogGet(request(), () => pending));
    expect((await catalogGet(request(), async () => ({}))).status).toBe(503);
    resolve({});
    expect((await Promise.all(requests)).every((response) => response.status === 200)).toBe(true);
    expect((await catalogGet(request(), async () => ({}))).status).toBe(200);
  });

  it("CORS permite apenas origens aprovadas, sem credenciais", async () => {
    const allowed = await listing.GET(request("", "/products", { Origin: "https://app.example.com" }));
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(allowed.headers.has("access-control-allow-credentials")).toBe(false);
    expect((await listing.GET(request("", "/products", { Origin: "https://evil.example.com" }))).status).toBe(403);
    const preflight = listing.OPTIONS(request("", "/products", { Origin: "https://app.example.com", "access-control-request-method": "GET" }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    expect(listing.OPTIONS(request("", "/products", { "access-control-request-method": "POST" })).status).toBe(405);
  });

  it("não exporta métodos de escrita e não altera o bypass de API existente", () => {
    for (const route of [listing, details, categories]) {
      expect(Object.keys(route).sort()).toEqual(["GET", "OPTIONS", "runtime"]);
    }
    expect(shouldBypassPublicMaintenance("/api/catalog/products")).toBe(true);
  });
});
