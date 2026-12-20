UPDATE "Product" AS product
SET "roomPreviewImage" = '/images/room-previews/sofa-algarve-minuano.webp'
WHERE product."roomPreviewImage" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "ProductMarketOffer" AS offer
    WHERE offer."productId" = product.id
      AND offer.market = 'BR'
      AND offer.slug = 'sofa-algarve-minuano'
  );
