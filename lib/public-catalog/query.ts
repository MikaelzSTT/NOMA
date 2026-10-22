import { z } from "zod";
import { productFilterSchema } from "@/lib/validation/product";

export const selections = ["all", "sofas", "moveis", "colchoes"] as const;
export const sorts = ["relevance", "price-asc", "price-desc", "discount", "rating", "newest"] as const;
export const catalogSlug = z.string().min(1).max(180).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const integer = (max: number) => z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().max(max));
const money = z.string().regex(/^\d{1,10}(?:\.\d{1,2})?$/).transform(Number).pipe(z.number().finite().nonnegative());
export const marketQuery = z.strictObject({ market: z.literal("BR").default("BR") });
const listQuery = marketQuery.extend({
  selection: z.enum(selections).default("all"),
  category: z.enum(["moveis", "colchoes"]).optional(),
  q: z.string().trim().max(120).refine((q) => !q || q.length >= 2).refine((q) => !/[\u0000-\u001f\u007f%_]/.test(q)).default(""),
  page: integer(200).default(1),
  pageSize: integer(60).default(24),
  sort: z.enum(sorts).default("relevance"),
  available: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  minPrice: money.optional(),
  maxPrice: money.pipe(z.number().positive()).optional(),
}).refine((value) => value.minPrice == null || value.maxPrice == null || value.minPrice <= value.maxPrice)
  .refine((value) => !value.category || !["moveis", "colchoes"].includes(value.selection) || value.category === value.selection);

export class CatalogInputError extends Error {}

export function readQuery(request: Request) {
  if (request.url.length > 2048) throw new CatalogInputError();
  const params = new URL(request.url).searchParams;
  const result: Record<string, string> = {};
  for (const [key, value] of params) {
    if (["__proto__", "constructor", "prototype"].includes(key) || Object.hasOwn(result, key)) throw new CatalogInputError();
    Object.defineProperty(result, key, { value, enumerable: true });
  }
  return result;
}

export function parseCatalogQuery(request: Request) {
  const query = listQuery.parse(readQuery(request));
  const category = query.category ?? (query.selection === "moveis" || query.selection === "colchoes" ? query.selection : undefined);
  const filters = productFilterSchema.parse({ ...query, category });
  return { query, filters };
}
