import "server-only";
import { compactText, extractCanonicalUrl, extractTags, jsonLdBlocks } from "@/lib/product-import/html";
import type { ImportedAvailability, ImportedProductImage, ImportedProductVariant, ProductUrlImportPreview } from "@/lib/product-import/types";
import { resolveProductCategory } from "@/lib/product-categories";

const PRODUCT_HOSTS = new Set(["mercadolivre.com.br", "www.mercadolivre.com.br", "produto.mercadolivre.com.br", "m.mercadolivre.com.br"]);
const API_ORIGIN = "https://api.mercadolibre.com";
const MAX_BYTES = 2_000_000;

const messages = {
  "invalid-product-url": "O link do Mercado Livre não identifica um produto. Cole o link original do anúncio, fora das telas de login ou verificação.",
  "verification-required": "O Mercado Livre bloqueou a consulta com uma tela de login, captcha ou verificação. Nenhum dado dessa tela foi importado. Para consultar pela API oficial, configure uma autorização própria do Mercado Livre (MERCADO_LIVRE_ACCESS_TOKEN).",
  "authorization-required": "A API do Mercado Livre recusou a autorização. Configure ou renove MERCADO_LIVRE_ACCESS_TOKEN com uma autorização própria do Mercado Livre. Credenciais do Mercado Pago não são utilizadas.",
  "access-denied": "A API do Mercado Livre negou acesso a este produto. Confira as permissões da aplicação e da conta autorizada; um token não garante acesso a anúncios de terceiros.",
  "rate-limited": "O Mercado Livre limitou as consultas. Aguarde e tente novamente.",
  "product-not-found": "O produto não foi encontrado no Mercado Livre ou não está mais disponível para consulta.",
  "invalid-product-data": "O Mercado Livre não retornou dados confiáveis deste produto. Nada foi importado. A consulta completa pela API oficial requer autorização própria do Mercado Livre (MERCADO_LIVRE_ACCESS_TOKEN).",
  "upstream-unavailable": "Não foi possível consultar o Mercado Livre agora. Tente novamente mais tarde; nenhum dado foi importado.",
} as const;

export class MercadoLivreImportError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = "MercadoLivreImportError";
  }
}

export function isMercadoLivreUrl(url: URL) {
  return ["mercadolivre.com.br", "mercadolivre.com"].some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
}

function productIdentity(url: URL): { kind: "products" | "items"; id: string } | undefined {
  if (!PRODUCT_HOSTS.has(url.hostname) || url.username || url.password || url.port || !["https:", "http:"].includes(url.protocol)) return;
  const catalog = url.pathname.match(/\/p\/(MLB\d+)(?:\/|$)/i);
  if (catalog) return { kind: "products", id: catalog[1].toUpperCase() };
  const item = url.pathname.match(/^\/(MLB-?\d+)(?:-|\/|$)/i);
  if (item) return { kind: "items", id: item[1].replace("-", "").toUpperCase() };
}

export function assertMercadoLivreProductUrl(url: URL) {
  if (!productIdentity(url)) throw new MercadoLivreImportError("verification-required");
}

// Recover only an explicit product URL; never visit the verification page or arbitrary `go` targets.
export function resolveMercadoLivreProductUrl(input: URL) {
  let url = input;
  for (let depth = 0; depth < 3; depth++) {
    if (productIdentity(url)) return url;
    if (!PRODUCT_HOSTS.has(url.hostname) || !/^\/gz\/account-verification\/?$/i.test(url.pathname)) break;
    const target = url.searchParams.get("go");
    if (!target) break;
    try { url = new URL(target); } catch { break; }
  }
  throw new MercadoLivreImportError("invalid-product-url");
}

type FetchHtml = (url: URL) => Promise<{ url: URL; html: string }>;

export async function previewMercadoLivreProduct(input: URL, fetchHtml: FetchHtml): Promise<ProductUrlImportPreview> {
  const url = resolveMercadoLivreProductUrl(input);
  const token = process.env.MERCADO_LIVRE_ACCESS_TOKEN?.trim();
  if (token) return previewFromApi(url, token);
  try {
    const fetched = await fetchHtml(url);
    assertMercadoLivreProductUrl(fetched.url);
    return parseMercadoLivreHtml(fetched.html, url, fetched.url);
  } catch (error) {
    if (error instanceof MercadoLivreImportError) throw error;
    throw new MercadoLivreImportError("upstream-unavailable");
  }
}

