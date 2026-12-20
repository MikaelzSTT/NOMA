import "server-only";

import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { PaymentStatus } from "@/generated/prisma/client";
import { db } from "@/lib/db";

const TOKEN_PREFIX = "noma_ord_";
const TOKEN_NONCE_BYTES = 32;
const TOKEN_HASH_BYTES = 32;
const TOKEN_CONTEXT = "noma-order-status-v1";
const DUMMY_TOKEN_HASH = "0".repeat(TOKEN_HASH_BYTES * 2);

export type PublicPaymentStatus =
  | "pending"
  | "processing"
  | "approved"
  | "rejected"
  | "cancelled"
  | "refunded";

type StoredCredential = {
  orderStatusTokenHash?: string | null;
  orderStatusTokenNonce?: string | null;
};

export function createOrderStatusCredential(secret: string) {
  assertTokenSecret(secret);
  const nonce = randomBytes(TOKEN_NONCE_BYTES).toString("base64url");
  const token = deriveToken(secret, nonce);

  return {
    token,
    tokenHash: hashOrderStatusToken(token),
    nonce,
  };
}

export function recoverOrderStatusToken(
  credential: StoredCredential,
  secret: string,
) {
  const storedHash = normalizedStoredHash(credential.orderStatusTokenHash);
  const nonce = normalizedNonce(credential.orderStatusTokenNonce);
  if (!storedHash && !nonce) return { type: "legacy" as const };
  if (!storedHash || !nonce) return { type: "invalid" as const };

  assertTokenSecret(secret);
  const token = deriveToken(secret, nonce);
  if (!safeHashEqual(hashOrderStatusToken(token), storedHash)) {
    return { type: "invalid" as const };
  }
  return { type: "credential" as const, token };
}

export async function getAuthorizedOrderStatus(
  publicOrderNumber: string,
  token: string,
) {
  const orderNumber = sanitizeOrderNumber(publicOrderNumber);
  const presentedHash = hashOrderStatusToken(token);
  const order = orderNumber
    ? await db.order.findUnique({
      where: { publicOrderNumber: orderNumber },
      select: {
        publicOrderNumber: true,
        paymentStatus: true,
        updatedAt: true,
        orderStatusTokenHash: true,
      },
    })
    : null;
  const storedHash = normalizedStoredHash(order?.orderStatusTokenHash) ?? DUMMY_TOKEN_HASH;

  if (!safeHashEqual(presentedHash, storedHash) || !order?.orderStatusTokenHash) {
    return null;
  }

  return {
    orderNumber: order.publicOrderNumber,
    status: publicPaymentStatus(order.paymentStatus),
    updatedAt: order.updatedAt.toISOString(),
  };
}

export function matchesOrderStatusToken(
  storedTokenHash: string | null | undefined,
  token: string | null | undefined,
) {
  const storedHash = normalizedStoredHash(storedTokenHash);
  const presentedHash = hashOrderStatusToken(token ?? "");
  return safeHashEqual(presentedHash, storedHash ?? DUMMY_TOKEN_HASH)
    && storedHash != null;
}

export function orderStatusCookieName(publicOrderNumber: string) {
  const fingerprint = createHash("sha256")
    .update(publicOrderNumber, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `noma_order_status_${fingerprint}`;
}

export function extractOrderStatusBearerToken(authorization: string | null) {
  if (!authorization || authorization.length > 160) return "";
  const match = authorization.match(/^Bearer (noma_ord_[A-Za-z0-9_-]{43})$/);
  return match?.[1] ?? "";
}

export function publicPaymentStatus(status: PaymentStatus): PublicPaymentStatus {
  switch (status) {
    case "IN_PROCESS":
      return "processing";
    case "APPROVED":
      return "approved";
    case "REJECTED":
      return "rejected";
    case "CANCELLED":
      return "cancelled";
    case "REFUNDED":
      return "refunded";
    case "PENDING":
    default:
      return "pending";
  }
}

export function isSecureOrderAccessRequest(request: Request) {
  const url = new URL(request.url);
  if (url.protocol === "https:") return true;

  return process.env.NODE_ENV === "development"
    && url.protocol === "http:"
    && ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
}

export function hashOrderStatusToken(token: string) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function deriveToken(secret: string, nonce: string) {
  const value = createHmac("sha256", secret)
    .update(`${TOKEN_CONTEXT}:${nonce}`, "utf8")
    .digest("base64url");
  return `${TOKEN_PREFIX}${value}`;
}

function assertTokenSecret(secret: string) {
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("order_status_token_secret_not_configured");
  }
}

function normalizedStoredHash(value: string | null | undefined) {
  return value && /^[a-f0-9]{64}$/.test(value) ? value : null;
}

function normalizedNonce(value: string | null | undefined) {
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}

function safeHashEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  if (leftBuffer.length !== TOKEN_HASH_BYTES || rightBuffer.length !== TOKEN_HASH_BYTES) {
    return false;
  }
  return timingSafeEqual(leftBuffer, rightBuffer);
}

function sanitizeOrderNumber(value: string) {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return cleaned && cleaned.length <= 32 ? cleaned : null;
}
