import { checkSenderDomains } from "@/lib/domains/health";
import styles from "../admin.module.css";
import { DomainHealthTable } from "./domain-health";
import { ZeptoNotice } from "./zepto-notice";

/** The "Имейл домейн" section on a client's page; streamed in, DNS can be slow. */
export async function ClientDomains({ slug }: { slug: string }) {
  let report;
  try {
    report = await checkSenderDomains(slug);
  } catch (error) {
    return (
      <p className={styles.empty}>
        Проверката не мина: {error instanceof Error ? error.message : "грешка"}
      </p>
    );
  }
  return (
    <>
      <ZeptoNotice zepto={report.zepto} />
      <DomainHealthTable
        items={report.items}
        bounceHint={report.bounceHint}
        showClients={false}
        zeptoReady={report.zepto === "ok"}
      />
    </>
  );
}

export function ClientDomainsLoading() {
  return <p className={styles.empty}>Проверявам DNS…</p>;
}