async function apiGet(path: string, token: string): Promise<Record<string, unknown>> {
  // Paths are constructed solely from validated IDs. Never forward this header to a redirect.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const response = await fetch(`${API_ORIGIN}${path}`, {
      cache: "no-store", redirect: "manual", signal: controller.signal,
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
    });
    if (response.status === 401) throw new MercadoLivreImportError("authorization-required");
    if (response.status === 403) throw new MercadoLivreImportError("access-denied");
    if (response.status === 404) throw new MercadoLivreImportError("product-not-found");
    if (response.status === 429) throw new MercadoLivreImportError("rate-limited");
    if (!response.ok) throw new MercadoLivreImportError("upstream-unavailable");
    if (!response.headers.get("content-type")?.includes("application/json")) throw new MercadoLivreImportError("invalid-product-data");
    const reader = response.body?.getReader();
    if (!reader) throw new MercadoLivreImportError("invalid-product-data");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BYTES) throw new MercadoLivreImportError("invalid-product-data");
        chunks.push(value);
      }
    } finally { await reader.cancel(); }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new MercadoLivreImportError("invalid-product-data"); }
    if (!data || typeof data !== "object" || Array.isArray(data) || object(data).error) throw new MercadoLivreImportError("invalid-product-data");
    return object(data);
  } catch (error) {
    if (error instanceof MercadoLivreImportError) throw error;
    throw new MercadoLivreImportError("upstream-unavailable");
  } finally { clearTimeout(timer); }
}

