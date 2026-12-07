import { redirect } from "next/navigation";
import { hasAdminSession } from "@/lib/auth/admin";
import { getAdminChrome } from "@/lib/admin/chrome";
import { checkSenderDomains } from "@/lib/domains/health";
import styles from "../admin.module.css";
import { AdminShell } from "../shell";
import { AddZeptoDomainForm } from "./add-zepto-domain";
import { ConnectZeptoForm } from "./connect-zepto-form";
import { DomainHealthTable } from "./domain-health";
import { ZeptoNotice } from "./zepto-notice";

export const dynamic = "force-dynamic";

export default async function DomainsPage() {
  if (!(await hasAdminSession())) {
    redirect("/admin?error=unauthorized");
  }

  const [chrome, report] = await Promise.all([getAdminChrome(), checkSenderDomains()]);
  const problems = report.items.filter((item) =>
    item.records.some((r) => r.status === "missing" || r.status === "wrong"),
  ).length;

  return (
    <AdminShell
      active="domains"
      emailPending={chrome.emailPending}
      smsPending={chrome.smsPending}
      overdue={chrome.overdue}
    >
      <header className={styles.pageHeader}>
        <div>
          <h1 className={styles.pageTitle}>Домейни</h1>
          <p className={styles.pageSubtitle}>
            Всеки домейн, от който пращат клиентите: дали DKIM, bounce (SPF) и DMARC са в DNS.
            „Какво да попълня“ дава записите и готово съобщение за клиента.
          </p>
        </div>
      </header>

      <ZeptoNotice zepto={report.zepto} connect />

      {report.zepto === "ok" ? (
        <section className={styles.section}>
          <AddZeptoDomainForm />
          <div className={styles.zeptoConnectWrap}>
            <ConnectZeptoForm again />
          </div>
        </section>
      ) : null}

      <section className={styles.section}>
        <div className={styles.sectionHeader}>
          <h2 className={styles.sectionTitle}>
            Имейл домейни
            <span className={styles.sectionBadge}>{report.items.length}</span>
          </h2>
          <p className={styles.sectionHint}>
            {problems
              ? `${problems} ${problems === 1 ? "домейн има" : "домейна имат"} липсващ запис`
              : "Нищо не липсва"}
          </p>
        </div>
        <DomainHealthTable
          items={report.items}
          bounceHint={report.bounceHint}
          zeptoReady={report.zepto === "ok"}
        />
      </section>
    </AdminShell>
  );
}
