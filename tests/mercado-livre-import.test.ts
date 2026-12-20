import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/admin/product-url-preview/route";
import { previewToOfferVariants } from "@/lib/admin/url-preview-to-variants";
import { parseMercadoLivreHtml, resolveMercadoLivreProductUrl } from "@/lib/product-import/mercado-livre";
import { parseProductHtmlWithAdapters, previewProductFromUrl } from "@/lib/product-import/url-importer";

vi.mock("@/lib/api-auth", () => ({ requireApiAdmin: vi.fn(async () => null) }));
vi.mock("node:dns/promises", () => ({ default: { lookup: vi.fn(async () => [{ address: "203.0.113.10" }]) } }));

const catalogUrl = "https://www.mercadolivre.com.br/rack-para-tv-85-pol-flynt-219cm-3-portas-off-white-e-natural/p/MLB41676837";
const itemUrl = "https://produto.mercadolivre.com.br/MLB-1234567890-rack-fixture-_JM";
const verificationUrl = `https://www.mercadolivre.com.br/gz/account-verification?go=${encodeURIComponent(catalogUrl)}`;
const photo = "https://http2.mlstatic.com/fixture-rack.jpg";
const photo2 = "https://http2.mlstatic.com/fixture-rack-2.jpg";

// Synthetic data only: these prices and characteristics do not describe the live example.
function itemFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: "MLB1234567890", catalog_product_id: "MLB41676837", title: "Rack Fixture para TV",
    price: 1234.5, currency_id: "BRL", status: "active", available_quantity: 6, category_id: "MLB1000",
    attributes: [{ id: "BRAND", value_name: "Marca Fixture" }, { id: "MODEL", name: "Modelo", value_name: "Fixture" }],
    pictures: [{ id: "picture-1", secure_url: photo }, { id: "picture-2", url: photo2 }],
    variations: [
      { id: 100, price: 1234.5, available_quantity: 6, picture_ids: ["picture-1"], attribute_combinations: [{ id: "COLOR", name: "Cor", value_name: "Branco" }, { id: "MODEL", name: "Modelo", value_name: "Fixture A" }] },
      { id: 200, price: 1500, available_quantity: 0, picture_ids: ["picture-2"], attribute_combinations: [{ id: "COLOR", name: "Cor", value_name: "Natural" }] },
    ], ...overrides,
  };
}

