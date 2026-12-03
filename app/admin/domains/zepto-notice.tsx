import Link from "next/link";
import type { DomainsReport } from "@/lib/domains/health";
import styles from "../admin.module.css";
import { ConnectZeptoForm } from "./connect-zepto-form";

/** Why DKIM shows "?" — said once, above the table; `connect` adds the form. */
export function ZeptoNotice({
  zepto,
  connect = false,
}: {
  zepto: DomainsReport["zepto"];
  connect?: boolean;
}) {
  if (zepto === "ok") return null;
  const action = connect ? (
    <div className={styles.zeptoConnectWrap}>
      <ConnectZeptoForm />
    </div>
  ) : (
    <>
      {" "}
      Свързва се от <Link href="/admin/domains">Домейни</Link>.
    </>
  );
  if (zepto === "off") {
    return (
      <section className={styles.infoBanner}>
        DKIM ключът е само в ZeptoMail, затова тук е „?“. Bounce и DMARC се проверяват директно в DNS.
        {action}
      </section>
    );
  }
  return (
    <section className={styles.errorBanner}>
      ZeptoMail не върна домейните ({zepto.error}). DKIM е „?“; bounce и DMARC са от DNS.
      {action}
    </section>
  );
}
