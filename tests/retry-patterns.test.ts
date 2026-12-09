import { describe, expect, test } from "bun:test";
import { isTemporaryDeliveryError } from "../lib/deliveries/retry";

describe("enhanced status codes inside IP addresses", () => {
  test("a permanent diagnostic with an IP address is not temporary", () => {
    expect(
      isTemporaryDeliveryError("554 5.7.1 Client host [185.4.12.9] blocked"),
    ).toBe(false);
  });

  test("a real 4.x.x code stays temporary", () => {
    expect(isTemporaryDeliveryError("451 4.7.1 try again later")).toBe(true);
    expect(isTemporaryDeliveryError("Deferred: 4.2.2 mailbox busy.")).toBe(true);
  });
});

describe("send errors from lib/email/send.ts", () => {
  test("unreachable before the request was sent is temporary", () => {
    expect(
      isTemporaryDeliveryError("ZeptoMail unreachable (not sent): fetch failed"),
    ).toBe(true);
    expect(isTemporaryDeliveryError("ZeptoMail unreachable (not sent)")).toBe(true);
    expect(
      isTemporaryDeliveryError(
        "Temporary problem, retry 1/3 scheduled: ZeptoMail unreachable (not sent)",
      ),
    ).toBe(true);
  });

  test("delivery unknown is never retried, even with a temporary pattern", () => {
    expect(
      isTemporaryDeliveryError("ZeptoMail connection dropped, delivery unknown: ECONNRESET"),
    ).toBe(false);
    expect(isTemporaryDeliveryError("fetch failed (delivery unknown)")).toBe(false);
    expect(isTemporaryDeliveryError("Request timed out, delivery unknown")).toBe(false);
  });
});
