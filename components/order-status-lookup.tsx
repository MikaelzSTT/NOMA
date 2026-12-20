"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import styles from "./store-information-page.module.css";

export function OrderStatusLookup() {
  const router = useRouter();
  const [number, setNumber] = useState("");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = number.trim().toUpperCase();
    if (!/^BR[0-9A-F]{16}$/.test(value)) return;
    router.push(`/br/pedido/${encodeURIComponent(value)}/pendente`);
  }

  return (
    <form className={styles.lookup} onSubmit={submit}>
      <label htmlFor="noma-order-number">Número do pedido</label>
      <div><input id="noma-order-number" name="order" value={number} onChange={(event) => setNumber(event.target.value)} placeholder="BR..." autoComplete="off" required pattern="BR[0-9a-fA-F]{16}" /><button type="submit">Consultar status</button></div>
      <p>Por segurança, a consulta só funciona no navegador que recebeu a credencial do pedido.</p>
    </form>
  );
}