function mockApi(itemOverrides: Record<string, unknown> = {}, catalogOverrides: Record<string, unknown> = {}) {
  const mock = vi.fn(async (input: URL | RequestInfo) => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.mercadolibre.com") throw new Error("Unexpected origin");
    if (url.pathname === "/products/MLB41676837") return Response.json({
      id: "MLB41676837", name: "Rack Fixture Catálogo", short_description: { content: "Descrição do catálogo." },
      pictures: [{ url: photo }], buy_box_winner: { item_id: "MLB1234567890" }, ...catalogOverrides,
    });
    if (url.pathname === "/items/MLB1234567890") return Response.json(itemFixture(itemOverrides));
    if (url.pathname === "/items/MLB1234567890/description") return Response.json({ plain_text: "Descrição real retornada pelo anúncio de teste." });
    if (url.pathname === "/categories/MLB1000") return Response.json({ id: "MLB1000", name: "Racks", path_from_root: [{ name: "Móveis" }, { name: "Racks" }] });
    throw new Error("Unexpected resource");
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

function structuredHtml(overrides: Record<string, unknown> = {}, extra = "", canonical = catalogUrl) {
  return `<html><head><title>Rack Fixture | Mercado Livre</title><link rel="canonical" href="${canonical}"></head><body>
    <script type="application/ld+json">${JSON.stringify({
      "@type": "Product", name: "Rack Fixture", url: catalogUrl, description: "Descrição Fixture", brand: { name: "Marca Fixture" },
      image: [photo], offers: { "@type": "Offer", url: catalogUrl, price: "1234.50", priceCurrency: "BRL", availability: "https://schema.org/InStock" }, ...overrides,
    })}</script>${extra}</body></html>`;
}

beforeEach(() => {
  vi.stubEnv("MERCADO_LIVRE_ACCESS_TOKEN", "");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("Mercado Livre: URL e páginas de bloqueio", () => {
  it("recupera o produto do parâmetro go sem visitar a verificação", async () => {
    vi.stubEnv("MERCADO_LIVRE_ACCESS_TOKEN", "ml-test-token");
    const fetchMock = mockApi();
    const preview = await previewProductFromUrl(verificationUrl);
    expect(preview.sourceUrl).toBe(catalogUrl);
    expect(fetchMock.mock.calls.every(([input]) => String(input).startsWith("https://api.mercadolibre.com/"))).toBe(true);
  });

  it.each([
    "https://www.mercadolivre.com.br/gz/account-verification",
    "https://www.mercadolivre.com.br/gz/account-verification?go=https://127.0.0.1/private",
    "https://www.mercadolivre.com.br/gz/account-verification?go=https://mercadolivre.com.br.evil.test/p/MLB41676837",
    "https://www.mercadolivre.com.br/gz/account-verification?go=https://user:password@www.mercadolivre.com.br/p/MLB41676837",
    "https://www.mercadolivre.com.br/gz/account-verification?go=javascript:alert(1)",
    "https://www.mercadolivre.com.br/login",
    "https://auth.mercadolivre.com.br/authorization",
    "https://www.mercadolivre.com.br/ofertas",
  ])("recusa link sem identidade de produto: %s", (url) => {
    expect(() => resolveMercadoLivreProductUrl(new URL(url))).toThrow(/link original/);
  });

  it("interrompe redirect para verificação antes de buscar a tela", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: verificationUrl } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(previewProductFromUrl(catalogUrl)).rejects.toMatchObject({ code: "verification-required" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["Verifique sua conta", "Login", "Captcha", "Access denied", "Confirme que você é humano"])("nunca importa a tela %s mesmo com JSON-LD", (title) => {
    const html = structuredHtml().replace("Rack Fixture | Mercado Livre", title);
    expect(() => parseProductHtmlWithAdapters(html, new URL(catalogUrl))).toThrow(/Nenhum dado/);
  });

  it("não transforma o título Mercado Livre e R$ 7,14 em produto", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><title>Mercado Livre</title><body>7,14</body></html>", { headers: { "content-type": "text/html" } })));
    await expect(previewProductFromUrl(catalogUrl)).rejects.toMatchObject({ code: "invalid-product-data" });
  });

  it("aceita redirect legítimo do mesmo produto e preserva a URL original", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: `${catalogUrl}?redirected=1` } }))
      .mockResolvedValueOnce(new Response(structuredHtml(), { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    expect((await previewProductFromUrl(catalogUrl)).sourceUrl).toBe(catalogUrl);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("não aceita redirecionamento para outro produto", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "/outro/p/MLB99999999" } }))
      .mockResolvedValueOnce(new Response(structuredHtml(), { headers: { "content-type": "text/html" } })));
    await expect(previewProductFromUrl(catalogUrl)).rejects.toMatchObject({ code: "invalid-product-data" });
  });
});

