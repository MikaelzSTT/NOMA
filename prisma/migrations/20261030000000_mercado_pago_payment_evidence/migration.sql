-- Additive only. Apply after approval, before publishing the new application.
ALTER TABLE "Order"
  ADD COLUMN "mercadoPagoPaymentUpdatedAt" TIMESTAMP(3),
  ADD COLUMN "mercadoPagoPaymentStatus" VARCHAR(40),
  ADD COLUMN "mercadoPagoPaymentStatusDetail" VARCHAR(100);
