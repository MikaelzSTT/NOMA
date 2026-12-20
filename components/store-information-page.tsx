import Link from "next/link";
import { ASSISTED_PURCHASE_WHATSAPP_URL } from "@/lib/assisted-purchase-contact";
import { marketHomePath, searchPath, type Market } from "@/lib/market";
import { informationPage } from "@/lib/store-information";
import { OrderStatusLookup } from "./order-status-lookup";
import styles from "./store-information-page.module.css";

export function StoreInformationPage({ market, slug }: { market: Market; slug: string }) {
  const page = informationPage(market, slug);
  if (!page) return null;
  const isBR = market === "BR";
  const isContact = slug === (isBR ? "contato" : "contact");
  const isOrder = slug === (isBR ? "acompanhe-pedido" : "track-order");

  return (
    <article className={styles.page}>
      <div className={styles.shell}>
        <nav className={styles.breadcrumb} aria-label={isBR ? "Navegação" : "Breadcrumb"}>
          <Link href={marketHomePath(market)}>{isBR ? "Início" : "Home"}</Link><span aria-hidden="true">/</span><span>{page.title}</span>
        </nav>
        <header className={styles.hero}>
          <p className={styles.eyebrow}>NOMA · {isBR ? "Informações" : "Information"}</p>
          <h1>{page.title}</h1>
          <p>{page.lead}</p>
        </header>
        <div className={styles.content}>
          <div className={styles.sections}>
            {page.sections.map((section) => (
              <section key={section.heading}>
                <h2>{section.heading}</h2>
                {section.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
                {section.items && <ul>{section.items.map((item) => <li key={item}>{item}</li>)}</ul>}
              </section>
            ))}
            {isContact && (
              <a className={styles.primaryLink} href={ASSISTED_PURCHASE_WHATSAPP_URL} target="_blank" rel="noopener noreferrer">
                {isBR ? "Conversar pelo WhatsApp" : "Contact via WhatsApp"} <span aria-hidden="true">↗</span>
              </a>
            )}
            {isOrder && isBR && <OrderStatusLookup />}
            {page.note && <aside className={styles.note}><strong>{isBR ? "Informação pendente" : "Pending confirmation"}</strong><p>{page.note}</p></aside>}
          </div>
          <aside className={styles.side}>
            <p className={styles.eyebrow}>{isBR ? "Continue explorando" : "Keep exploring"}</p>
            <Link href={searchPath(market)}>{isBR ? "Ver produtos" : "Browse products"} <span aria-hidden="true">↗</span></Link>
            <Link href={`${marketHomePath(market)}/${isBR ? "contato" : "contact"}`}>{isBR ? "Fale conosco" : "Contact us"} <span aria-hidden="true">↗</span></Link>
          </aside>
        </div>
      </div>
    </article>
  );
}
