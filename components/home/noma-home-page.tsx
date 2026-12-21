import { Fragment } from "react";
import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { HeroVideo } from "@/components/home/hero-video";
import { HomeFooter } from "@/components/home/home-footer";
import { HomeHeader } from "@/components/home/home-header";
import { HomeMotion } from "@/components/home/home-motion";
import { NomaProductCard } from "@/components/home/noma-product-card";
import { ProductVideoBanner } from "@/components/home/product-video-banner";
import styles from "@/components/home/noma-home.module.css";
import { getHomeData } from "@/lib/catalog";
import { categoryPath, searchPath, type Market } from "@/lib/market";

export async function NomaHomePage({ market }: { market: Market }) {
  const isUS = market === "US";
  const { products } = await getHomeData({ market });
  const categories = Array.from(
    new Map(products.map((product) => [product.category.slug, product.category])).values(),
  );
  const showCategoryRail = categories.length >= 3;
  const firstProducts = products.slice(0, 4);
  const remainingProducts = products.slice(4);
  const desktopVideoAfterIndex = Math.min(3, remainingProducts.length - 1);

  return (
    <div className={`noma-home ${styles.home}`} data-noma-home>
      <HomeMotion />
      <HomeHeader market={market} />

      {/* 3D showroom preserved in project for future reuse. */}
      <section className={styles.staticHero} id="inicio" aria-labelledby="noma-hero-title">
        <div className={styles.staticHeroStage}>
          <HeroVideo />
          <div className={styles.houseShade} />
          <div className={styles.filmGrain} />

          <div className={styles.heroContent}>
            <p className={styles.heroEyebrow}>{isUS ? "Interiors · Furniture · Custom" : "Interiores · Mobiliário · Planejados"}</p>
            <h1 id="noma-hero-title">
              {isUS ? <>Design at <em>living scale.</em></> : <>Design em <em>escala real.</em></>}
            </h1>
            <p className={styles.heroIntro}>
              {isUS ? "Furniture with considered materials and lasting comfort, made for the rhythm of your home." : "Móveis de materiais honestos e conforto duradouro, feitos para o ritmo da sua casa."}
            </p>
            <div className={styles.heroActions}>
              <Link href="#colecao-produtos" className={styles.lightButton}>
                {isUS ? "Shop products" : "Ver produtos"} <ArrowRight aria-hidden="true" size={17} />
              </Link>
              <Link href={searchPath(market)} className={styles.ghostButton}>
                {isUS ? "Browse catalog" : "Explorar catálogo"}
              </Link>
            </div>
          </div>
        </div>
      </section>

      <section className={styles.productsSection} id="colecao-produtos" data-home-product-count={products.length}>
        <div className={styles.shell}>
          <div className={styles.productsHeading} data-reveal>
            <div>
              <p className={styles.kicker}>{isUS ? "Noma Store" : "Loja Noma"}</p>
              <h2>{isUS ? "Featured products" : "Produtos em destaque"}</h2>
              <p className={styles.productsSubhead}>
                {isUS ? "A considered edit of pieces chosen for their form, material, and comfort." : "Uma curadoria de peças escolhidas pela forma, matéria e conforto."}
              </p>
            </div>
            <Link href={searchPath(market)} className={styles.roundLink} aria-label={isUS ? "View all products" : "Ver todos os produtos"}>
              <ArrowRight aria-hidden="true" size={22} />
            </Link>
          </div>

          {firstProducts.length > 0 && (
            <div className={`${styles.storeProductGrid} ${styles.featuredProductGrid}`}>
              {firstProducts.map((product, index) => (
                <NomaProductCard key={product.id} product={product} market={market} index={index} variant="featured" />
              ))}
            </div>
          )}
        </div>

        <ProductVideoBanner placement="mobile" />

        <div className={styles.shell}>
          <div className={`${styles.storeProductGrid} ${styles.featuredProductGrid} ${products.length > 0 ? styles.productGridContinuation : ""}`}>
            {remainingProducts.map((product, index) => (
              <Fragment key={product.id}>
                <NomaProductCard product={product} market={market} index={index + 4} variant="featured" />
                {index === desktopVideoAfterIndex && <ProductVideoBanner placement="desktop" />}
              </Fragment>
            ))}
            {remainingProducts.length === 0 && <ProductVideoBanner placement="desktop" />}
          </div>

          {showCategoryRail && (
            <nav className={styles.categoryRail} aria-label="Atalhos do catálogo" data-reveal>
              <Link href={`${searchPath(market)}?sort=relevance`}>{isUS ? "Best sellers" : "Mais vendidos"}</Link>
              {categories.map((category) => (
                <Link href={categoryPath(market, category.slug)} key={category.id}>
                  {category.name}
                </Link>
              ))}
            </nav>
          )}
        </div>
      </section>

      <HomeFooter market={market} />
    </div>
  );
}
