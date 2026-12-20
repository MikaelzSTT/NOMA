import Link from "next/link";
import type { Prisma } from "@/generated/prisma/client";
import { AlertTriangle, ArrowLeft, ExternalLink, Save } from "lucide-react";
import { notFound } from "next/navigation";
import { updateInternalProductAction } from "@/app/admin/actions";
import { OfferVariantFields } from "@/components/admin/offer-variant-fields";
import { ProductColorMaterialFields } from "@/components/admin/product-color-material-fields";
import { ProductImageManager } from "@/components/admin/product-image-manager";
import { RoomPreviewImageField } from "@/components/admin/room-preview-image-field";
import { SupplierSyncButton } from "@/components/admin/supplier-sync-button";
import { toAdminOfferVariants } from "@/lib/admin/offer-variant-mapper";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import { MARKET_CONFIG, MARKETS, isMarket, type Market } from "@/lib/market";
import { getProductDisplayTitle } from "@/lib/product-display";
import { PRODUCT_CATEGORIES } from "@/lib/product-categories";
import { formatDate, formatMoney } from "@/lib/utils";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

const productEditSelect = {
  id: true,
  supplierProductId: true,
  supplierName: true,
  sku: true,
  title: true,
  shortDescription: true,
  description: true,
  subcategory: true,
  costPrice: true,
  sellingPrice: true,
  compareAtPrice: true,
  stock: true,
  availability: true,
  estimatedDelivery: true,
  sourceUrl: true,
  active: true,
  featured: true,
  popularityScore: true,
  internalNotes: true,
  hasColorMaterialOptions: true,
  syncStatus: true,
  lastSyncedAt: true,
  supplier: { select: { name: true, adapterKey: true } },
  category: { select: { name: true, slug: true } },
  brand: { select: { name: true } },
  images: { select: { url: true }, orderBy: { position: "asc" as const } },
  roomPreviewImage: true,
  colorMaterialOptions: {
    select: { name: true, colorHex: true, textureImageUrl: true },
    orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }],
  },
  offers: {
    select: {
      market: true,
      sku: true,
      title: true,
      shortDescription: true,
      description: true,
      images: true,
      currency: true,
      costPrice: true,
      sellingPrice: true,
      compareAtPrice: true,
      stockQuantity: true,
      availability: true,
      shippingCost: true,
      estimatedDelivery: true,
      estimatedDeliveryMinDays: true,
      estimatedDeliveryMaxDays: true,
      sourceUrl: true,
      active: true,
      featured: true,
      popularityScore: true,
      manualPriceOverride: true,
      supplier: { select: { name: true } },
      variants: {
        select: {
          label: true,
          sku: true,
          attributes: true,
          costPrice: true,
          salePrice: true,
          compareAtPrice: true,
          manualPriceOverride: true,
          stock: true,
          active: true,
          availability: true,
          sourceUrl: true,
          imageUrl: true,
          isDefault: true,
        },
        orderBy: [{ position: "asc" as const }, { createdAt: "asc" as const }],
      },
    },
    orderBy: { market: "asc" as const },
  },
} satisfies Prisma.ProductSelect;

type ProductEditPayload = Prisma.ProductGetPayload<{ select: typeof productEditSelect }>;
type ProductEditOffer = ProductEditPayload["offers"][number];

