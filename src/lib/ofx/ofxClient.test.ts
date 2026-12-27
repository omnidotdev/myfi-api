import { describe, expect, mock, test } from "bun:test";

import { SafeFetchError } from "@omnidotdev/providers/net";

import type { Transport, TransportResponse } from "@omnidotdev/providers/net";
import type { OfxConnectionConfig } from "./ofxClient";

// The stored OFX password is encrypted, and the cipher reads its key from env
// at load, so set one before importing the client
process.env.TOKEN_ENCRYPTION_KEY = "ab".repeat(32);
const { encryptToken } = await import("lib/encryption/tokenEncryption");
const { fetchOfxTransactions } = await import("./ofxClient");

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

const PUBLIC_ADDRESS = "93.184.216.34";

const publicResolver = async () => [PUBLIC_ADDRESS];

const respond = (
  status: number,
  body = "",
  headers: Record<string, string> = {},
): TransportResponse => ({
  status,
  headers: new Headers(headers),
  body: (async function* () {
    yield new TextEncoder().encode(body);
  })(),
  close: () => {},
});

/** A transport that answers every request the same way and records it */
const transportAnswering = (response: () => TransportResponse) =>
  mock<Transport>(async () => response());

const refusal = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SafeFetchError);
    return (error as SafeFetchError).code;
  }
  throw new Error("expected the fetch to be refused");
};

describe("fetchOfxTransactions", () => {
  test("never sends a request to a host that resolves to an internal address", async () => {
    const transport = transportAnswering(() => respond(200));

    const code = await refusal(
      fetchOfxTransactions(
        config("https://ofx.example.com/ofx"),
        "2026-01-01",
        {
          resolve: async () => ["169.254.169.254"],
          transport,
        },
      ),
    );

    expect(code).toBe("blocked_address");
    expect(transport).not.toHaveBeenCalled();
  });

  test("refuses an IP address in place of a server name", async () => {
    const transport = transportAnswering(() => respond(200));

    const code = await refusal(
      fetchOfxTransactions(
        config("https://169.254.169.254/latest/meta-data"),
        "2026-01-01",
        { resolve: publicResolver, transport },
      ),
    );

    expect(code).toBe("blocked_host");
    expect(transport).not.toHaveBeenCalled();
  });

  test("refuses a server that is not https", async () => {
    const transport = transportAnswering(() => respond(200));

    const code = await refusal(
      fetchOfxTransactions(config("http://ofx.example.com/ofx"), "2026-01-01", {
        resolve: publicResolver,
        transport,
      }),
    );

    expect(code).toBe("scheme_not_allowed");
    expect(transport).not.toHaveBeenCalled();
  });

  test("does not follow a redirect", async () => {
    const transport = transportAnswering(() =>
      respond(302, "", { location: "https://internal.example.com/" }),
    );

    const code = await refusal(
      fetchOfxTransactions(
        config("https://ofx.example.com/ofx"),
        "2026-01-01",
        {
          resolve: publicResolver,
          transport,
        },
      ),
    );

    expect(code).toBe("redirect");
    expect(transport).toHaveBeenCalledTimes(1);
  });

  test("posts the request to a public server, pinned to the checked address", async () => {
    const transport = transportAnswering(() =>
      respond(200, "<OFX><SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</STATUS>", {
        "content-type": "application/x-ofx",
      }),
    );

    await fetchOfxTransactions(
      config("https://ofx.example.com/ofx"),
      "2026-01-01",
      {
        resolve: publicResolver,
        transport,
      },
    );

    expect(transport).toHaveBeenCalledTimes(1);
    const request = transport.mock.calls[0]![0];
    expect(request.method).toBe("POST");
    expect(request.addresses).toEqual([PUBLIC_ADDRESS]);
    expect(request.headers["content-type"]).toBe("application/x-ofx");
  });
});
