import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";
import {
  parseRecipientsFromFile,
  splitRecipients,
} from "@/lib/validation/recipient-import";

const rows = [
  ["email", "name"],
  ["Anna@Example.com", "Anna"],
  ["boris@example.com", "Boris"],
  ["boris@example.com", "dup"],
  ["not-an-email", ""],
];

function workbookBuffer(bookType: "xlsx" | "xls"): Buffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType }));
}

describe("parseRecipientsFromFile", () => {
  for (const type of ["xlsx", "xls"] as const) {
    test(`reads ${type} workbook`, () => {
      const raw = parseRecipientsFromFile(workbookBuffer(type), `list.${type.toUpperCase()}`);
      expect(raw).toContain("Anna@Example.com");
      const result = splitRecipients(raw);
      expect(result.valid).toEqual(["anna@example.com", "boris@example.com"]);
      expect(result.duplicates).toBe(1);
      expect(result.invalid).toContain("not-an-email");
    });
  }

  test("reads csv as text", () => {
    const csv = Buffer.from("email;name\nanna@example.com;Anna\nbad@\n", "utf-8");
    const result = splitRecipients(parseRecipientsFromFile(csv, "list.csv"));
    expect(result.valid).toEqual(["anna@example.com"]);
    expect(result.invalid).toContain("bad@");
  });
});