export default async function AdminProductEditPage({ params, searchParams }: Props) {
  await requireAdmin();
  const [{ id }, raw] = await Promise.all([params, searchParams]);
  let product: ProductEditPayload | null;
  try {
    product = await db.product.findUnique({ where: { id }, select: productEditSelect });
  } catch (error) {
    console.error("Failed to load admin product edit page.", { productId: id, error });
    return <AdminProductLoadError />;
  }
  if (!product) notFound();
  const selectedMarket = typeof raw.market === "string" && isMarket(raw.market.toUpperCase()) ? raw.market.toUpperCase() as Market : "BR";
  const selectedOffer = product.offers.find((offer) => offer.market === selectedMarket);
  const offerImages = selectedOffer && Array.isArray(selectedOffer.images)
    ? selectedOffer.images.flatMap((item) => item && typeof item === "object" && !Array.isArray(item) && "url" in item ? [String(item.url)] : [])
    : product.images.map((image) => image.url);
  const editTitle = getProductDisplayTitle(selectedOffer?.title ?? product.title, selectedMarket);
  const editShortDescription = selectedOffer?.shortDescription ?? product.shortDescription ?? "";
  const editDescription = selectedOffer?.description ?? product.description ?? "";
  const initialVariants = toAdminOfferVariants(selectedOffer, product);

  return (
    <div className="admin-page max-w-5xl">
      <Link href="/admin/produtos" className="mb-5 inline-flex items-center gap-2 text-sm font-bold text-brand"><ArrowLeft size={16} /> Voltar para produtos</Link>
      <div className="admin-heading"><div><p className="eyebrow">Edição interna</p><h1>{getProductDisplayTitle(product.title, selectedMarket)}</h1><p>Dados comerciais e editoriais do catálogo interno.</p></div></div>
      {raw.saved === "ok" && <div className="admin-alert success">Alterações salvas.</div>}
      {raw.saved === "created" && <div className="admin-alert success">Produto manual criado.</div>}
      {raw.saved === "error" && <div className="admin-alert error">Não foi possível validar as alterações.</div>}
      {raw.saved === "sale-price-required" && <div className="admin-alert error">Defina o preço de venda da NOMA para todas as variantes ativas com custo antes de publicar.</div>}
      {raw.sync === "ok" && typeof raw.syncedAt === "string" && <div className="admin-alert success">Sincronização concluída em {formatDate(raw.syncedAt)}.</div>}
      {raw.sync === "error" && <div className="admin-alert error">{typeof raw.message === "string" ? raw.message : "Não foi possível sincronizar este produto com o fornecedor."}</div>}
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <SupplierSyncButton productId={product.id} market={selectedMarket} disabled={!selectedOffer || !(selectedOffer.sourceUrl ?? product.sourceUrl)} />
        {selectedOffer?.sourceUrl && <a href={selectedOffer.sourceUrl} target="_blank" rel="noopener noreferrer" className="button-secondary">Abrir URL de origem <ExternalLink size={16} /></a>}
      </div>
      <section className="admin-panel mb-6">
        <h2>Ofertas por mercado</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {MARKETS.map((market) => <MarketOfferSummary key={market} market={market} offer={product.offers.find((offer) => offer.market === market)} />)}
        </div>
      </section>
      <form action={updateInternalProductAction} className="space-y-6">
        <input type="hidden" name="id" value={product.id} />
        <section className="admin-panel">
          <h2>Mercado em edição</h2>
          <label className="admin-field mt-4 max-w-sm">Mercado<select name="market" defaultValue={selectedMarket}>{MARKETS.map((market) => <option key={market} value={market}>{MARKET_CONFIG[market].label}</option>)}</select></label>
          {!selectedOffer && <p className="mt-3 text-sm text-muted">Este produto ainda não tem oferta em {MARKET_CONFIG[selectedMarket].label}. Salvar este formulário cria a oferta neste mercado.</p>}
        </section>
        <section className="admin-panel">
          <h2>Identificação</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3"><ReadOnly label="ID no fornecedor" value={product.supplierProductId} /><ReadOnly label="SKU" value={product.sku} /><ReadOnly label="Fornecedor" value={product.supplier.name} /><ReadOnly label="Adapter" value={product.supplier.adapterKey} /><ReadOnly label="Última sincronização" value={formatDate(product.lastSyncedAt)} /><ReadOnly label="Status da sincronização" value={product.syncStatus} /></div>
        </section>

        <section className="admin-panel space-y-4">
          <h2>Conteúdo</h2>
          <label className="admin-field">Título<input name="title" defaultValue={editTitle} required maxLength={300} /></label>
          <div className="grid gap-4 sm:grid-cols-3"><label className="admin-field">Categoria<select name="category" defaultValue={product.category.slug} required>{PRODUCT_CATEGORIES.map((item) => <option key={item.slug} value={item.slug}>{item.label}</option>)}</select></label><label className="admin-field">Subcategoria<input name="subcategory" defaultValue={product.subcategory ?? ""} /></label><label className="admin-field">Marca<input name="brand" defaultValue={product.brand?.name ?? ""} /></label></div>
          <label className="admin-field">URL original do produto<input name="sourceUrl" type="url" defaultValue={selectedOffer?.sourceUrl ?? product.sourceUrl ?? ""} /></label>
          <label className="admin-field">Descrição curta<textarea name="shortDescription" rows={2} defaultValue={editShortDescription} maxLength={800} /></label>
          <label className="admin-field">Descrição completa<textarea name="description" rows={6} defaultValue={editDescription} maxLength={30000} /></label>
          <ProductImageManager initialImages={offerImages} />
          <RoomPreviewImageField initialImage={product.roomPreviewImage} />
        </section>

        <ProductColorMaterialFields
          initialEnabled={product.hasColorMaterialOptions}
          initialOptions={product.colorMaterialOptions}
        />

        <OfferVariantFields currency={MARKET_CONFIG[selectedMarket].currency} initialVariants={initialVariants} />

        <section className="admin-panel space-y-4">
          <h2>Entrega</h2>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"><MoneyField name="shippingCost" label="Custo de frete" value={selectedOffer?.shippingCost == null ? null : Number(selectedOffer.shippingCost)} /><label className="admin-field">Prazo mínimo<input name="estimatedDeliveryMinDays" type="number" min="0" step="1" defaultValue={selectedOffer?.estimatedDeliveryMinDays ?? ""} /></label><label className="admin-field">Prazo máximo<input name="estimatedDeliveryMaxDays" type="number" min="0" step="1" defaultValue={selectedOffer?.estimatedDeliveryMaxDays ?? ""} /></label></div>
          <label className="admin-field">Prazo estimado<input name="estimatedDelivery" defaultValue={selectedOffer?.estimatedDelivery ?? product.estimatedDelivery ?? ""} /></label>
        </section>

        <section className="admin-panel space-y-4">
          <h2>Publicação</h2>
          <label className="admin-field">Notas internas<textarea name="internalNotes" rows={4} maxLength={2000} defaultValue={product.internalNotes ?? ""} placeholder="Visível apenas para administradores" /></label>
          <label className="admin-field max-w-xs">Pontuação de popularidade<input name="popularityScore" type="number" min="0" max="1000000" defaultValue={selectedOffer?.popularityScore ?? product.popularityScore} /></label>
          <div className="flex flex-wrap gap-6"><label className="check-row"><input name="active" type="checkbox" value="true" defaultChecked={selectedOffer?.active ?? product.active} />Oferta ativa na vitrine</label><label className="check-row"><input name="featured" type="checkbox" value="true" defaultChecked={selectedOffer?.featured ?? product.featured} />Exibir como destaque</label></div>
        </section>

        <div className="flex flex-wrap gap-3"><button className="button-primary"><Save size={17} /> Salvar alterações</button></div>
      </form>
    </div>
  );
}

