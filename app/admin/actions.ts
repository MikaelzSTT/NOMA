"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { SyncOperation } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import { clearAdminSession, createAdminSession, requireAdmin, validateAdminCredentials } from "@/lib/auth";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { MARKET_CONFIG, isMarket, type Market } from "@/lib/market";
import { checkRateLimit } from "@/lib/rate-limit";
import { syncProducts } from "@/services/sync-products";
import { calculateNomaBrSalePrice } from "@/services/pricing";
import { calculateDiscount, slugify } from "@/lib/utils";
import { productImageStorageFields } from "@/lib/product-image-storage";
import { isRoomPreviewImageUrl } from "@/lib/product-image-upload";
import { encryptSupplierCredentials } from "@/lib/supplier-secrets";
import { ManualProductError, createManualProduct } from "@/lib/admin/manual-products";
import { safeProductSupplierSyncLog, safeProductSupplierSyncMessage, syncExistingProductFromSupplier } from "@/lib/admin/product-supplier-sync";
import { SHIPPING_STRATEGIES } from "@/lib/shipping/types";
import { getProductCategory, PRODUCT_CATEGORY_SLUGS } from "@/lib/product-categories";

export interface LoginState { error?: string }

const loginSchema = z.object({
  email: z.email().max(200),
  password: z.string().min(1).max(200),
});

export async function loginAction(_state: LoginState, formData: FormData): Promise<LoginState> {
  const parsed = loginSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) return { error: "Informe e-mail e senha validos." };
  const ip = (await headers()).get("x-forwarded-for")?.split(",")[0] ?? "local";
  if (!checkRateLimit(`admin-login:${ip}`, env.ADMIN_RATE_LIMIT_PER_MINUTE).allowed) {
    return { error: "Muitas tentativas. Aguarde antes de tentar novamente." };
  }
  try {
    if (!(await validateAdminCredentials(parsed.data.email, parsed.data.password))) {
      return { error: "Credenciais invalidas." };
    }
    await createAdminSession();
  } catch {
    return { error: "Admin nao configurado. Revise as variaveis de ambiente." };
  }
  redirect("/admin");
}

export async function logoutAction() {
  await clearAdminSession();
  redirect("/admin/login");
}

export async function runManualSyncAction() {
  const session = await requireAdmin();
  if (!checkRateLimit(`admin-sync:${session.email}`, 3).allowed) {
    redirect("/admin?sync=rate-limit");
  }
  let processed = 0;
  try {
    const result = await syncProducts({ operation: SyncOperation.MANUAL, incremental: true });
    processed = result.processed;
  } catch {
    redirect("/admin?sync=error");
  }
  revalidatePath("/", "layout");
  redirect(`/admin?sync=ok&processed=${processed}`);
}

const sourceUrl = z.string().trim().url().refine((value) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}, "Use uma URL HTTP/HTTPS.");

const imageUrl = z.string().trim().min(1).refine((value) => {
  if (value.startsWith("/")) return true;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}, "Use HTTPS ou caminho local iniciado por /.");

const roomPreviewImageSchema = z.string().trim().max(2048)
  .refine((value) => !value || isRoomPreviewImageUrl(value), "Use um caminho local ou uma URL do storage público da NOMA.")
  .transform((value) => value || null).optional();

