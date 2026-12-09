import { afterEach, describe, expect, test } from "bun:test";
import {
  assertPublicHost,
  BlockedHostError,
  isBlockedAddress,
  setHostLookup,
} from "@/lib/net/ssrf";

afterEach(() => setHostLookup(null));

describe("isBlockedAddress", () => {
  test("blocked IPv4 ranges", () => {
    for (const ip of [
      "0.0.0.0", "0.1.2.3", "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
      "127.0.0.1", "127.255.0.9", "169.254.169.254", "172.16.0.1", "172.31.255.255",
      "192.0.0.8", "192.0.2.1", "192.168.1.1", "198.18.0.1", "198.19.255.255",
      "198.51.100.7", "203.0.113.9", "224.0.0.1", "239.1.1.1", "240.0.0.1", "255.255.255.255",
    ]) {
      expect(isBlockedAddress(ip)).toBe(true);
    }
  });

  test("public IPv4 and range edges pass", () => {
    for (const ip of [
      "8.8.8.8", "1.1.1.1", "100.63.255.255", "100.128.0.1", "172.15.255.255", "172.32.0.1",
      "169.253.0.1", "192.0.1.1", "192.169.0.1", "198.17.0.1", "198.20.0.1", "198.51.101.1",
      "203.0.112.1", "93.184.216.34",
    ]) {
      expect(isBlockedAddress(ip)).toBe(false);
    }
  });

  test("blocked IPv6 ranges", () => {
    for (const ip of [
      "::", "::1", "0:0:0:0:0:0:0:1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1",
      "fe80::1%eth0", "ff02::1", "2001:db8::1", "2001:0db8:ffff::1", "[::1]",
    ]) {
      expect(isBlockedAddress(ip)).toBe(true);
    }
  });

  test("public IPv6 passes", () => {
    for (const ip of ["2606:4700:4700::1111", "2001:db9::1", "fec0::1", "fb00::1", "::ffff:8.8.8.8"]) {
      expect(isBlockedAddress(ip)).toBe(false);
    }
  });

  test("IPv4-mapped IPv6, dotted and hex", () => {
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:7f00:1")).toBe(true);
    expect(isBlockedAddress("::FFFF:A9FE:A9FE")).toBe(true);
    expect(isBlockedAddress("0:0:0:0:0:ffff:10.1.2.3")).toBe(true);
    expect(isBlockedAddress("::ffff:192.168.0.1")).toBe(true);
    expect(isBlockedAddress("::ffff:8.8.8.8")).toBe(false);
    expect(isBlockedAddress("::ffff:808:808")).toBe(false);
  });

  test("IPv4-compatible ::/96 is blocked in every notation", () => {
    for (const ip of ["::127.0.0.1", "::8.8.8.8", "::7f00:1", "::808:808", "0:0:0:0:0:0:a00:1", "::2", "[::10.0.0.1]"]) {
      expect(isBlockedAddress(ip)).toBe(true);
    }
    expect(isBlockedAddress("::1:0:0")).toBe(false);
  });

  test("NAT64 checks the embedded IPv4", () => {
    expect(isBlockedAddress("64:ff9b::127.0.0.1")).toBe(true);
    expect(isBlockedAddress("64:ff9b::a00:1")).toBe(true);
    expect(isBlockedAddress("64:ff9b::808:808")).toBe(false);
    expect(isBlockedAddress("64:ff9b::8.8.8.8")).toBe(false);
  });

  test("6to4 follows the embedded IPv4; Teredo is blocked", () => {
    expect(isBlockedAddress("2002:a9fe:a9fe::1")).toBe(true);
    expect(isBlockedAddress("2002:7f00:1::")).toBe(true);
    expect(isBlockedAddress("2002:0808:0808::1")).toBe(false);
    expect(isBlockedAddress("2001:0:4136:e378:8000:63bf:3fff:fdd2")).toBe(true);
    expect(isBlockedAddress("2001:4860:4860::8888")).toBe(false);
  });

  test("things that are not IPs are not blocked here", () => {
    for (const x of ["example.com", "", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1:2:3", "::g", "1::2::3"]) {
      expect(isBlockedAddress(x)).toBe(false);
    }
  });
});

describe("assertPublicHost", () => {
  const lookupTo = (...addresses: string[]) => async () =>
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

  test("a public name passes", async () => {
    setHostLookup(lookupTo("93.184.216.34", "2606:2800::1"));
    await expect(assertPublicHost("Example.com.")).resolves.toBeUndefined();
  });

  test("a literal blocked IP is refused without a lookup", async () => {
    setHostLookup(async () => { throw new Error("must not be called"); });
    for (const host of ["127.0.0.1", "[::1]", "::ffff:7f00:1", "169.254.169.254.", "10.0.0.1"]) {
      await expect(assertPublicHost(host)).rejects.toBeInstanceOf(BlockedHostError);
    }
  });

  test("a literal public IP passes without a lookup", async () => {
    setHostLookup(async () => { throw new Error("must not be called"); });
    await expect(assertPublicHost("8.8.8.8")).resolves.toBeUndefined();
    await expect(assertPublicHost("[2606:4700:4700::1111]")).resolves.toBeUndefined();
  });

  test("a name resolving to a private address is refused", async () => {
    setHostLookup(lookupTo("10.1.2.3"));
    await expect(assertPublicHost("evil.example")).rejects.toBeInstanceOf(BlockedHostError);
  });

  test("ANY blocked address is enough", async () => {
    setHostLookup(lookupTo("93.184.216.34", "::ffff:169.254.169.254"));
    await expect(assertPublicHost("mixed.example")).rejects.toBeInstanceOf(BlockedHostError);
  });

  test("a failed or empty lookup throws (not as a blocked host)", async () => {
    setHostLookup(async () => { throw new Error("ENOTFOUND"); });
    const err = await assertPublicHost("nope.example").catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BlockedHostError);
    setHostLookup(async () => []);
    await expect(assertPublicHost("empty.example")).rejects.toThrow();
  });

  test("the host is lower-cased and the trailing dot stripped before lookup", async () => {
    let seen = "";
    setHostLookup(async (h) => { seen = h; return [{ address: "93.184.216.34" }]; });
    await assertPublicHost("EXAMPLE.com.");
    expect(seen).toBe("example.com");
  });
});
