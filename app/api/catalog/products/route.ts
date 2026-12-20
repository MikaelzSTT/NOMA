import { listProducts } from "@/lib/catalog";
import { catalogGet, catalogOptions } from "@/lib/public-catalog/http";
import { catalogProduct, imagePolicy } from "@/lib/public-catalog/presentation";
import { parseCatalogQuery } from "@/lib/public-catalog/query";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return catalogGet(request, async () => {
    const { query, filters } = parseCatalogQuery(request);
    const policy = imagePolicy();
    const result = await listProducts(filters, "BR", { publicApi: true, sofas: query.selection === "sofas" });
    return {
      products: result.products.map((product) => catalogProduct(product, policy)),
      page: query.page,
      pageSize: query.pageSize,
      total: result.total,
      totalPages: result.totalPages,
    };
  });
}

export const OPTIONS = catalogOptions;
