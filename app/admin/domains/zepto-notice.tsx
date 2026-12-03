import type { DomainsReport } from "@/lib/domains/health";
import styles from "../admin.module.css";

/** Why DKIM shows "?" — said once, above the table. */
export function ZeptoNotice({ zepto }: { zepto: DomainsReport["zepto"] }) {
  if (zepto === "ok") return null;
  if (zepto === "off") {
    return (
      <section className={styles.infoBanner}>
        DKIM ключът е само в ZeptoMail → Mail Agents → Domains, затова тук е „?“.
        Bounce и DMARC се проверяват директно в DNS. За да се вижда и DKIM, копирай{" "}
        <code>ZEPTOMAIL_OAUTH_CLIENT_ID</code>, <code>ZEPTOMAIL_OAUTH_CLIENT_SECRET</code> и{" "}
        <code>ZEPTOMAIL_OAUTH_REFRESH_TOKEN</code> от проекта funnel-brand във Vercel в този и
        направи redeploy.
      </section>
    );
  }
  return (
    <section className={styles.errorBanner}>
      ZeptoMail не върна домейните ({zepto.error}). DKIM е „?“; bounce и DMARC са от DNS.
    </section>
  );
}