const optionalMoney = z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().nonnegative().optional());
const requiredMoney = z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().nonnegative());
const optionalDeliveryDays = z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().nonnegative().optional());
const availabilitySchema = z.enum(["AVAILABLE", "OUT_OF_STOCK", "PREORDER", "UNKNOWN"]);
const optionalString = (max: number) => z.preprocess((value) => value === "" ? undefined : value, z.string().trim().max(max).optional());
const textureImageUrl = z.string().trim().url().refine((value) => {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    return url.protocol === "https:"
      && hostname !== "localhost"
      && hostname !== "0.0.0.0"
      && hostname !== "127.0.0.1";
  } catch {
    return false;
  }
}, "Use uma URL pública HTTPS.");
const optionalTextureImageUrl = z.preprocess((value) => value === "" ? undefined : value, textureImageUrl.optional());
const colorMaterialOptionSchema = z.object({
  name: optionalString(160),
  colorHex: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().trim().regex(/^#[0-9a-f]{6}$/i).transform((value) => value.toUpperCase()).optional(),
  ),
  textureImageUrl: optionalTextureImageUrl,
});
const colorMaterialOptionsSchema = z.array(colorMaterialOptionSchema).max(100);
const variantSchema = z.object({
  label: z.string().trim().min(1).max(300),
  sku: z.string().trim().max(255).optional(),
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  costPrice: requiredMoney,
  salePrice: requiredMoney,
  compareAtPrice: optionalMoney,
  manualPriceOverride: z.boolean().default(true),
  stock: z.coerce.number().int().nonnegative(),
  active: z.boolean().default(false),
  availability: availabilitySchema,
  sourceUrl: sourceUrl.optional(),
  imageUrl: imageUrl.optional(),
  isDefault: z.boolean().default(false),
});
const variantsSchema = z.array(variantSchema).min(1).max(200).transform((variants) => {
  const defaultIndex = Math.max(0, variants.findIndex((variant) => variant.isDefault));
  return variants.map((variant, index) => ({ ...variant, isDefault: index === defaultIndex }));
}).refine((variants) => variants.every((variant) => !variant.active || variant.costPrice <= 0 || variant.salePrice > 0 || !variant.manualPriceOverride), {
  message: "Defina preço de venda para variantes ativas com custo.",
});
type ParsedOfferVariant = z.infer<typeof variantSchema>;

const createManualProductSchema = z.object({
  market: z.string().transform((value) => value.toUpperCase()).refine(isMarket),
  supplierId: z.string().trim().min(1),
  sourceUrl,
  title: z.string().trim().min(2).max(300),
  slug: z.string().trim().min(2).max(180).transform(slugify).refine((value) => value.length >= 2),
  description: z.string().trim().max(30_000).optional(),
  brand: z.string().trim().max(120).optional(),
  category: z.enum(PRODUCT_CATEGORY_SLUGS),
  images: z.array(imageUrl).min(1).max(30),
  roomPreviewImage: roomPreviewImageSchema,
  costPrice: requiredMoney,
  sellingPrice: requiredMoney,
  compareAtPrice: optionalMoney,
  stock: z.coerce.number().int().nonnegative(),
  availability: availabilitySchema,
  estimatedDeliveryMinDays: optionalDeliveryDays,
  estimatedDeliveryMaxDays: optionalDeliveryDays,
  featured: z.boolean().default(false),
  active: z.boolean().default(false),
  manualPriceOverride: z.boolean().default(true),
  hasColorMaterialOptions: z.boolean().default(false),
  colorMaterialOptions: colorMaterialOptionsSchema,
  variants: variantsSchema,
}).refine((value) => value.estimatedDeliveryMaxDays == null || value.estimatedDeliveryMinDays == null || value.estimatedDeliveryMaxDays >= value.estimatedDeliveryMinDays, {
  path: ["estimatedDeliveryMaxDays"],
});