describe("Mercado Livre: API oficial", () => {
  beforeEach(() => { vi.stubEnv("MERCADO_LIVRE_ACCESS_TOKEN", "ml-test-token"); });

  it("prioriza a API e importa conteúdo, marca, todas as imagens, categoria e variantes reais", async () => {
    const fetchMock = mockApi();
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview).toMatchObject({ title: "Rack Fixture para TV", description: "Descrição real retornada pelo anúncio de teste.", brand: "Marca Fixture", category: "moveis", sourcePrice: 1234.5, sourceUrl: itemUrl, extraction: { adapter: "mercado-livre", sources: ["mercado-livre-api"] } });
    expect(preview.images.map((image) => image.url)).toEqual([photo, photo2]);
    expect(preview.variants).toHaveLength(2);
    expect(preview.variants[0]).toMatchObject({ label: "Branco / Fixture A", attributes: { Cor: "Branco", Modelo: "Fixture A" }, sourcePrice: 1234.5, stock: 6, imageUrl: photo });
    expect(preview.variants[1]).toMatchObject({ sourcePrice: 1500, availability: "OUT_OF_STOCK", stock: 0, imageUrl: photo2 });
    for (const call of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
      expect(call[0]).toMatch(/^https:\/\/api\.mercadolibre\.com\//);
      expect(call[0]).not.toContain("ml-test-token");
      expect(call[1]).toMatchObject({ cache: "no-store", redirect: "manual", headers: { authorization: "Bearer ml-test-token" } });
      expect(call[1].method ?? "GET").toBe("GET");
    }
  });

  it("resolve catálogo pela oferta em destaque e identifica a origem do custo", async () => {
    mockApi();
    const preview = await previewProductFromUrl(catalogUrl);
    expect(preview.sourcePrice).toBe(1234.5);
    expect(preview.sourceUrl).toBe(catalogUrl);
    expect(preview.warnings.join(" ")).toContain("oferta em destaque");
  });

  it("relaciona a hierarquia de categoria da API mesmo sem palavra-chave no título", async () => {
    mockApi({ title: "Cadeira Fixture" });
    expect((await previewProductFromUrl(itemUrl)).category).toBe("moveis");
  });

  it("respeita o anúncio selecionado por wid em vez de escolher outro vendedor", async () => {
    const fetchMock = mockApi({}, { buy_box_winner: { item_id: "MLB9999999999" } });
    const preview = await previewProductFromUrl(`${catalogUrl}?wid=MLB1234567890`);
    expect(preview.warnings.join(" ")).toContain("anúncio selecionado");
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("MLB9999999999"))).toBe(false);
  });

  it("mantém o catálogo sem custo se não houver oferta; não inventa variações dos filhos", async () => {
    const fetchMock = mockApi({}, { buy_box_winner: null, children_ids: ["MLB99999999"] });
    const preview = await previewProductFromUrl(catalogUrl);
    expect(preview.title).toBe("Rack Fixture Catálogo");
    expect(preview.sourcePrice).toBeUndefined();
    expect(preview.variants).toEqual([]);
    expect(preview.warnings.join(" ")).toContain("produtos filhos");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("recusa uma oferta em destaque pertencente a outro produto", async () => {
    mockApi({ catalog_product_id: "MLB99999999" });
    await expect(previewProductFromUrl(catalogUrl)).rejects.toMatchObject({ code: "invalid-product-data" });
  });

  it.each([[401, "authorization-required"], [403, "access-denied"], [404, "product-not-found"], [429, "rate-limited"], [500, "upstream-unavailable"]])("explica HTTP %s sem usar scraping como contorno", async (status, code) => {
    const fetchMock = vi.fn(async () => Response.json({ error: "synthetic upstream error" }, { status: Number(status) }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(previewProductFromUrl(itemUrl)).rejects.toMatchObject({ code });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("não encaminha o token em redirects da API", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location: "https://evil.test/collect" } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(previewProductFromUrl(itemUrl)).rejects.toMatchObject({ code: "upstream-unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "R$ 7,14", -1, 0])("não fabrica preço para valor ausente ou inválido: %s", async (value) => {
    mockApi({ price: value, variations: [] });
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview.sourcePrice).toBeUndefined();
    expect(preview.variants[0].sourcePrice).toBeUndefined();
  });

  it("não atribui preço geral a uma variante sem preço", async () => {
    mockApi({ variations: [{ id: 300, attribute_combinations: [{ name: "Cor", value_name: "Azul" }] }] });
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview.variants[0].sourcePrice).toBeUndefined();
    expect(previewToOfferVariants(preview, "BRL")[0]).toMatchObject({ costPrice: 0, sourcePriceMissing: true, salePrice: 0, manualPriceOverride: true, active: false, stock: 0, availability: "UNKNOWN" });
  });

  it("não converte moeda estrangeira em custo em reais", async () => {
    mockApi({ currency_id: "USD" });
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview.sourcePrice).toBeUndefined();
    expect(preview.variants.every((variant) => variant.sourcePrice == null)).toBe(true);
  });

  it("preserva todos os registros acima do limite do formulário com aviso de revisão", async () => {
    mockApi({ pictures: Array.from({ length: 35 }, (_, i) => ({ secure_url: `https://http2.mlstatic.com/fixture-${i}.jpg` })) });
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview.images).toHaveLength(35);
    expect(preview.warnings.join(" ")).toContain("limite de 30");
  });

  it("preserva dados parciais se a descrição falhar, sem preencher texto inventado", async () => {
    const fetchMock = mockApi();
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input) => String(input).endsWith("/description") ? Response.json({}, { status: 403 }) : original(input));
    const preview = await previewProductFromUrl(itemUrl);
    expect(preview.description).toBeUndefined();
    expect(preview.warnings.join(" ")).toContain("Descrição do anúncio indisponível");
    expect(preview.sourcePrice).toBe(1234.5);
  });

  it("não importa ID incorreto ou HTML de bloqueio retornado pela API", async () => {
    mockApi({ id: "MLB9999999999" });
    await expect(previewProductFromUrl(itemUrl)).rejects.toMatchObject({ code: "invalid-product-data" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<title>Login</title>", { headers: { "content-type": "text/html" } })));
    await expect(previewProductFromUrl(itemUrl)).rejects.toMatchObject({ code: "invalid-product-data" });
  });
});

