import "server-only";
import { isIP } from "node:net";
import type { CatalogProduct } from "@/lib/catalog";
import { productImageStorageFields } from "@/lib/product-image-storage";

// Free-form source text is not a trusted metadata boundary. Reject suspicious
// fields whole, rather than attempting to redact only a value inside them.
const privateText = /(?:costPrice|internalNotes|supplierId|sourceUrl|DATABASE_URL|api[_ -]?key|access[_ -]?token|bearer\s|password|senha|segredo|credencia|fornecedor|supplier|margem|margin|custo\s*(?:interno|de\s+compra|:|=)|pre[cç]o\s*(?:de\s*)?(?:custo|compra)|nota[s]?\s+interna|observa[cç][aã]o\s+interna|-----BEGIN|postgres(?:ql)?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|https?:\/\/|www\.|eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.)/i;

export function publicText(value: string | null | undefined, maxLength: number): string | null {
  if (!value || value.length > maxLength || privateText.test(value)) return null;
  if (/\b(?:custo|cost|token|secret|internal|intern[oa]s?|admin|cliente|customer|cpf|cnpj)\b/i.test(value)) return null;
  if (/[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/.test(value)) return null;
  // Reject markup/entities rather than interpreting untrusted HTML in a client.
  if (/[<>]|&(?:#\w+|[a-z]+);/i.test(value)) return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() || null;
}

export function httpsOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) || !hostname.includes(".") || /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(hostname)) return null;
    return url.origin;
  } catch { return null; }
}

export function imagePolicy() {
  const origin = httpsOrigin(process.env.NEXT_PUBLIC_SITE_URL?.trim());
  const allowed = new Set<string>();
  if (origin) allowed.add(origin);
  for (const item of (process.env.CATALOG_IMAGE_ORIGINS ?? "").split(",")) {
    const extra = httpsOrigin(item.trim());
    if (extra) allowed.add(extra);
  }
  return { origin, allowed };
}

type ImagePolicy = ReturnType<typeof imagePolicy>;
export function publicImageUrl(value: string | null, policy: ImagePolicy) {
  if (!value || value.length > 2048 || /[\\\u0000-\u0020]/.test(value)) return null;
  try {
    const url = policy.origin ? new URL(value, policy.origin) : new URL(value);
    const isStoredProductImage = !url.port && productImageStorageFields(url.href).storageStatus === "STORED";
    if (url.protocol !== "https:" || url.username || url.password || (!policy.allowed.has(url.origin) && !isStoredProductImage)) return null;
    // Signed URLs, arbitrary query metadata and private paths are not public assets.
    const path = decodeURIComponent(url.pathname);
    if (/\/images\/noma\/products\.webp$/i.test(path) || /(?:^|\/)(?:api|admin|private)(?:\/|$)/i.test(path)) return null;
    if (url.search || url.hash || privateText.test(path)) return null;
    return url.href;
  } catch { return null; }
}

function price(value: number | null): number {
  if (value == null || !Number.isFinite(value) || value < 0) throw new Error("Invalid catalog price");
  return value;
}

function promotion(sellingPrice: number, compareAt: number | null) {
  const compareAtPrice = compareAt != null && Number.isFinite(compareAt) && compareAt > sellingPrice ? compareAt : null;
  return {
    compareAtPrice,
    discountPercent: compareAtPrice == null || sellingPrice === 0 ? null : Math.round((1 - sellingPrice / compareAtPrice) * 100),
  };
}

function availability(value: string, stock: number) {
  if (!["AVAILABLE", "OUT_OF_STOCK", "PREORDER", "UNKNOWN"].includes(value)) throw new Error("Invalid catalog availability");
  return { availability: value, inStock: value === "AVAILABLE" && stock > 0 };
}

export function catalogProduct(product: CatalogProduct, policy: ImagePolicy, detail = false) {
  if (product.market !== "BR" || product.currency !== "BRL") throw new Error("Invalid catalog market");
  const title = publicText(product.title, 300);
  if (!title) throw new Error("Invalid public title");
  const sellingPrice = price(product.sellingPrice);
  const images = product.images.slice(0, 30).flatMap((image) => {
    const url = publicImageUrl(image.url, policy);
    return url ? [{ url, alt: publicText(image.alt, 300) }] : [];
  });
  const summary = {
    id: product.id,
    productId: product.productId,
    slug: product.slug,
    title,
    market: "BR" as const,
    currency: "BRL" as const,
    sellingPrice,
    ...promotion(sellingPrice, product.compareAtPrice),
    ...availability(product.availability, product.stock),
    image: images[0] ?? null,
    category: { id: product.category.id, slug: product.category.slug, name: publicText(product.category.name, 120) },
  };
  if (!detail) return summary;
  return {
    ...summary,
    shortDescription: publicText(product.shortDescription, 800),
    description: publicText(product.description, 30_000),
    images,
    variants: product.variants.filter((variant) => variant.availability !== "REMOVED").map((variant) => {
      const salePrice = price(variant.salePrice);
      return {
        id: variant.id,
        label: publicText(variant.label, 300),
        salePrice,
        ...promotion(salePrice, variant.compareAtPrice),
        ...availability(variant.availability, variant.stock),
        imageUrl: publicImageUrl(variant.imageUrl, policy),
        isDefault: variant.isDefault,
      };
    }),
    colorMaterialOptions: product.colorMaterialOptions.flatMap((option) => {
      const colorHex = option.colorHex && /^#[\da-f]{6}$/i.test(option.colorHex) ? option.colorHex : null;
      const textureImageUrl = publicImageUrl(option.textureImageUrl, policy);
      return colorHex || textureImageUrl ? [{ id: option.id, name: publicText(option.name, 120), colorHex, textureImageUrl }] : [];
    }),
  };
}
