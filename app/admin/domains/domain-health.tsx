"use client";

import { Fragment, useState, useTransition } from "react";
import Link from "next/link";
import styles from "../admin.module.css";
import { CopyButton } from "../job-actions";
import {
  clientInstructions,
  dnsProviderName,
  type DomainHealth,
  type RecordCheck,
  type RecordStatus,
} from "@/lib/domains/shared";
import { addZeptoDomainAction, recheckDomainAction, verifyZeptoDomainAction } from "./actions";

type Busy = "check" | "add" | "verify" | null;

function zeptoLabel(item: DomainHealth): string {
  if (!item.inZepto) return "няма го в ZeptoMail";
  return item.zeptoVerified ? "ZeptoMail: потвърден" : "ZeptoMail: чака DNS";
}

const STATUS: Record<RecordStatus, { label: string; className: string }> = {
  ok: { label: "OK", className: styles.badgeSent },
  missing: { label: "липсва", className: styles.badgeFailed },
  wrong: { label: "грешен", className: styles.badgePartial },
  unknown: { label: "?", className: styles.badgeCanceled },
  error: { label: "няма отговор", className: styles.badgePending },
};

function StatusBadge({ record }: { record: RecordCheck | undefined }) {
  if (!record) return <span className={styles.mono}>—</span>;
  const status = STATUS[record.status];
  return (
    <span className={`${styles.badge} ${status.className}`} title={record.note}>
      {status.label}
    </span>
  );
}

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString("bg-BG", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Sofia",
  });
}