async function previewFromApi(url: URL, token: string): Promise<ProductUrlImportPreview> {
  const identity = productIdentity(url)!;
  const data = await apiGet(`/${identity.kind}/${identity.id}?include_attributes=all`, token);
  if (data.id !== identity.id) throw new MercadoLivreImportError("invalid-product-data");
  const preview = emptyPreview(url, "mercado-livre-api");
  const catalog = identity.kind === "products" ? data : {};
  let item = identity.kind === "items" ? data : {};
  if (identity.kind === "products") {
    const selectedId = url.searchParams.get("wid");
    if (selectedId && !/^MLB\d+$/.test(selectedId)) throw new MercadoLivreImportError("invalid-product-url");
    const winnerId = selectedId ?? string(object(catalog.buy_box_winner).item_id);
    if (winnerId && /^MLB\d+$/.test(winnerId)) {
      try {
        item = await apiGet(`/items/${winnerId}?include_attributes=all`, token);
        if (item.id !== winnerId || item.catalog_product_id !== identity.id) throw new MercadoLivreImportError("invalid-product-data");
        preview.warnings.push(selectedId
          ? "Link de catálogo: custo, estoque e variações correspondem ao anúncio selecionado no link."
          : "Link de catálogo: custo, estoque e variações correspondem à oferta em destaque retornada pelo Mercado Livre e podem mudar de vendedor.");
      } catch (error) {
        if (!(error instanceof MercadoLivreImportError) || error.code === "invalid-product-data") throw error;
        preview.warnings.push(`${error.message} Os dados disponíveis do catálogo foram preservados, sem estimar custo ou estoque.`);
        item = {};
      }
    } else {
      preview.warnings.push("O catálogo não informou uma oferta em destaque. Nenhum preço ou estoque foi estimado; use a URL de um anúncio específico para consultar uma oferta.");
    }
    if (array(catalog.children_ids).length) preview.warnings.push("Este catálogo agrupa outros produtos. As opções dos produtos filhos não foram convertidas em variações; consulte o link específico de cada opção.");
  }
  preview.title = string(item.title) ?? string(catalog.name);
  preview.description = string(object(catalog.short_description).content);
  const attributes = [...array(item.attributes), ...array(catalog.attributes)].map(object);
  preview.brand = attributeValue(attributes.find((attribute) => attribute.id === "BRAND"));
  preview.sku = attributeValue(attributes.find((attribute) => attribute.id === "SELLER_SKU")) ?? string(item.id) ?? identity.id;
  preview.images = uniqueImages([...pictures(item.pictures), ...pictures(catalog.pictures)]);
  preview.currency = item.currency_id === "BRL" ? "BRL" : undefined;
  preview.sourcePrice = preview.currency ? price(item.price) : undefined;
  preview.availability = itemAvailability(item);
  preview.variants = array(item.variations).map(object).map((variation): ImportedProductVariant => {
    const attributes = attributeMap(variation.attribute_combinations);
    const pictureId = array(variation.picture_ids)[0];
    const picture = array(item.pictures).map(object).find((entry) => entry.id === pictureId);
    const stock = quantity(variation.available_quantity);
    return {
      label: Object.values(attributes).join(" / ") || `Variação ${string(variation.id) ?? "sem identificação"}`,
      sku: attributeValue(array(variation.attributes).map(object).find((attribute) => attribute.id === "SELLER_SKU")) ?? string(variation.id),
      attributes,
      sourcePrice: preview.currency ? price(variation.price) : undefined,
      currency: preview.currency,
      stock,
      availability: item.status === "active" ? stock === 0 ? "OUT_OF_STOCK" : stock == null ? "UNKNOWN" : "AVAILABLE" : preview.availability,
      sourceUrl: url.toString(),
      imageUrl: picture ? pictures([picture])[0]?.url : undefined,
    };
  });
  if (!preview.variants.length && string(item.id)) {
    const selectedAttributes = attributeMap(attributes.filter((attribute) => ["COLOR", "MODEL", "SIZE"].includes(String(attribute.id))));
    preview.variants = [{
      label: Object.values(selectedAttributes).join(" / ") || preview.title || "Oferta consultada",
      sku: preview.sku, attributes: selectedAttributes, sourcePrice: preview.sourcePrice, currency: preview.currency,
      stock: quantity(item.available_quantity), availability: preview.availability,
      sourceUrl: url.toString(), imageUrl: preview.images[0]?.url,
    }];
  }
  if (string(item.id)) {
    try {
      const description = await apiGet(`/items/${item.id}/description`, token);
      preview.description = string(description.plain_text) ?? preview.description;
    } catch (error) {
      if (!(error instanceof MercadoLivreImportError)) throw error;
      preview.warnings.push(`Descrição do anúncio indisponível. ${error.message}`);
    }
  }
  const categoryId = string(item.category_id) ?? string(object(catalog.buy_box_winner).category_id);
  let categoryName: string | undefined;
  if (categoryId && /^MLB\d+$/.test(categoryId)) {
    try {
      const category = await apiGet(`/categories/${categoryId}`, token);
      if (category.id === categoryId) {
        const names = array(category.path_from_root).flatMap((entry) => string(object(entry).name) ?? []);
        categoryName = [...names].reverse().find((name) => resolveProductCategory({ title: "", category: name }))
          ?? (names.join(" / ") || string(category.name));
      }
    } catch (error) {
      if (!(error instanceof MercadoLivreImportError)) throw error;
      preview.warnings.push("A categoria de origem não pôde ser consultada; revise a categoria sugerida pelo nome do produto.");
    }
  }
  return finishPreview(preview, categoryName);
}

