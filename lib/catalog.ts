import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import type { Market } from "@/lib/market";
import { getProductDisplayTitle } from "@/lib/product-display";
import { PRODUCT_CATEGORY_SLUGS } from "@/lib/product-categories";
import { imageDedupeKey } from "@/lib/product-gallery-images";
import { isDisplayableColorMaterialOption, publicTextureImageUrl } from "@/lib/product-color-material-options";
import { publicProductAttributes, type PublicProductAttributeValue } from "@/lib/public-product-attributes";
import type { ProductFilters } from "@/lib/validation/product";

const offerSelect = {
  id: true,
  market: true,
  sku: true,
  title: true,
  slug: true,
  shortDescription: true,
  description: true,
  images: true,
  sellingPrice: true,
  compareAtPrice: true,
  discountPercent: true,
  currency: true,
  stockQuantity: true,
  availability: true,
  shippingCost: true,
  estimatedDelivery: true,
  estimatedDeliveryMinDays: true,
  estimatedDeliveryMaxDays: true,
  active: true,
  featured: true,
  popularityScore: true,
  updatedAt: true,
  productId: true,
  variants: {
    where: { active: true },
    select: {
      id: true, label: true, sku: true, attributes: true, salePrice: true, compareAtPrice: true,
      stock: true, availability: true, imageUrl: true, isDefault: true, position: true,
    },
    orderBy: [{ position: "asc" as const }, { createdAt: "asc" as const }],
  },
  product: {
    select: {
      id: true,
      sku: true,
      slug: true,
      title: true,
      shortDescription: true,
      description: true,
      subcategory: true,
      attributes: true,
      rating: true,
      reviewCount: true,
      installmentText: true,
      hasColorMaterialOptions: true,
      updatedAt: true,
      categoryId: true,
      brandId: true,
      category: { select: { id: true, name: true, slug: true } },
      brand: { select: { id: true, name: true, slug: true } },
      images: { select: { id: true, url: true, alt: true, position: true, isPrimary: true }, orderBy: [{ isPrimary: "desc" as const }, { position: "asc" as const }] },
      colorMaterialOptions: {
        select: { id: true, name: true, colorHex: true, textureImageUrl: true },
        orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
      },
      variants: {
        where: { active: true },
        select: { id: true, sku: true, title: true, options: true, sellingPrice: true, stock: true },
        orderBy: { createdAt: "asc" as const },
      },
    },
  },
} satisfies Prisma.ProductMarketOfferSelect;

type PublicOfferRow = Prisma.ProductMarketOfferGetPayload<{ select: typeof offerSelect }>;

// API-only bounds. Existing storefront queries retain their current behavior.
const apiOfferSelect = {
  ...offerSelect,
  variants: { ...offerSelect.variants, take: 201 },
  product: { select: {
    ...offerSelect.product.select,
    images: { ...offerSelect.product.select.images, take: 30 },
    colorMaterialOptions: { ...offerSelect.product.select.colorMaterialOptions, take: 61 },
    variants: { ...offerSelect.product.select.variants, take: 201 },
  } },
} satisfies Prisma.ProductMarketOfferSelect;

function toApiCatalogProduct(offer: PublicOfferRow) {
  // Do not silently resolve a different default variant if a relation exceeds its limit.
  if (offer.variants.length > 200 || offer.product.variants.length > 200 || offer.product.colorMaterialOptions.length > 60) {
    throw new Error("Catalog relation limit exceeded");
  }
  return toPublicProduct(offer);
}

export interface CatalogProduct {
  id: string;
  productId: string;
  market: Market;
  sku: string;
  slug: string;
  title: string;
  shortDescription: string | null;
  description: string | null;
  subcategory: string | null;
  sellingPrice: number | null;
  compareAtPrice: number | null;
  discountPercent: number | null;
  currency: string;
  stock: number;
  availability: string;
  shippingCost: number | null;
  estimatedDelivery: string | null;
  attributes: Record<string, PublicProductAttributeValue>;
  badge: string | null;
  sprite: { column: number; row: number } | null;
  featured: boolean;
  rating: number | null;
  reviewCount: number | null;
  installmentText: string | null;
  updatedAt: Date;
  categoryId: string;
  brandId: string | null;
  category: { id: string; name: string; slug: string };
  brand: { id: string; name: string; slug: string } | null;
  images: Array<{ id: string; url: string; alt: string | null; position: number }>;
  variants: CatalogProductVariant[];
  colorMaterialOptions: CatalogProductColorMaterialOption[];
}