function AdminProductLoadError() {
  return (
    <div className="admin-page max-w-5xl">
      <Link href="/admin/produtos" className="mb-5 inline-flex items-center gap-2 text-sm font-bold text-brand"><ArrowLeft size={16} /> Voltar para produtos</Link>
      <section className="admin-panel">
        <div className="flex items-start gap-3">
          <AlertTriangle className="mt-1 text-red-600" size={22} />
          <div>
            <h1 className="text-2xl font-black text-ink">Não foi possível carregar este produto</h1>
            <p className="mt-2 text-sm text-muted">Tente novamente em instantes. O erro técnico foi registrado no servidor.</p>
          </div>
        </div>
      </section>
    </div>
  );
}

function ReadOnly({ label, value }: { label: string; value: string }) { return <div><p className="text-xs font-bold uppercase text-muted">{label}</p><p className="mt-1 text-sm font-semibold text-ink">{value}</p></div>; }
function MoneyField({ name, label, value }: { name: string; label: string; value: number | null }) { return <label className="admin-field">{label}<input name={name} type="number" min="0" step="0.01" defaultValue={value ?? ""} /></label>; }

function MarketOfferSummary({ market, offer }: { market: Market; offer?: ProductEditOffer }) {
  return <div className="rounded-sm border border-border p-4 text-sm"><div className="flex items-start justify-between gap-3"><h3 className="font-extrabold text-ink">{MARKET_CONFIG[market].label}</h3><span className={`status-pill ${offer?.active ? "active" : "inactive"}`}>{offer ? offer.active ? "Ativa" : "Inativa" : "Sem oferta"}</span></div>{offer ? <div className="mt-3 grid gap-2"><p>Fornecedor: <strong>{offer.supplier.name}</strong></p><p>Custo: <strong>{offer.costPrice == null ? "—" : formatMoney(Number(offer.costPrice), offer.currency)}</strong></p><p>Preço: <strong>{offer.sellingPrice == null ? "Sem preço" : formatMoney(Number(offer.sellingPrice), offer.currency)}</strong></p><p>Estoque: <strong>{offer.stockQuantity}</strong></p><p>Disponibilidade: <strong>{offer.availability}</strong></p><p>Variantes: <strong>{offer.variants.length}</strong></p><p>Destaque: <strong>{offer.featured ? "Sim" : "Não"}</strong></p></div> : <p className="mt-3 text-muted">Produto não disponível neste mercado.</p>}</div>;
}