export function parseMercadoLivreHtml(html: string, sourceUrl: URL, fetchedUrl = sourceUrl): ProductUrlImportPreview {
  assertMercadoLivreProductUrl(fetchedUrl);
  const sourceIdentity = productIdentity(sourceUrl);
  if (!sourceIdentity || productIdentity(fetchedUrl)?.id !== sourceIdentity.id) throw new MercadoLivreImportError("invalid-product-data");
  const heading = [...extractTags(html, "title"), ...extractTags(html, "h1")].map((tag) => compactText(tag.inner) ?? "").join(" ");
  const blockedHeading = /captcha|verifi(?:ca|que)|acess[oe].*(?:conta|negado)|inici[ae].*sess[aã]o|entrar.*conta|login|access denied|robot|confirme.*(?:identidade|humano)/i;
  if (blockedHeading.test(heading) || extractTags(html, "form").some((tag) => /login|account-verification|captcha/i.test(tag.attrs.action ?? ""))) {
    throw new MercadoLivreImportError("verification-required");
  }
  const canonical = extractCanonicalUrl(html, fetchedUrl);
  if (canonical && !matchesProduct(canonical, sourceIdentity.id)) throw new MercadoLivreImportError("invalid-product-data");
  const nodes = jsonLdBlocks(html).flatMap(graphNodes);
  const product = nodes.find((node) => {
    if (!hasType(node, "Product") || !string(node.name)) return false;
    const identityUrl = string(node.url) ?? string(node["@id"]);
    return identityUrl ? matchesProduct(identityUrl.split("#")[0], sourceIdentity.id) : Boolean(canonical);
  });
  if (!product) throw new MercadoLivreImportError("invalid-product-data");
  const preview = emptyPreview(sourceUrl, "mercado-livre-json-ld");
  preview.title = string(product.name);
  preview.description = string(product.description);
  preview.brand = string(object(product.brand).name) ?? string(product.brand);
  preview.sku = string(product.sku) ?? string(product.productID);
  const offer = array(product.offers).map(object).find((entry) => hasType(entry, "Offer") && (!entry.url || matchesProduct(string(entry.url) ?? "", sourceIdentity.id)));
  preview.currency = offer?.priceCurrency === "BRL" ? "BRL" : undefined;
  preview.sourcePrice = preview.currency ? price(offer?.price) : undefined;
  preview.availability = schemaAvailability(offer?.availability);
  preview.images = uniqueImages([
    ...structuredImages(product.image),
    ...extractTags(html, "img").filter((tag) => tag.attrs.class?.split(/\s+/).includes("ui-pdp-image"))
      .flatMap((tag) => structuredImages(tag.attrs["data-zoom"] || tag.attrs["data-src"] || tag.attrs.src)),
  ]);
  preview.variants = array(product.hasVariant).map(object).filter((variant) => hasType(variant, "Product") && string(variant.name)).map((variant) => {
    const offer = array(variant.offers).map(object).find((entry) => hasType(entry, "Offer"));
    return {
      label: string(variant.name)!, sku: string(variant.sku),
      attributes: Object.fromEntries(["color", "model", "size"].flatMap((key) => string(variant[key]) ? [[key, string(variant[key])!]] : [])),
      currency: offer?.priceCurrency === "BRL" ? "BRL" : undefined,
      sourcePrice: offer?.priceCurrency === "BRL" ? price(offer.price) : undefined,
      availability: schemaAvailability(offer?.availability),
      sourceUrl: sourceUrl.toString(), imageUrl: structuredImages(variant.image)[0]?.url,
    };
  });
  preview.images = uniqueImages([...preview.images, ...array(product.hasVariant).flatMap((variant) => structuredImages(object(variant).image))]);
  preview.warnings.push("Consulta sem autorização da API: somente dados estruturados e imagens da galeria identificada foram importados. A página pode omitir descrição, imagens e variações. Para a consulta pela API oficial, configure MERCADO_LIVRE_ACCESS_TOKEN.");
  return finishPreview(preview, string(product.category));
}

function finishPreview(preview: ProductUrlImportPreview, category?: string) {
  if (!preview.title || /^(?:mercado\s*livre|login|captcha)$/i.test(preview.title)) throw new MercadoLivreImportError("invalid-product-data");
  preview.title = compactText(preview.title)?.slice(0, 300);
  preview.description = compactText(preview.description)?.slice(0, 30_000);
  preview.brand = compactText(preview.brand)?.slice(0, 120);
  preview.category = resolveProductCategory({ title: preview.title ?? "", category }) ?? undefined;
  if (!preview.category) preview.warnings.push("Não foi possível relacionar este produto a uma categoria da NOMA. Selecione a categoria manualmente.");
  if (!preview.description) preview.warnings.push("Descrição não disponibilizada pela origem; preencha manualmente.");
  if (!preview.brand) preview.warnings.push("Marca não disponibilizada pela origem; revise manualmente.");
  if (preview.sourcePrice == null) preview.warnings.push("Preço de referência não disponibilizado em BRL; nenhum valor foi estimado. Preencha o custo manualmente.");
  if (!preview.images.length) preview.warnings.push("Nenhuma imagem de produto foi disponibilizada; adicione imagens manualmente.");
  if (!preview.variants.length) preview.warnings.push("Nenhuma variação real foi disponibilizada. A opção Padrão do formulário não representa cores ou modelos adicionais.");
  if (!preview.variants.length || preview.variants.some((variant) => variant.stock == null)) preview.warnings.push("O estoque não foi informado para todas as opções. Revise o estoque antes de ativar as variantes.");
  if (preview.images.length > 30) preview.warnings.push("A origem disponibilizou mais de 30 imagens. Todas estão na prévia; revise a seleção para respeitar o limite de 30 imagens da NOMA.");
  if (preview.variants.length > 200) preview.warnings.push("A origem disponibilizou mais de 200 variações. Revise a seleção para respeitar o limite de 200 variações da NOMA.");
  preview.warnings.push("O preço do Mercado Livre é apenas referência de custo. Revise os dados e defina manualmente o preço de venda da NOMA antes de criar o produto.");
  return preview;
}