export interface CatalogProductColorMaterialOption {
  id: string;
  name: string | null;
  colorHex: string | null;
  textureImageUrl: string | null;
}

export interface CatalogProductVariant {
  id: string;
  label: string;
  sku: string | null;
  attributes: Record<string, PublicProductAttributeValue>;
  salePrice: number;
  compareAtPrice: number | null;
  stock: number;
  availability: string;
  imageUrl: string | null;
  isDefault: boolean;
}

function publicWhere(filters: ProductFilters, market: Market): Prisma.ProductMarketOfferWhereInput {
  const query = filters.q?.trim();
  return {
    market,
    active: true,
    sellingPrice: { not: null },
    availability: { not: "REMOVED" },
    product: {
      active: true,
      archivedAt: null,
      ...(filters.category ? { category: { slug: filters.category } } : {}),
      ...(filters.brand.length ? { brand: { slug: { in: filters.brand } } } : {}),
      ...(filters.minRating != null ? { rating: { gte: filters.minRating } } : {}),
      ...(filters.minDiscount != null ? { discountPercent: { gte: filters.minDiscount } } : {}),
    },
    ...(filters.supplier.length ? { supplier: { slug: { in: filters.supplier } } } : {}),
    ...(filters.minPrice != null || filters.maxPrice != null ? {
      sellingPrice: {
        not: null,
        ...(filters.minPrice != null ? { gte: filters.minPrice } : {}),
        ...(filters.maxPrice != null ? { lte: filters.maxPrice } : {}),
      },
    } : {}),
    ...(filters.available ? { availability: "AVAILABLE", stockQuantity: { gt: 0 } } : {}),
    ...(query ? {
      OR: [
        { title: { contains: query, mode: "insensitive" } },
        { shortDescription: { contains: query, mode: "insensitive" } },
        { description: { contains: query, mode: "insensitive" } },
        { product: { title: { contains: query, mode: "insensitive" } } },
        { product: { shortDescription: { contains: query, mode: "insensitive" } } },
        { product: { description: { contains: query, mode: "insensitive" } } },
        { product: { brand: { name: { contains: query, mode: "insensitive" } } } },
        { product: { category: { name: { contains: query, mode: "insensitive" } } } },
      ],
    } : {}),
  };
}

const sofaProductMatch: Prisma.ProductMarketOfferWhereInput = {
  OR: [
    { title: { contains: "sofa", mode: "insensitive" } },
    { title: { contains: "sofá", mode: "insensitive" } },
    { title: { contains: "padova", mode: "insensitive" } },
    { product: { title: { contains: "sofa", mode: "insensitive" } } },
    { product: { title: { contains: "sofá", mode: "insensitive" } } },
    { product: { title: { contains: "padova", mode: "insensitive" } } },
    { product: { subcategory: { contains: "sofa", mode: "insensitive" } } },
    { product: { subcategory: { contains: "sofá", mode: "insensitive" } } },
    { product: { category: { name: { contains: "sofa", mode: "insensitive" } } } },
    { product: { category: { name: { contains: "sofá", mode: "insensitive" } } } },
    { product: { category: { slug: { contains: "sofa", mode: "insensitive" } } } },
  ],
};

