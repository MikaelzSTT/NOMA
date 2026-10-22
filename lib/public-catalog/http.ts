import "server-only";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { ZodError } from "zod";
import { checkRateLimit } from "@/lib/rate-limit";
import { CatalogInputError } from "@/lib/public-catalog/query";
import { httpsOrigin } from "@/lib/public-catalog/presentation";

const globalCatalog = globalThis as unknown as { publicCatalogState?: { inFlight: number } };
const state = globalCatalog.publicCatalogState ??= { inFlight: 0 };

function headersFor(request: Request) {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", Vary: "Origin" });
  const origin = request.headers.get("origin");
  const allowed = [process.env.NEXT_PUBLIC_SITE_URL, ...(process.env.CATALOG_CORS_ORIGINS ?? "").split(",")]
    .map((item) => httpsOrigin(item?.trim())).filter(Boolean);
  if (origin && allowed.includes(origin)) headers.set("Access-Control-Allow-Origin", origin);
  return { headers, denied: Boolean(origin && !allowed.includes(origin)) };
}

function failure(code: string, message: string, status: number, headers: Headers) {
  return Response.json({ error: { code, message } }, { status, headers });
}

export async function catalogGet(request: Request, action: () => Promise<unknown>) {
  const { headers, denied } = headersFor(request);
  if (denied) return failure("ORIGIN_NOT_ALLOWED", "Origem não permitida.", 403, headers);
  // A finite set of buckets avoids unbounded memory growth from attacker-controlled IPs.
  // Only trust forwarded IPs when the deployment strips and overwrites this header.
  const forwarded = process.env.CATALOG_TRUST_PROXY === "true" ? request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() : null;
  const ip = forwarded && isIP(forwarded) ? forwarded : "shared";
  const bucket = createHash("sha256").update(ip).digest().readUInt16BE(0) % 4096;
  const globalLimit = checkRateLimit("catalog:global", 600);
  const limit = checkRateLimit(`catalog:bucket:${bucket}`, 60);
  if (!globalLimit.allowed || !limit.allowed) {
    headers.set("Retry-After", String(Math.max(1, Math.ceil((Math.max(globalLimit.resetAt, limit.resetAt) - Date.now()) / 1000))));
    return failure("RATE_LIMITED", "Muitas requisições. Tente novamente em instantes.", 429, headers);
  }
  if (state.inFlight >= 8) {
    headers.set("Retry-After", "5");
    return failure("CATALOG_UNAVAILABLE", "Catálogo indisponível no momento.", 503, headers);
  }
  state.inFlight++;
  try {
    const body = await action();
    if (body === null) return failure("NOT_FOUND", "Produto não encontrado.", 404, headers);
    return Response.json(body, { headers });
  } catch (error) {
    if (error instanceof ZodError || error instanceof CatalogInputError) {
      return failure("INVALID_QUERY", "Parâmetros inválidos.", 400, headers);
    }
    // Never serialize or log source data, Prisma errors, SQL or connection strings.
    return failure("CATALOG_UNAVAILABLE", "Catálogo indisponível no momento.", 503, headers);
  } finally { state.inFlight--; }
}

export function catalogOptions(request: Request) {
  const { headers, denied } = headersFor(request);
  if (denied) return failure("ORIGIN_NOT_ALLOWED", "Origem não permitida.", 403, headers);
  const method = request.headers.get("access-control-request-method");
  if (method && !["GET", "HEAD"].includes(method)) {
    return failure("METHOD_NOT_ALLOWED", "Método não permitido.", 405, headers);
  }
  headers.set("Allow", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  return new Response(null, { status: 204, headers });
}