export async function createManualProductAction(formData: FormData) {
  await requireAdmin();
  const variants = parseVariants(formData);
  const colorMaterialOptions = parseColorMaterialOptions(formData);
  if (!variants || !colorMaterialOptions) redirect("/admin/produtos/novo?saved=error");
  const parsed = createManualProductSchema.safeParse({
    ...Object.fromEntries(formData),
    description: String(formData.get("description") ?? "").trim() || undefined,
    brand: String(formData.get("brand") ?? "").trim() || undefined,
    images: String(formData.get("images") ?? "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
    featured: formData.get("featured") === "true",
    active: formData.get("active") === "true",
    manualPriceOverride: formData.get("manualPriceOverride") === "true",
    hasColorMaterialOptions: formData.get("hasColorMaterialOptions") === "true",
    colorMaterialOptions,
    variants,
  });
  if (!parsed.success) redirect(`/admin/produtos/novo?saved=${hasPendingSalePriceIssue(parsed.error) ? "sale-price-required" : "error"}`);

  let created: Awaited<ReturnType<typeof createManualProduct>>;
  try {
    created = await createManualProduct(parsed.data);
  } catch (error) {
    const code = error instanceof ManualProductError ? error.code : "error";
    redirect(`/admin/produtos/novo?saved=${code}`);
  }

  revalidatePath("/admin/produtos");
  revalidatePath("/", "layout");
  redirect(`/admin/produtos/${created.productId}?saved=created&market=${created.market}`);
}

const editProductSchema = z.object({
  id: z.string().min(1),
  market: z.string().transform((value) => value.toUpperCase()).refine(isMarket),
  title: z.string().trim().min(2).max(300),
  sourceUrl: sourceUrl.optional(),
  shortDescription: z.string().trim().max(800).optional(),
  description: z.string().trim().max(30_000).optional(),
  category: z.enum(PRODUCT_CATEGORY_SLUGS),
  subcategory: z.string().trim().max(120).optional(),
  brand: z.string().trim().max(120).optional(),
  costPrice: optionalMoney,
  sellingPrice: optionalMoney,
  compareAtPrice: optionalMoney,
  stock: z.coerce.number().int().nonnegative(),
  availability: z.enum(["AVAILABLE", "OUT_OF_STOCK", "PREORDER", "UNKNOWN"]),
  shippingCost: optionalMoney,
  estimatedDelivery: z.string().trim().max(300).optional(),
  estimatedDeliveryMinDays: optionalDeliveryDays,
  estimatedDeliveryMaxDays: optionalDeliveryDays,
  pricingRuleType: z.enum(["FIXED_MARGIN", "MARKUP"]).optional(),
  pricingRuleValue: optionalMoney,
  manualPriceOverride: z.boolean().default(false),
  images: z.array(imageUrl).max(30),
  roomPreviewImage: roomPreviewImageSchema,
  hasColorMaterialOptions: z.boolean().default(false),
  colorMaterialOptions: colorMaterialOptionsSchema,
  variants: variantsSchema,
  internalNotes: z.string().trim().max(2_000).optional(),
  popularityScore: z.coerce.number().int().min(0).max(1_000_000),
  active: z.coerce.boolean().default(false),
  featured: z.coerce.boolean().default(false),
}).refine((value) => value.estimatedDeliveryMaxDays == null || value.estimatedDeliveryMinDays == null || value.estimatedDeliveryMaxDays >= value.estimatedDeliveryMinDays, {
  path: ["estimatedDeliveryMaxDays"],
});

export async function updateInternalProductAction(formData: FormData) {
  await requireAdmin();
  const raw = Object.fromEntries(formData);
  const variants = parseVariants(formData);
  const rawColorMaterialOptions = parseColorMaterialOptions(formData);
  if (!variants || !rawColorMaterialOptions) redirect(`/admin/produtos/${String(formData.get("id"))}?saved=error`);
  const parsed = editProductSchema.safeParse({
    ...raw,
    sourceUrl: String(formData.get("sourceUrl") ?? "").trim() || undefined,
    shortDescription: String(formData.get("shortDescription") ?? "").trim() || undefined,
    description: String(formData.get("description") ?? "").trim() || undefined,
    subcategory: String(formData.get("subcategory") ?? "").trim() || undefined,
    brand: String(formData.get("brand") ?? "").trim() || undefined,
    estimatedDelivery: String(formData.get("estimatedDelivery") ?? "").trim() || undefined,
    pricingRuleType: String(formData.get("pricingRuleType") ?? "") || undefined,
    internalNotes: String(formData.get("internalNotes") ?? "").trim() || undefined,
    images: String(formData.get("images") ?? "").split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
    variants,
    hasColorMaterialOptions: formData.get("hasColorMaterialOptions") === "true",
    colorMaterialOptions: rawColorMaterialOptions,
    manualPriceOverride: formData.get("manualPriceOverride") === "true",
    active: formData.get("active") === "true",
    featured: formData.get("featured") === "true",
  });
  if (!parsed.success) redirect(`/admin/produtos/${String(formData.get("id"))}?saved=${hasPendingSalePriceIssue(parsed.error) ? "sale-price-required" : "error"}`);
  const {
    id,
    market,
    category: categorySlug,
    brand: brandName,
    images,
    roomPreviewImage,
    hasColorMaterialOptions,
    colorMaterialOptions,
    variants: offerVariants,
    estimatedDeliveryMinDays,
    estimatedDeliveryMaxDays,
    ...input
  } = parsed.data;
  const currency = MARKET_CONFIG[market].currency;
  const pricedOfferVariants = applyAutomaticNomaPricing(offerVariants, market);
  const defaultVariant = pricedOfferVariants.find((variant) => variant.isDefault) ?? pricedOfferVariants[0];
  const manualPriceOverride = pricedOfferVariants.some((variant) => variant.manualPriceOverride);
  const [category, brand] = await Promise.all([
    db.category.upsert({ where: { slug: categorySlug }, update: { name: getProductCategory(categorySlug).label }, create: { name: getProductCategory(categorySlug).label, slug: categorySlug } }),
    brandName ? db.brand.upsert({ where: { slug: slugify(brandName) }, update: { name: brandName }, create: { name: brandName, slug: slugify(brandName) } }) : null,
  ]);
  const sellingPrice = defaultVariant.salePrice;
  await db.$transaction(async (transaction) => {
    const product = await transaction.product.findUnique({ where: { id }, select: { id: true, slug: true, sku: true, supplierId: true, supplierProductId: true, supplier: { select: { id: true, name: true, supportedMarkets: true, shippingStrategy: true } } } });
    if (!product) throw new Error("Produto não encontrado.");
    if (!product.supplier.supportedMarkets.includes(market)) throw new Error(`Fornecedor ${product.supplier.name} não opera no mercado ${market}.`);
    const previous = await transaction.productMarketOffer.findFirst({
      where: { productId: id, market },
      select: {
        id: true,
        sellingPrice: true,
        slug: true,
        variants: {
          select: {
            sku: true,
            attributes: true,
            active: true,
            manualActiveOverride: true,
          },
        },
      },
    });
    const fixedEstimatedDelivery = input.estimatedDelivery ?? null;
    const fixedEstimatedDeliveryMinDays = estimatedDeliveryMinDays ?? null;
    const fixedEstimatedDeliveryMaxDays = estimatedDeliveryMaxDays ?? null;
    await transaction.product.update({
      where: { id },
      data: {
        ...(market === "BR" ? input : { updatedAt: new Date() }),
        ...(roomPreviewImage !== undefined ? { roomPreviewImage } : {}),
        shortDescription: input.shortDescription ?? null,
        description: input.description ?? null,
        subcategory: input.subcategory ?? null,
        ...(market === "BR" ? {
          currency,
          costPrice: defaultVariant.costPrice,
          sellingPrice: sellingPrice ?? null,
          compareAtPrice: defaultVariant.compareAtPrice ?? null,
          discountPercent: calculateDiscount(sellingPrice, defaultVariant.compareAtPrice),
          shippingCost: input.shippingCost ?? null,
          estimatedDelivery: fixedEstimatedDelivery,
          pricingRuleType: input.pricingRuleType ?? null,
          pricingRuleValue: input.pricingRuleValue ?? null,
          stock: defaultVariant.stock,
          availability: defaultVariant.availability,
          manualPriceOverride,
          active: input.active,
          featured: input.featured,
          popularityScore: input.popularityScore,
        } : {}),
        categoryId: category.id,
        brandId: brand?.id ?? null,
        hasColorMaterialOptions,
        colorMaterialOptions: {
          deleteMany: {},
          create: colorMaterialOptions.map((option, sortOrder) => ({ ...option, sortOrder })),
        },
        ...(market === "BR" ? { images: { deleteMany: {}, create: images.map((url, position) => ({ url, sourceUrl: url, ...productImageStorageFields(url), position, isPrimary: position === 0, alt: input.title })) } } : {}),
      },
    });
    const offerData = {
      supplierId: product.supplierId,
      supplierProductId: product.supplierProductId,
      sku: product.sku,
      title: market === "US" ? input.title : null,
      shortDescription: market === "US" ? input.shortDescription ?? null : null,
      description: market === "US" ? input.description ?? null : null,
      images: market === "US" ? images.map((url, position) => ({ url, alt: input.title, position, isPrimary: position === 0 })) as Prisma.InputJsonValue : undefined,
      slug: previous?.slug ?? (market === "BR" ? product.slug : `${product.slug}-us`),
      currency,
      costPrice: defaultVariant.costPrice,
      sellingPrice: sellingPrice ?? null,
      compareAtPrice: defaultVariant.compareAtPrice ?? null,
      discountPercent: calculateDiscount(sellingPrice, defaultVariant.compareAtPrice),
      stockQuantity: defaultVariant.stock,
      availability: defaultVariant.availability,
      shippingCost: input.shippingCost ?? null,
      estimatedDelivery: fixedEstimatedDelivery,
      estimatedDeliveryMinDays: fixedEstimatedDeliveryMinDays,
      estimatedDeliveryMaxDays: fixedEstimatedDeliveryMaxDays,
      sourceUrl: input.sourceUrl ?? null,
      active: input.active,
      featured: input.featured,
      popularityScore: input.popularityScore,
      manualPriceOverride,
      pricingRuleType: input.pricingRuleType ?? null,
      pricingRuleValue: input.pricingRuleValue ?? null,
      internalNotes: input.internalNotes ?? null,
      syncStatus: "SYNCED" as const,
      lastSyncedAt: new Date(),
      lastPriceSyncAt: new Date(),
      lastStockSyncAt: new Date(),
    };
    const offer = previous
      ? await transaction.productMarketOffer.update({ where: { id: previous.id }, data: offerData })
      : await transaction.productMarketOffer.create({ data: { ...offerData, productId: id, market } });
    await transaction.productMarketOfferVariant.deleteMany({ where: { offerId: offer.id } });
    await transaction.productMarketOfferVariant.createMany({
      data: pricedOfferVariants.map((variant, position) => ({
        offerId: offer.id,
        label: variant.label,
        sku: variant.sku ?? null,
        attributes: variant.attributes as Prisma.InputJsonValue,
        costPrice: variant.costPrice,
        salePrice: variant.salePrice,
        compareAtPrice: variant.compareAtPrice ?? null,
        manualPriceOverride: variant.manualPriceOverride,
        manualActiveOverride: variantManualActiveOverride(variant, previous?.variants ?? []),
        stock: variant.stock,
        active: variant.active,
        availability: variant.availability,
        sourceUrl: variant.sourceUrl ?? null,
        imageUrl: variant.imageUrl ?? null,
        isDefault: variant.isDefault,
        position,
      })),
    });
    if (sellingPrice != null && Number(previous?.sellingPrice) !== sellingPrice) {
      await transaction.priceHistory.create({ data: { productId: id, productOfferId: offer.id, market, sellingPrice, compareAtPrice: defaultVariant.compareAtPrice, costPrice: defaultVariant.costPrice, currency } });
    }
  });
  revalidatePath(`/admin/produtos/${id}`);
  revalidatePath("/", "layout");
  redirect(`/admin/produtos/${id}?saved=ok&market=${market}`);
}

export async function syncProductWithSupplierAction(formData: FormData) {
  await requireAdmin();
  const parsed = z.object({
    id: z.string().min(1),
    market: z.string().transform((value) => value.toUpperCase()).refine(isMarket),
  }).safeParse(Object.fromEntries(formData));
  if (!parsed.success) redirect(`/admin/produtos/${String(formData.get("id"))}?sync=error`);

  let result: Awaited<ReturnType<typeof syncExistingProductFromSupplier>>;
  try {
    result = await syncExistingProductFromSupplier(parsed.data.id, parsed.data.market);
  } catch (error) {
    console.warn("[Admin product supplier sync] failed", {
      productId: parsed.data.id,
      market: parsed.data.market,
      ...safeProductSupplierSyncLog(error),
    });
    const message = encodeURIComponent(safeProductSupplierSyncMessage(error));
    redirect(`/admin/produtos/${parsed.data.id}?sync=error&market=${parsed.data.market}&message=${message}`);
  }
  revalidatePath(`/admin/produtos/${parsed.data.id}`);
  revalidatePath("/", "layout");
  redirect(`/admin/produtos/${parsed.data.id}?sync=ok&market=${parsed.data.market}&syncedAt=${encodeURIComponent(result.syncedAt.toISOString())}`);
}

export async function toggleProductAction(formData: FormData) {
  await requireAdmin();
  const parsed = z.object({ id: z.string().min(1), active: z.enum(["true", "false"]) }).parse(Object.fromEntries(formData));
  await db.product.update({ where: { id: parsed.id }, data: { active: parsed.active === "true", ...(parsed.active === "true" ? { archivedAt: null } : {}) } });
  revalidatePath("/admin/produtos");
  revalidatePath("/", "layout");
}

export async function archiveProductAction(formData: FormData) {
  await requireAdmin();
  const id = z.string().min(1).parse(formData.get("id"));
  await db.product.update({ where: { id }, data: { active: false, archivedAt: new Date() } });
  revalidatePath("/admin/produtos");
  revalidatePath("/", "layout");
  redirect("/admin/produtos?archived=ok");
}

const supplierSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(2).max(160),
  adapterKey: z.string().trim().min(2).max(120).regex(/^[a-z0-9][a-z0-9-]*$/),
  baseUrl: z.preprocess((value) => value === "" ? undefined : value, z.url().optional()),
  settings: z.record(z.string(), z.unknown()),
  credentials: z.record(z.string(), z.string()),
  shippingStrategy: z.enum(SHIPPING_STRATEGIES),
  shippingActive: z.boolean(),
  shippingCheckoutEnabled: z.boolean(),
  shippingOriginPostalCode: z.string().trim().max(16).optional(),
  shippingConfig: z.record(z.string(), z.unknown()),
  active: z.boolean(),
  authorized: z.boolean(),
  supportedMarkets: z.array(z.string().transform((value) => value.toUpperCase()).refine(isMarket)).min(1),
});