function emptyPreview(url: URL, source: string): ProductUrlImportPreview {
  return { sourceUrl: url.toString(), availability: "UNKNOWN", images: [], variants: [], warnings: [], extraction: { domain: url.hostname, adapter: "mercado-livre", sources: [source] } };
}

function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function array(value: unknown): unknown[] { return value == null ? [] : Array.isArray(value) ? value : [value]; }
function string(value: unknown): string | undefined { return typeof value === "string" ? compactText(value) : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined; }
function price(value: unknown) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^\d+(?:\.\d{1,2})?$/.test(value))) return;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
function quantity(value: unknown) { return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined; }
function attributeValue(value: unknown) { const attribute = object(value); return string(attribute.value_name) ?? (array(attribute.values).map((entry) => string(object(entry).name)).filter(Boolean).join(" / ") || undefined); }
function attributeMap(values: unknown): Record<string, string> {
  return Object.fromEntries(array(values).map(object).flatMap((attribute) => {
    const key = string(attribute.name) ?? string(attribute.id);
    const value = attributeValue(attribute);
    return key && value ? [[key, value]] : [];
  }));
}
function imageUrl(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port || !(url.hostname === "mlstatic.com" || url.hostname.endsWith(".mlstatic.com"))) return;
    url.protocol = "https:";
    return url.toString();
  } catch { return; }
}
function pictures(value: unknown): ImportedProductImage[] {
  return array(value).map(object).flatMap((picture) => {
    const url = imageUrl(picture.secure_url) ?? imageUrl(picture.url);
    return url ? [{ url, source: "adapter" as const }] : [];
  });
}
function structuredImages(value: unknown): ImportedProductImage[] {
  return array(value).flatMap((image) => {
    const url = imageUrl(typeof image === "string" ? image : object(image).url ?? object(image).contentUrl);
    return url ? [{ url, source: "json-ld" as const }] : [];
  });
}
function uniqueImages(images: ImportedProductImage[]) { return [...new Map(images.map((image) => [image.url, image])).values()]; }
function itemAvailability(item: Record<string, unknown>): ImportedAvailability {
  if (["closed", "paused", "inactive"].includes(String(item.status))) return "OUT_OF_STOCK";
  if (item.status !== "active") return "UNKNOWN";
  const stock = quantity(item.available_quantity);
  return stock === 0 ? "OUT_OF_STOCK" : stock == null ? "UNKNOWN" : "AVAILABLE";
}
function schemaAvailability(value: unknown): ImportedAvailability {
  const status = string(value)?.split("/").pop();
  return status === "InStock" ? "AVAILABLE" : ["OutOfStock", "SoldOut", "Discontinued"].includes(status ?? "") ? "OUT_OF_STOCK" : status === "PreOrder" ? "PREORDER" : "UNKNOWN";
}
function hasType(node: Record<string, unknown>, type: string) { return array(node["@type"]).some((value) => value === type || value === `https://schema.org/${type}`); }
function graphNodes(value: unknown): Record<string, unknown>[] { return array(value).flatMap((entry) => { const node = object(entry); return [node, ...array(node["@graph"]).map(object)]; }); }
function matchesProduct(value: string, id: string) { try { return productIdentity(new URL(value))?.id === id; } catch { return false; } }
