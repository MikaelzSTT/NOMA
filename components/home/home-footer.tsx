import Link from "next/link";
import { marketHomePath, searchPath, type Market } from "@/lib/market";
import styles from "./noma-home.module.css";

export function HomeFooter({ market = "BR", embedded = true }: { market?: Market; embedded?: boolean }) {
  const isUS = market === "US";
  const homePath = marketHomePath(market);
  const sectionHref = (anchor: string) => `${embedded ? "" : homePath}${anchor}`;
  const infoPath = (br: string, us: string) => `${homePath}/${isUS ? us : br}`;

  return (
    <footer className={styles.footer}>
      <div className={styles.shell}>
        <div className={styles.footerMain}>
          <div className={styles.footerIntro}>
            <Link href={sectionHref("#inicio")} className={styles.footerMark} aria-label={isUS ? "NOMA — home" : "NOMA — início"}>NOMA<span>.</span></Link>
            <p>{isUS ? <>Furniture, interiors, and custom millwork<br />for a more present life.</> : <>Móveis, interiores e marcenaria<br />para uma vida mais presente.</>}</p>
          </div>
          <nav className={styles.footerLinks} aria-label={isUS ? "Footer" : "Rodapé"}>
            <div>
              <h2>{isUS ? "Company" : "Institucional"}</h2>
              <Link href={infoPath("sobre", "about")}>{isUS ? "About NOMA" : "Sobre a NOMA"}</Link>
              <Link href={searchPath(market)}>{isUS ? "Our products" : "Nossos produtos"}</Link>
              <Link href={infoPath("contato", "contact")}>{isUS ? "Contact us" : "Fale conosco"}</Link>
            </div>
            <div>
              <h2>{isUS ? "Customer service" : "Atendimento"}</h2>
              <Link href={infoPath("atendimento", "support")}>{isUS ? "Help center" : "Central de atendimento"}</Link>
              <Link href={infoPath("acompanhe-pedido", "track-order")}>{isUS ? "Track your order" : "Acompanhe seu pedido"}</Link>
              <Link href={infoPath("perguntas-frequentes", "faq")}>{isUS ? "Frequently asked questions" : "Perguntas frequentes"}</Link>
            </div>
            <div>
              <h2>{isUS ? "Policies" : "Políticas"}</h2>
              <Link href={infoPath("trocas-e-devolucoes", "returns")}>{isUS ? "Returns and exchanges" : "Trocas e devoluções"}</Link>
              <Link href={infoPath("privacidade", "privacy")}>{isUS ? "Privacy policy" : "Política de privacidade"}</Link>
              <Link href={infoPath("termos-de-uso", "terms")}>{isUS ? "Terms of use" : "Termos de uso"}</Link>
              <Link href={infoPath("entregas-e-fretes", "shipping")}>{isUS ? "Shipping and delivery" : "Entregas e fretes"}</Link>
            </div>
            <div>
              <h2>{isUS ? "Security & payment" : "Segurança e pagamento"}</h2>
              <Link href={infoPath("seguranca-e-pagamento", "security-and-payment")}>{isUS ? "Payment and security" : "Pagamento via Mercado Pago"}</Link>
              <p className={styles.footerPaymentNote}>{isUS ? "US checkout is not yet available." : "As formas disponíveis são exibidas no checkout."}</p>
            </div>
          </nav>
        </div>
        <div className={styles.footerCompanyDetails} aria-hidden="true" />
        <div className={styles.footerBottom}>
          <p>© 2026 NOMA. {isUS ? "All rights reserved." : "Todos os direitos reservados."}</p>
          <Link href={sectionHref("#inicio")}>{isUS ? "Back to top" : "Voltar ao topo"} ↑</Link>
        </div>
      </div>
    </footer>
  );
}
