ALTER TABLE "Order"
  ADD COLUMN "orderStatusTokenHash" VARCHAR(64),
  ADD COLUMN "orderStatusTokenNonce" VARCHAR(64);

CREATE UNIQUE INDEX "Order_orderStatusTokenHash_key"
  ON "Order"("orderStatusTokenHash");

ALTER TABLE "Order"
  ADD CONSTRAINT "Order_orderStatusCredential_complete_check"
  CHECK (
    ("orderStatusTokenHash" IS NULL AND "orderStatusTokenNonce" IS NULL)
    OR
    (
      "orderStatusTokenHash" ~ '^[0-9a-f]{64}$'
      AND "orderStatusTokenNonce" ~ '^[A-Za-z0-9_-]{43}$'
    )
  );