function RecordsPanel({ item }: { item: DomainHealth }) {
  const message = clientInstructions(item);
  const provider = dnsProviderName(item.nameserver);
  return (
    <div className={styles.domainPanel}>
      <p className={styles.domainPanelLead}>
        {provider ? (
          <>
            DNS-ът е при <strong>{provider}</strong>.{" "}
          </>
        ) : null}
        Записите се добавят там, не в ZeptoMail.
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th>Запис</th>
              <th>Тип</th>
              <th>Име / Host</th>
              <th>Стойност</th>
              <th>Сега</th>
            </tr>
          </thead>
          <tbody>
            {item.records.map((record) => (
              <tr key={record.id}>
                <td>
                  <strong>{record.label}</strong>
                  <div>
                    <StatusBadge record={record} />
                  </div>
                </td>
                <td className={styles.mono}>{record.type}</td>
                <td>
                  {record.hostShort ? (
                    <div className={styles.domainValue}>
                      <code className={styles.mono}>{record.hostShort}</code>
                      <CopyButton value={record.hostShort} label="Копирай" />
                    </div>
                  ) : (
                    <span className={styles.mono}>—</span>
                  )}
                </td>
                <td>
                  {record.expected ? (
                    <div className={styles.domainValue}>
                      <code className={`${styles.mono} ${styles.domainLongValue}`}>
                        {record.expected}
                      </code>
                      <CopyButton value={record.expected} label="Копирай" />
                    </div>
                  ) : (
                    <span className={styles.domainNote}>{record.note ?? "—"}</span>
                  )}
                </td>
                <td>
                  {record.found.length ? (
                    record.found.map((value) => (
                      <code key={value} className={`${styles.mono} ${styles.domainLongValue}`}>
                        {value}
                      </code>
                    ))
                  ) : (
                    <span className={styles.domainNote}>
                      {record.status === "error" ? "DNS не отговори" : "няма запис"}
                    </span>
                  )}
                  {record.note && record.expected ? (
                    <div className={styles.domainNote}>{record.note}</div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {message ? (
        <div className={styles.domainMessage}>
          <div className={styles.domainMessageHead}>
            <strong>Съобщение за клиента</strong>
            <CopyButton value={message} label="Копирай съобщението" />
          </div>
          <pre className={styles.domainMessageText}>{message}</pre>
        </div>
      ) : (
        <p className={styles.domainPanelLead}>
          Нищо не липсва
          {item.records.some((r) => r.status === "unknown")
            ? " от това, което може да се провери оттук."
            : "."}
        </p>
      )}
    </div>
  );
}

function DomainRow({
  initial,
  bounceHint,
  showClients,
  zeptoReady,
}: {
  initial: DomainHealth;
  bounceHint: string | null;
  showClients: boolean;
  zeptoReady: boolean;
}) {
  const [item, setItem] = useState(initial);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [pending, startTransition] = useTransition();
  const byId = new Map(item.records.map((r) => [r.id, r]));
  const problems = item.records.filter((r) => r.status === "missing" || r.status === "wrong").length;

  function run(kind: Exclude<Busy, null>) {
    setError(null);
    setNote(null);
    setBusy(kind);
    startTransition(async () => {
      const input = { domain: item.domain, clients: item.clients, bounceHint };
      const res =
        kind === "add"
          ? await addZeptoDomainAction(input)
          : kind === "verify"
            ? await verifyZeptoDomainAction(input)
            : await recheckDomainAction(input);
      setBusy(null);
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setItem(res.item);
      if (kind === "add") {
        setOpen(true);
        setNote(res.message ?? null);
      } else if (kind === "verify") {
        setNote(
          res.item.zeptoVerified
            ? "ZeptoMail потвърди домейна. Вече може да се праща от него."
            : "ZeptoMail още не вижда записите. DNS се обновява от няколко минути до час — опитай пак.",
        );
      }
    });
  }

  return (
    <Fragment>
      <tr className={styles.dataRow}>
        <td className={styles.tenantCell}>
          <strong>{item.domain}</strong>
          <div className={styles.domainNote}>
            {[
              showClients && item.clients.length
                ? item.clients.map((c) => c.name).join(", ")
                : showClients
                  ? "само в ZeptoMail"
                  : null,
              dnsProviderName(item.nameserver),
              zeptoReady ? zeptoLabel(item) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {showClients && item.clients.length ? (
            <div className={styles.domainNote}>
              {item.clients.map((c, index) => (
                <Fragment key={c.slug}>
                  {index ? ", " : ""}
                  <Link href={`/admin/clients/${c.slug}`} className={styles.actionLink}>
                    {c.slug}
                  </Link>
                </Fragment>
              ))}
            </div>
          ) : null}
        </td>
        <td>
          <StatusBadge record={byId.get("dkim")} />
        </td>
        <td>
          <StatusBadge record={byId.get("bounce")} />
        </td>
        <td>
          <StatusBadge record={byId.get("dmarc")} />
        </td>
        <td className={styles.timeCell}>
          {pending ? "проверявам…" : timeLabel(item.checkedAt)}
          {error ? <div className={styles.configMissing}>{error}</div> : null}
          {note ? <div className={styles.configOk}>{note}</div> : null}
        </td>
        <td className={styles.actionsCell}>
          <div className={styles.domainActions}>
            {zeptoReady && !item.inZepto ? (
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => run("add")}
                disabled={pending}
              >
                {busy === "add" ? "Добавям…" : "Добави в ZeptoMail"}
              </button>
            ) : null}
            {zeptoReady && item.inZepto && !item.zeptoVerified ? (
              <button
                type="button"
                className={styles.viewButton}
                onClick={() => run("verify")}
                disabled={pending}
                title="ZeptoMail проверява DKIM и bounce записа сега"
              >
                {busy === "verify" ? "Потвърждавам…" : "Потвърди"}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.viewButton}
              onClick={() => run("check")}
              disabled={pending}
            >
              {busy === "check" ? "Проверявам…" : "Провери"}
            </button>
            <button
              type="button"
              className={`${styles.viewButton} ${problems ? styles.domainTodoButton : ""}`}
              onClick={() => setOpen(!open)}
              aria-expanded={open}
            >
              {open ? "Скрий" : problems ? `Какво да попълня (${problems})` : "Какво да попълня"}
            </button>
          </div>
        </td>
      </tr>
      {open ? (
        <tr>
          <td colSpan={6} className={styles.domainPanelCell}>
            <RecordsPanel item={item} />
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}

export function DomainHealthTable({
  items,
  bounceHint,
  showClients = true,
  zeptoReady = false,
}: {
  items: DomainHealth[];
  bounceHint: string | null;
  showClients?: boolean;
  /** ZeptoMail is connected: rows can add the domain there and ask it to verify. */
  zeptoReady?: boolean;
}) {
  if (items.length === 0) {
    return (
      <div className={styles.empty}>
        Няма домейн за проверка — попълни „From“ в настройките на клиента.
      </div>
    );
  }
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>Домейн</th>
            <th>DKIM</th>
            <th>Bounce / SPF</th>
            <th>DMARC</th>
            <th>Проверено</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <DomainRow
              key={item.domain}
              initial={item}
              bounceHint={bounceHint}
              showClients={showClients}
              zeptoReady={zeptoReady}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}
