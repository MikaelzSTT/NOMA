import { getProductBySlug } from "@/lib/catalog";
import { catalogGet, catalogOptions } from "@/lib/public-catalog/http";
import { catalogProduct, imagePolicy } from "@/lib/public-catalog/presentation";
import { catalogSlug, marketQuery, readQuery } from "@/lib/public-catalog/query";

export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ slug: string }> }) {
  return catalogGet(request, async () => {
    marketQuery.parse(readQuery(request));
    const slug = catalogSlug.parse((await context.params).slug);
    const policy = imagePolicy();
    const product = await getProductBySlug({ slug, market: "BR", publicApi: true });
    return product ? { product: catalogProduct(product, policy, true) } : null;
  });
}

export const OPTIONS = catalogOptions;
