import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StoreInformationPage } from "@/components/store-information-page";
import { informationPage, informationSlugs } from "@/lib/store-information";
import { absoluteUrl } from "@/lib/utils";

type Props = { params: Promise<{ info: string }> };

export function generateStaticParams() { return informationSlugs.BR.map((info) => ({ info })); }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { info } = await params;
  const page = informationPage("BR", info);
  if (!page) return { robots: { index: false, follow: false } };
  return { title: page.title, description: page.lead, alternates: { canonical: absoluteUrl(`/br/${info}`) } };
}

export default async function BrInformationPage({ params }: Props) {
  const { info } = await params;
  if (!informationPage("BR", info)) notFound();
  return <StoreInformationPage market="BR" slug={info} />;
}
