import { describe, expect, test } from "bun:test";
import {
  removeRecipientsBodySchema,
  sendJobBodySchema,
} from "../lib/validation/email-job";

const base = { subject: "Hi", html: "<p>x</p>", recipients: ["a@x.com"] };

describe("sendJobBodySchema hardening", () => {
  test("CR/LF in subject and from become one space", () => {
    const r = sendJobBodySchema.safeParse({
      ...base,
      subject: "Hello\r\n\r\nWorld\n",
      from: "Ana\r\nBcc <a@x.com>",
    });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.subject).toBe("Hello World");
      expect(r.data.from).toBe("Ana Bcc <a@x.com>");
    }
  });

  test("rejects address strings over 320 characters", () => {
    expect(
      sendJobBodySchema.safeParse({ ...base, recipients: ["a".repeat(321)] }).success,
    ).toBe(false);
    expect(
      removeRecipientsBodySchema.safeParse({ emails: ["a".repeat(321)] }).success,
    ).toBe(false);
    expect(
      sendJobBodySchema.safeParse({ ...base, recipients: ["a".repeat(320)] }).success,
    ).toBe(true);
  });

  test("caps merge fields and value length", () => {
    const fields = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    const ok = sendJobBodySchema.safeParse({ ...base, merge: { "a@x.com": fields(200) } });
    const many = sendJobBodySchema.safeParse({ ...base, merge: { "a@x.com": fields(201) } });
    const long = sendJobBodySchema.safeParse({
      ...base,
      merge: { "a@x.com": { name: "x".repeat(100_001) } },
    });
    expect(ok.success).toBe(true);
    expect(many.success).toBe(false);
    expect(long.success).toBe(false);
  });
});