describe("Mercado Livre: importação sem novas credenciais", () => {
  it("usa só Product/Offer e a galeria identificada, sem capturar parcelas ou recomendações", async () => {
    vi.stubEnv("MERCADO_PAGO_ACCESS_TOKEN", "mp-must-not-be-used");
    const fetchMock = vi.fn<(input: URL | RequestInfo, options?: RequestInit) => Promise<Response>>(async () => new Response(structuredHtml({}, `<p>12x R$ 7,14</p><img class="ui-pdp-image" data-zoom="${photo2}" src="${photo}"><img src="https://http2.mlstatic.com/recommended.jpg">`), { headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    const preview = await previewProductFromUrl(catalogUrl);
    expect(preview).toMatchObject({ title: "Rack Fixture", category: "moveis", sourcePrice: 1234.5, brand: "Marca Fixture" });
    expect(preview.images.map((image) => image.url)).toEqual([photo, photo2]);
    expect(preview.variants).toEqual([]);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("mp-must-not-be-used");
    expect(String(fetchMock.mock.calls[0][0])).toBe(catalogUrl);
  });

  it("não usa lowPrice de AggregateOffer nem números soltos como preço", () => {
    const preview = parseMercadoLivreHtml(structuredHtml({ offers: { "@type": "AggregateOffer", lowPrice: 7.14, highPrice: 9999, priceCurrency: "BRL" } }, "12x R$ 7,14"), new URL(catalogUrl));
    expect(preview.sourcePrice).toBeUndefined();
  });

  it("importa somente as cores e modelos presentes em hasVariant", () => {
    const preview = parseMercadoLivreHtml(structuredHtml({ hasVariant: [{ "@type": "Product", name: "Rack Branco", color: "Branco", model: "Fixture", image: photo2, offers: { "@type": "Offer", price: "1500.00", priceCurrency: "BRL" } }] }), new URL(catalogUrl));
    expect(preview.variants).toHaveLength(1);
    expect(preview.variants[0]).toMatchObject({ label: "Rack Branco", attributes: { color: "Branco", model: "Fixture" }, sourcePrice: 1500, imageUrl: photo2 });
    expect(preview.images.map((image) => image.url)).toEqual([photo, photo2]);
  });

  it("não mistura o produto com JSON-LD ou canonical de outra URL", () => {
    expect(() => parseMercadoLivreHtml(structuredHtml({ url: "https://www.mercadolivre.com.br/outro/p/MLB99999999" }), new URL(catalogUrl))).toThrow(/dados confiáveis/);
    expect(() => parseMercadoLivreHtml(structuredHtml({}, "", "https://www.mercadolivre.com.br/gz/account-verification"), new URL(catalogUrl))).toThrow(/dados confiáveis/);
  });

  it("mantém o preço de venda manual e não inventa estoque", () => {
    const preview = parseMercadoLivreHtml(structuredHtml(), new URL(catalogUrl));
    expect(previewToOfferVariants(preview, "BRL")[0]).toMatchObject({ costPrice: 1234.5, sourcePriceReference: 1234.5, salePrice: 0, manualPriceOverride: true, salePricePending: true, stock: 0, active: false });
  });

  it("deixa categoria desconhecida vazia para revisão", () => {
    const preview = parseMercadoLivreHtml(structuredHtml({ name: "Produto sem categoria reconhecida" }), new URL(catalogUrl));
    expect(preview.category).toBeUndefined();
    expect(preview.warnings.join(" ")).toContain("categoria manualmente");
  });

  it("retorna erro claro pelo endpoint sem expor credenciais nos logs", async () => {
    vi.stubEnv("MERCADO_LIVRE_ACCESS_TOKEN", "secret-ml-test-token");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "secret-ml-test-token" }, { status: 401 })));
    const response = await POST(new Request("https://noma.test/api/admin/product-url-preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: itemUrl }) }));
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body).toMatchObject({ code: "authorization-required", error: expect.stringContaining("renove MERCADO_LIVRE_ACCESS_TOKEN") });
    expect(JSON.stringify(body)).not.toContain("secret-ml-test-token");
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("secret-ml-test-token");
  });
});
