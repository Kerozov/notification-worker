"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import styles from "../admin.module.css";
import { addZeptoDomainAction } from "./actions";

/** A domain no client sends from yet: add it to ZeptoMail so its row and DNS records show below. */
export function AddZeptoDomainForm() {
  const router = useRouter();
  const [domain, setDomain] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setMessage(null);
    // "https://www.example.com/" → "example.com"
    const name = domain
      .trim()
      .toLowerCase()
      .replace(/^[a-z]+:\/\//, "")
      .replace(/^www\./, "")
      .replace(/\/.*$/, "");
    startTransition(async () => {
      const res = await addZeptoDomainAction({ domain: name, clients: [], bounceHint: null });
      if (res.ok) {
        setDomain("");
        setMessage({ ok: true, text: `${res.item.domain}: ${res.message ?? "добавен в ZeptoMail."}` });
        router.refresh();
      } else {
        setMessage({ ok: false, text: res.message });
      }
    });
  }

  return (
    <form className={styles.zeptoConnect} onSubmit={submit}>
      <label className={styles.zeptoConnectField}>
        Нов домейн за ZeptoMail
        <input
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="example.com"
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <div className={styles.zeptoConnectActions}>
        <button type="submit" className={styles.primaryButton} disabled={pending}>
          {pending ? "Добавям…" : "Добави в ZeptoMail"}
        </button>
      </div>
      {message ? (
        <p className={message.ok ? styles.configOk : styles.configMissing}>{message.text}</p>
      ) : null}
    </form>
  );
}