export async function saveSupplierAction(formData: FormData) {
  await requireAdmin();
  const id = String(formData.get("id") ?? "") || undefined;
  let rawSettings: unknown = {};
  let rawShippingConfig: unknown = {};
  let credentials: unknown = {};
  try {
    rawSettings = JSON.parse(String(formData.get("settings") ?? "{}") || "{}");
    rawShippingConfig = JSON.parse(String(formData.get("shippingConfig") ?? "{}") || "{}");
    credentials = JSON.parse(String(formData.get("credentials") ?? "{}") || "{}");
  } catch {
    redirect(`/admin/fornecedores?saved=invalid-json${id ? `&id=${id}` : ""}`);
  }
  const parsed = supplierSchema.safeParse({
    ...Object.fromEntries(formData), id, settings: rawSettings, credentials,
    shippingConfig: rawShippingConfig,
    shippingOriginPostalCode: String(formData.get("shippingOriginPostalCode") ?? "").replace(/\D/g, "") || undefined,
    shippingActive: formData.get("shippingActive") === "true",
    shippingCheckoutEnabled: formData.get("shippingCheckoutEnabled") === "true",
    active: formData.get("active") === "true",
    authorized: formData.get("authorized") === "true",
    supportedMarkets: formData.getAll("supportedMarkets"),
  });
  if (!parsed.success) redirect(`/admin/fornecedores?saved=error${id ? `&id=${id}` : ""}`);
  const { credentials: credentialValues, id: supplierId, settings: parsedSettings, ...data } = parsed.data;
  const supplierSettings = parsedSettings as Prisma.InputJsonValue;
  const shippingConfig = data.shippingConfig as Prisma.InputJsonValue;
  const credentialsEncrypted = Object.keys(credentialValues).length ? encryptSupplierCredentials(credentialValues) : undefined;
  if (supplierId) {
    await db.supplier.update({ where: { id: supplierId }, data: { ...data, supportedMarkets: data.supportedMarkets as Market[], settings: supplierSettings, shippingConfig, ...(credentialsEncrypted ? { credentialsEncrypted } : {}) } });
    await db.product.updateMany({ where: { supplierId }, data: { supplierName: data.name } });
  } else {
    await db.supplier.create({ data: { ...data, supportedMarkets: data.supportedMarkets as Market[], settings: supplierSettings, shippingConfig, slug: slugify(data.name), ...(credentialsEncrypted ? { credentialsEncrypted } : {}) } });
  }
  revalidatePath("/admin/fornecedores");
  revalidatePath("/admin/importar");
  redirect("/admin/fornecedores?saved=ok");
}

