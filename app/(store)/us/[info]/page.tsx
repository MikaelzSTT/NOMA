import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { StoreInformationPage } from "@/components/store-information-page";
import { informationPage, informationSlugs } from "@/lib/store-information";
import { absoluteUrl } from "@/lib/utils";

type Props = { params: Promise<{ info: string }> };

export function generateStaticParams() { return informationSlugs.US.map((info) => ({ info })); }

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { info } = await params;
  const page = informationPage("US", info);
  if (!page) return { robots: { index: false, follow: false } };
  return { title: page.title, description: page.lead, alternates: { canonical: absoluteUrl(`/us/${info}`) } };
}

export default async function UsInformationPage({ params }: Props) {
  const { info } = await params;
  if (!informationPage("US", info)) notFound();
  return <StoreInformationPage market="US" slug={info} />;
}