function productOrder(sort: ProductFilters["sort"]): Prisma.ProductMarketOfferOrderByWithRelationInput[] {
  switch (sort) {
    case "price-asc": return [{ sellingPrice: "asc" }, { popularityScore: "desc" }];
    case "price-desc": return [{ sellingPrice: "desc" }, { popularityScore: "desc" }];
    case "discount": return [{ discountPercent: "desc" }, { popularityScore: "desc" }];
    case "rating": return [{ product: { rating: "desc" } }, { product: { reviewCount: "desc" } }];
    case "newest": return [{ createdAt: "desc" }];
    default: return [{ featured: "desc" }, { popularityScore: "desc" }];
  }
}

export async function getHomeData({ market }: { market: Market }) {
  const products = await db.productMarketOffer.findMany({
    where: { market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" }, product: { active: true, archivedAt: null } },
    select: offerSelect,
    orderBy: [{ featured: "desc" }, { popularityScore: "desc" }, { createdAt: "desc" }],
  });
  return { products: products.map(toPublicProduct) };
}

export async function getSofaProducts({ market = "BR" }: { market?: Market } = {}) {
  const products = await db.productMarketOffer.findMany({
    where: {
      market,
      active: true,
      sellingPrice: { not: null },
      availability: { not: "REMOVED" },
      product: { active: true, archivedAt: null },
      ...sofaProductMatch,
    },
    select: offerSelect,
    orderBy: [{ featured: "desc" }, { popularityScore: "desc" }, { createdAt: "desc" }],
  });
  return products.map(toPublicProduct);
}

export async function getCollectionProducts({ market = "BR", take = 12 }: { market?: Market; take?: number } = {}) {
  const sofas = await db.productMarketOffer.findMany({
    where: {
      market,
      active: true,
      sellingPrice: { not: null },
      availability: { not: "REMOVED" },
      product: { active: true, archivedAt: null },
      ...sofaProductMatch,
    },
    select: offerSelect,
    orderBy: [{ featured: "desc" }, { popularityScore: "desc" }, { createdAt: "desc" }],
    take,
  });
  const remaining = Math.max(0, take - sofas.length);
  if (!remaining) return sofas.map(toPublicProduct);

  const otherProducts = await db.productMarketOffer.findMany({
    where: {
      id: { notIn: sofas.map((product) => product.id) },
      market,
      active: true,
      sellingPrice: { not: null },
      availability: { not: "REMOVED" },
      product: { active: true, archivedAt: null },
    },
    select: offerSelect,
    orderBy: [{ featured: "desc" }, { popularityScore: "desc" }, { createdAt: "desc" }],
    take: remaining,
  });

  return [...sofas, ...otherProducts].map(toPublicProduct);
}

export async function listProducts(filters: ProductFilters, market: Market, options: { publicApi?: boolean; sofas?: boolean } = {}) {
  const where: Prisma.ProductMarketOfferWhereInput = {
    ...publicWhere(filters, market),
    ...(options.sofas ? { AND: [sofaProductMatch] } : {}),
  };
  const skip = (filters.page - 1) * filters.pageSize;
  const orderBy = productOrder(filters.sort);
  if (options.publicApi) {
    if (filters.sort === "relevance") orderBy.push({ createdAt: "desc" });
    orderBy.push({ id: "asc" });
  }
  const [products, total, brands] = await Promise.all([
    db.productMarketOffer.findMany({ where, select: options.publicApi ? apiOfferSelect : offerSelect, orderBy, skip, take: filters.pageSize }),
    db.productMarketOffer.count({ where }),
    options.publicApi ? Promise.resolve([]) : db.brand.findMany({
      where: { products: { some: { active: true, archivedAt: null, offers: { some: { market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" } } }, ...(filters.category ? { category: { slug: filters.category } } : {}) } } },
      select: { name: true, slug: true, _count: { select: { products: true } } },
      orderBy: { name: "asc" },
    }),
  ]);
  return {
    products: products.map(options.publicApi ? toApiCatalogProduct : toPublicProduct),
    total,
    brands: brands.map((brand) => ({ ...brand, _count: { products: brand._count.products } })),
    totalPages: Math.max(1, Math.ceil(total / filters.pageSize)),
  };
}

export async function getCategory(slug: string, market?: Market) {
  return db.category.findFirst({
    where: { slug, ...(market ? { products: { some: { offers: { some: { market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" } } } } } } : {}) },
    select: { id: true, name: true, slug: true, description: true, updatedAt: true },
  });
}

export async function getProductBySlug({ slug, market, publicApi = false }: { slug: string; market: Market; publicApi?: boolean }): Promise<(CatalogProduct & { roomPreviewImage?: string | null }) | null> {
  const where = { slug, market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" }, product: { active: true, archivedAt: null } } satisfies Prisma.ProductMarketOfferWhereInput;
  if (publicApi) {
    const product = await db.productMarketOffer.findFirst({ where, select: apiOfferSelect });
    return product ? toApiCatalogProduct(product) : null;
  }
  const product = await db.productMarketOffer.findFirst({
    where,
    select: { ...offerSelect, product: { select: { ...offerSelect.product.select, roomPreviewImage: true } } },
  });
  return product ? { ...toPublicProduct(product), roomPreviewImage: product.product.roomPreviewImage?.trim() || null } : null;
}

export async function getPublicCatalogCategories(filters: ProductFilters) {
  return db.category.findMany({
    where: {
      slug: { in: [...PRODUCT_CATEGORY_SLUGS] },
      products: { some: { active: true, archivedAt: null, offers: { some: publicWhere(filters, "BR") } } },
    },
    select: { id: true, name: true, slug: true },
    orderBy: { name: "asc" },
    take: PRODUCT_CATEGORY_SLUGS.length,
  });
}

export async function getEquivalentProductSlug({ productId, market }: { productId: string; market: Market }) {
  const offer = await db.productMarketOffer.findFirst({
    where: { productId, market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" } },
    select: { slug: true },
  });
  return offer?.slug ?? null;
}

export async function getRelatedProducts(product: CatalogProduct, market: Market, take = 6) {
  const products = await db.productMarketOffer.findMany({
    where: {
      id: { not: product.id },
      market,
      active: true,
      sellingPrice: { not: null },
      availability: { not: "REMOVED" },
      product: {
        active: true,
        archivedAt: null,
        OR: [
          { categoryId: product.categoryId },
          ...(product.brandId ? [{ brandId: product.brandId }] : []),
        ],
      },
      ...(product.sellingPrice ? { sellingPrice: { gte: product.sellingPrice * 0.7, lte: product.sellingPrice * 1.3 } } : {}),
    },
    select: offerSelect,
    orderBy: [{ popularityScore: "desc" }],
    take,
  });
  return products.map(toPublicProduct);
}

export async function getSearchSuggestions(query: string, market: Market) {
  const value = query.trim();
  if (value.length < 2) return [];
  const products = await db.productMarketOffer.findMany({
    where: {
      market,
      active: true,
      sellingPrice: { not: null },
      availability: { not: "REMOVED" },
      product: { active: true, archivedAt: null },
      OR: [
        { title: { contains: value, mode: "insensitive" } },
        { product: { title: { contains: value, mode: "insensitive" } } },
        { product: { brand: { name: { contains: value, mode: "insensitive" } } } },
        { product: { category: { name: { contains: value, mode: "insensitive" } } } },
      ],
    },
    select: {
      title: true,
      slug: true,
      sellingPrice: true,
      currency: true,
      images: true,
      product: { select: { title: true, images: { select: { url: true }, orderBy: { position: "asc" }, take: 1 } } },
    },
    orderBy: { popularityScore: "desc" },
    take: 6,
  });
  return products.map((offer) => ({
    title: getProductDisplayTitle(offer.title ?? offer.product.title, market),
    slug: offer.slug,
    sellingPrice: offer.sellingPrice ? Number(offer.sellingPrice) : null,
    currency: offer.currency,
    images: composePublicProductImages({ offerImages: offer.images, productImages: offer.product.images }),
  }));
}

export async function getSitemapProducts(market: Market) {
  return db.productMarketOffer.findMany({
    where: { market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" }, product: { active: true, archivedAt: null } },
    select: { slug: true, updatedAt: true, productId: true },
    orderBy: { updatedAt: "desc" },
  });
}

export async function getSitemapCategories(market: Market) {
  return db.category.findMany({
    where: { products: { some: { offers: { some: { market, active: true, sellingPrice: { not: null }, availability: { not: "REMOVED" } } } } } },
    select: { slug: true, updatedAt: true },
  });
}

function toPublicProduct(offer: PublicOfferRow): CatalogProduct {
  const product = offer.product;
  const presentation = productPresentation(product.attributes);
  const rawOfferVariants = Array.isArray(offer.variants) ? offer.variants : [];
  const offerVariants = rawOfferVariants.map((variant) => ({
    id: variant.id,
    label: variant.label,
    sku: variant.sku,
    attributes: publicProductAttributes(variant.attributes),
    salePrice: Number(variant.salePrice),
    compareAtPrice: variant.compareAtPrice == null ? null : Number(variant.compareAtPrice),
    stock: variant.stock,
    availability: variant.availability,
    imageUrl: variant.imageUrl,
    isDefault: variant.isDefault,
  }));
  const defaultOfferVariant = offerVariants.find((variant) => variant.isDefault) ?? offerVariants[0];
  const images = composePublicProductImages({
    offerImages: offer.images,
    productImages: product.images.map((image) => ({ id: image.id, url: image.url, alt: image.alt, position: image.position, isPrimary: image.isPrimary })),
    variantImages: offerVariants,
  });
  const sellingPrice = defaultOfferVariant?.salePrice ?? (offer.sellingPrice == null ? null : Number(offer.sellingPrice));
  const compareAtPrice = defaultOfferVariant ? defaultOfferVariant.compareAtPrice : offer.compareAtPrice == null ? null : Number(offer.compareAtPrice);
  return {
    id: offer.id,
    productId: offer.productId,
    market: offer.market as Market,
    sku: offer.sku || product.sku,
    slug: offer.slug,
    title: getProductDisplayTitle(offer.title ?? product.title, offer.market as Market),
    shortDescription: offer.shortDescription ?? product.shortDescription,
    description: offer.description ?? product.description,
    subcategory: product.subcategory,
    sellingPrice,
    compareAtPrice,
    discountPercent: calculatePublicDiscount(sellingPrice, compareAtPrice) ?? (offer.discountPercent == null ? null : Number(offer.discountPercent)),
    currency: offer.currency,
    stock: defaultOfferVariant?.stock ?? offer.stockQuantity,
    availability: defaultOfferVariant?.availability ?? offer.availability,
    shippingCost: offer.shippingCost == null ? null : Number(offer.shippingCost),
    estimatedDelivery: deliveryLabel(offer.market as Market, offer.estimatedDeliveryMinDays, offer.estimatedDeliveryMaxDays),
    attributes: publicProductAttributes(product.attributes),
    badge: presentation.badge,
    sprite: presentation.sprite,
    featured: offer.featured,
    rating: product.rating == null ? null : Number(product.rating),
    reviewCount: product.reviewCount,
    installmentText: product.installmentText,
    updatedAt: offer.updatedAt,
    categoryId: product.categoryId,
    brandId: product.brandId,
    category: product.category,
    brand: product.brand,
    images,
    colorMaterialOptions: product.hasColorMaterialOptions
      ? product.colorMaterialOptions.flatMap((option) => {
        const textureImageUrl = publicTextureImageUrl(option.textureImageUrl);
        const colorHex = option.colorHex?.trim() || null;
        const normalized = { id: option.id, name: option.name?.trim() || null, colorHex, textureImageUrl };
        return isDisplayableColorMaterialOption(normalized) ? [normalized] : [];
      })
      : [],
    variants: offerVariants.length ? offerVariants : (product.variants ?? []).map((variant, index) => ({
      id: variant.id,
      label: variant.title,
      sku: variant.sku,
      attributes: publicProductAttributes(variant.options),
      salePrice: variant.sellingPrice == null ? sellingPrice ?? 0 : Number(variant.sellingPrice),
      compareAtPrice: null,
      stock: variant.stock,
      availability: variant.stock > 0 ? "AVAILABLE" : "OUT_OF_STOCK",
      imageUrl: null,
      isDefault: index === 0,
    })),
  };
}

function productPresentation(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { badge: null, sprite: null };
  }

  const attributes = value as Record<string, unknown>;
  const badge = typeof attributes.badge === "string" && attributes.badge.trim()
    ? attributes.badge.trim()
    : null;
  const column = Number(attributes.spriteColumn);
  const row = Number(attributes.spriteRow);
  const sprite = Number.isFinite(column) && Number.isFinite(row) ? { column, row } : null;

  return { badge, sprite };
}

type PublicImageInput = { id?: string; url: string; alt?: string | null; position?: number | null; isPrimary?: boolean | null };
type PublicVariantImageInput = { id: string; label: string; imageUrl: string | null; isDefault?: boolean; position?: number };

export function composePublicProductImages({
  offerImages: offerImageValue,
  productImages,
  variantImages = [],
}: {
  offerImages: unknown;
  productImages: PublicImageInput[];
  variantImages?: PublicVariantImageInput[];
}) {
  const offerGallery = offerImages(offerImageValue);
  const productGallery = normalizePublicImages(productImages, "image");
  const gallery = offerGallery.length ? offerGallery : productGallery;
  if (gallery.length) return gallery;

  return dedupePublicImages(
    [...variantImages]
      .sort((left, right) => Number(Boolean(right.isDefault)) - Number(Boolean(left.isDefault)) || (left.position ?? 0) - (right.position ?? 0))
      .flatMap((variant, position) => {
        const url = variant.imageUrl?.trim();
        if (!url) return [];
        return [{ id: `variant-image-${variant.id}`, url, alt: variant.label, position }];
      }),
  );
}

function offerImages(value: unknown) {
  if (Array.isArray(value)) {
    const images = value.flatMap((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return [];
      const url = "url" in item ? String(item.url ?? "") : "";
      if (!url) return [];
      const position = "position" in item && typeof item.position === "number" ? item.position : index;
      const isPrimary = "isPrimary" in item && typeof item.isPrimary === "boolean" ? item.isPrimary : false;
      return [{ id: `offer-image-${index}`, url, alt: "alt" in item ? String(item.alt ?? "") || null : null, position, isPrimary }];
    });
    return dedupePublicImages(sortPublicImages(images));
  }
  return [];
}

function normalizePublicImages(images: PublicImageInput[], idPrefix: string) {
  return dedupePublicImages(sortPublicImages(images.map((image, position) => ({
    id: image.id ?? `${idPrefix}-${position}`,
    url: image.url,
    alt: image.alt ?? null,
    position: image.position ?? position,
    isPrimary: image.isPrimary ?? false,
  }))));
}

function sortPublicImages<T extends { position: number; isPrimary?: boolean }>(images: T[]) {
  return [...images].sort((left, right) => Number(Boolean(right.isPrimary)) - Number(Boolean(left.isPrimary)) || left.position - right.position);
}

function dedupePublicImages(images: Array<{ id: string; url: string; alt: string | null; position: number }>) {
  const seen = new Set<string>();
  return images.flatMap((image, position) => {
    const key = imageDedupeKey(image.url);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ id: image.id, url: image.url.trim(), alt: image.alt, position }];
  });
}

function deliveryLabel(market: Market, minDays: number | null, maxDays: number | null) {
  if (minDays == null || maxDays == null) return null;
  if (minDays === maxDays) return market === "US" ? `${maxDays} business days` : `${maxDays} dias úteis`;
  return market === "US" ? `${minDays}-${maxDays} business days` : `${minDays} a ${maxDays} dias úteis`;
}

function calculatePublicDiscount(sellingPrice: number | null, compareAtPrice: number | null) {
  if (!sellingPrice || !compareAtPrice || compareAtPrice <= sellingPrice) return null;
  return Math.round(((compareAtPrice - sellingPrice) / compareAtPrice) * 100);
}