function parseVariants(formData: FormData) {
  try {
    const value = JSON.parse(String(formData.get("variantsJson") ?? "[]")) as unknown;
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function parseColorMaterialOptions(formData: FormData) {
  try {
    const value = JSON.parse(String(formData.get("colorMaterialOptionsJson") ?? "[]")) as unknown;
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function hasPendingSalePriceIssue(error: z.ZodError) {
  return error.issues.some((issue) => issue.message === "Defina preço de venda para variantes ativas com custo.");
}

function applyAutomaticNomaPricing(variants: ParsedOfferVariant[], market: Market) {
  if (market !== "BR") return variants;
  return variants.map((variant) => {
    if (variant.manualPriceOverride || variant.costPrice <= 0) return variant;
    const calculated = calculateNomaBrSalePrice({ costPrice: variant.costPrice, compareAtPrice: variant.compareAtPrice });
    return { ...variant, salePrice: calculated.salePrice };
  });
}

type ExistingAdminOfferVariant = {
  sku: string | null;
  attributes: Prisma.JsonValue;
  active: boolean;
  manualActiveOverride?: boolean | null;
};

function variantManualActiveOverride(variant: ParsedOfferVariant, existingVariants: ExistingAdminOfferVariant[]) {
  if (variant.active) return false;
  const existingVariant = existingVariants.find((item) => adminVariantMatches(item, variant));
  return existingVariant?.manualActiveOverride === true || existingVariant?.active === true || !existingVariant;
}

function adminVariantMatches(existing: ExistingAdminOfferVariant, incoming: ParsedOfferVariant) {
  if (existing.sku && incoming.sku && existing.sku === incoming.sku) return true;
  const existingAttributes = existing.attributes && typeof existing.attributes === "object" && !Array.isArray(existing.attributes)
    ? existing.attributes as Record<string, unknown>
    : {};
  return Boolean(existingAttributes.supplierVariantId && existingAttributes.supplierVariantId === incoming.attributes.supplierVariantId);
}
