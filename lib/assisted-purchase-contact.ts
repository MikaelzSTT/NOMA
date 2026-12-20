const WHATSAPP_PHONE = "5511993595887";
const WHATSAPP_MESSAGE = "Olá, vim pelo site da NOMA e gostaria de atendimento.";

export const ASSISTED_PURCHASE_WHATSAPP_URL =
  "https://wa.me/5511993595887?text=Ol%C3%A1%2C%20vim%20pelo%20site%20da%20NOMA%20e%20gostaria%20de%20atendimento.";

export type AssistedPurchaseContact = {
  channel: "whatsapp";
  url: string;
};

export function assistedPurchaseContact(): AssistedPurchaseContact {
  const url = new URL(ASSISTED_PURCHASE_WHATSAPP_URL);
  const onlyTextParameter = [...url.searchParams.keys()].every((key) => key === "text")
    && [...url.searchParams.keys()].length === 1;

  if (
    url.protocol !== "https:"
    || url.hostname !== "wa.me"
    || url.port
    || url.username
    || url.password
    || url.pathname !== `/${WHATSAPP_PHONE}`
    || url.searchParams.get("text") !== WHATSAPP_MESSAGE
    || !onlyTextParameter
    || url.hash
  ) {
    throw new Error("invalid_assisted_purchase_contact_url");
  }

  return { channel: "whatsapp", url: url.toString() };
}
