CREATE TYPE "CheckoutChannel" AS ENUM ('WEB', 'MOBILE');

ALTER TABLE "Order"
  ADD COLUMN "checkoutChannel" "CheckoutChannel" NOT NULL DEFAULT 'WEB';
