import { getPublicCatalogCategories } from "@/lib/catalog";
import { productFilterSchema } from "@/lib/validation/product";
import { catalogGet, catalogOptions } from "@/lib/public-catalog/http";
import { publicText } from "@/lib/public-catalog/presentation";
import { marketQuery, readQuery, selections, sorts } from "@/lib/public-catalog/query";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return catalogGet(request, async () => {
    marketQuery.parse(readQuery(request));
    const categories = await getPublicCatalogCategories(productFilterSchema.parse({}));
    return {
      market: "BR",
      currency: "BRL",
      categories: categories.map(({ id, slug, name }) => ({ id, slug, name: publicText(name, 120) })),
      filters: { selections, sorts, available: [true, false], price: { min: 0, max: 9999999999.99 }, q: { minLength: 2, maxLength: 120 } },
      pagination: { defaultPageSize: 24, maxPageSize: 60, maxPage: 200 },
    };
  });
}

export const OPTIONS = catalogOptions;
