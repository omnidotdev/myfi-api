import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { OfxUrlError, assertPublicOfxUrl, isBlockedAddress } from "./ofxUrl";

import type { OfxConnectionConfig } from "./ofxClient";

// The stored OFX password is encrypted, and the cipher reads its key from env
// at load, so set one before importing the client
process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
const { encryptToken } = await import("lib/encryption/tokenEncryption");
const { fetchOfxTransactions } = await import("./ofxClient");

const publicResolver = async () => ["93.184.216.34"];

describe("isBlockedAddress", () => {
  test.each([
    "127.0.0.1",
    "10.0.0.5",
    "172.16.4.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "fe80::1",
    "fe80::1%eth0",
    "fd00::1",
    "fc00::1",
    "ff02::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::a00:1",
    "2001:db8::1",
    "not-an-ip",
  ])("blocks %s", (address) => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  test.each([
    "93.184.216.34",
    "8.8.8.8",
    "172.32.0.1",
    "2606:4700:4700::1111",
  ])("allows public %s", (address) => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("assertPublicOfxUrl", () => {
  test("allows an https URL whose host resolves only to public addresses", async () => {
    const url = await assertPublicOfxUrl(
      "https://ofx.bank.example/ofx",
      publicResolver,
    );
    expect(url.hostname).toBe("ofx.bank.example");
  });

  test.each([
    ["plain http", "http://ofx.bank.example/ofx"],
    ["a non-http scheme", "file:///etc/passwd"],
    ["embedded credentials", "https://user:pass@ofx.bank.example/ofx"],
    ["a non-default port", "https://ofx.bank.example:8080/ofx"],
    ["a loopback literal", "https://127.0.0.1/ofx"],
    ["cloud metadata", "https://169.254.169.254/latest/meta-data"],
    ["an IPv6 loopback literal", "https://[::1]/ofx"],
    ["a mapped IPv4 literal", "https://[::ffff:10.0.0.1]/ofx"],
    ["garbage", "not a url"],
  ])("refuses %s", async (_label, raw) => {
    await expect(assertPublicOfxUrl(raw, publicResolver)).rejects.toThrow(
      OfxUrlError,
    );
  });

  test("refuses a host that resolves to a private address", async () => {
    await expect(
      assertPublicOfxUrl("https://internal.example/ofx", async () => [
        "10.43.0.10",
      ]),
    ).rejects.toThrow(OfxUrlError);
  });

  test("refuses a host when ANY resolved address is private", async () => {
    await expect(
      assertPublicOfxUrl("https://split.example/ofx", async () => [
        "93.184.216.34",
        "127.0.0.1",
      ]),
    ).rejects.toThrow(OfxUrlError);
  });

  test("refuses a host that does not resolve", async () => {
    await expect(
      assertPublicOfxUrl("https://nowhere.example/ofx", async () => {
        throw new Error("ENOTFOUND");
      }),
    ).rejects.toThrow(OfxUrlError);
  });
});

describe("fetchOfxTransactions", () => {
  const config = (ofxUrl: string): OfxConnectionConfig => ({
    ofxUrl,
    org: "ORG",
    fid: "1234",
    username: "user",
    encryptedPassword: encryptToken("secret"),
    accountNumber: "000123",
    routingNumber: "011000015",
    accountType: "CHECKING",
  });

  afterEach(() => {
    mock.restore();
  });

  test("never sends a request to an internal address", async () => {
    const fetchSpy = spyOn(globalThis, "fetch");

    await expect(
      fetchOfxTransactions(
        config("https://169.254.169.254/latest/meta-data"),
        "2026-01-01",
      ),
    ).rejects.toThrow(OfxUrlError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("calls a public server with a timeout and without following redirects", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</STATUS>"),
    );

    await fetchOfxTransactions(config("https://8.8.8.8/ofx"), "2026-01-01");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });
});
