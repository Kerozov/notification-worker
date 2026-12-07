"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import styles from "../admin.module.css";
import { connectZeptoMailAction } from "./actions";

/**
 * Three values from a Zoho Self Client plus the Mail Agent alias; the server
 * trades the code for a token and keeps it. `again` is the smaller button shown
 * once connected, to widen the scope or change the agent.
 */
export function ConnectZeptoForm({ again = false }: { again?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [code, setCode] = useState("");
  const [agentKey, setAgentKey] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setMessage(null);
    startTransition(async () => {
      const res = await connectZeptoMailAction({ clientId, clientSecret, code, agentKey });
      if (res.ok) {
        setClientSecret("");
        setCode("");
        setMessage({
          ok: true,
          text: `Свързано. ZeptoMail върна ${res.domains} домейна; DKIM се проверява и домейни могат да се добавят.`,
        });
        router.refresh();
      } else {
        setMessage({ ok: false, text: res.message });
      }
    });
  }

  if (!open) {
    return (
      <button
        type="button"
        className={again ? styles.viewButton : styles.primaryButton}
        onClick={() => setOpen(true)}
      >
        {again ? "Свържи ZeptoMail отново" : "Свържи ZeptoMail"}
      </button>
    );
  }

  return (
    <form className={styles.zeptoConnect} onSubmit={submit}>
      <ol className={styles.zeptoConnectSteps}>
        <li>
          Отвори{" "}
          <a href="https://api-console.zoho.eu" target="_blank" rel="noreferrer">
            api-console.zoho.eu
          </a>{" "}
          → <strong>Add Client</strong> → <strong>Self Client</strong> → <strong>Create</strong>.
        </li>
        <li>
          Таб <strong>Generate Code</strong>: Scope <code>Zeptomail.Domains.ALL</code>, 10 минути,
          описание „worker“ → <strong>Create</strong> → копирай кода. Важи 10 минути.
        </li>
        <li>
          Таб <strong>Client Secret</strong>: оттам са Client ID и Client Secret.
        </li>
        <li>
          В ZeptoMail → <strong>Mail Agents</strong> → агентът, от който праща worker-ът →{" "}
          <strong>SMTP/API</strong>: копирай <strong>Mail Agent alias</strong>. Към него се връзват новите
          домейни.
        </li>
      </ol>
      <label className={styles.zeptoConnectField}>
        Client ID
        <input
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <label className={styles.zeptoConnectField}>
        Client Secret
        <input
          type="password"
          value={clientSecret}
          onChange={(e) => setClientSecret(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <label className={styles.zeptoConnectField}>
        Code
        <input
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <label className={styles.zeptoConnectField}>
        Mail Agent alias
        <input
          value={agentKey}
          onChange={(e) => setAgentKey(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          required
        />
      </label>
      <div className={styles.zeptoConnectActions}>
        <button type="submit" className={styles.primaryButton} disabled={pending}>
          {pending ? "Свързвам…" : "Свържи"}
        </button>
        <button type="button" className={styles.viewButton} onClick={() => setOpen(false)} disabled={pending}>
          Затвори
        </button>
      </div>
      {message ? (
        <p className={message.ok ? styles.configOk : styles.configMissing}>{message.text}</p>
      ) : null}
    </form>
  );
}
