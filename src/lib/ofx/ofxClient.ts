import { safeFetch } from "@omnidotdev/providers/net";

import { decryptToken } from "lib/encryption/tokenEncryption";
import parseOfx from "lib/import/parseOfx";
import namedError from "lib/logging/namedError";

import type { SafeFetchOptions } from "@omnidotdev/providers/net";
import type { ParsedTransaction } from "lib/import/importTransactions";

/** How long an OFX server gets to answer before the request is abandoned */
const OFX_REQUEST_TIMEOUT_MS = 30_000;

/** Largest OFX response read; a 90-day statement is far smaller */
const OFX_MAX_BYTES = 10 * 1024 * 1024;

/** Name resolution and transport, injectable for tests */
type OfxFetchOptions = Pick<SafeFetchOptions, "resolve" | "transport">;

type OfxConnectionConfig = {
  /** Bank's OFX server URL */
  ofxUrl: string;
  /** OFX organization ID (from FI directory) */
  org: string;
  /** OFX FI ID */
  fid: string;
  /** User's online banking username */
  username: string;
  /** User's online banking password (encrypted) */
  encryptedPassword: string;
  /** Bank account number */
  accountNumber: string;
  /** Bank routing number */
  routingNumber: string;
  /** Account type: CHECKING, SAVINGS, CREDITCARD */
  accountType: string;
};

/**
 * Build an OFX request for statement download (SGML v1 format).
 * Most US banks still use OFX v1 (SGML)
 */
const buildOfxRequest = (
  config: OfxConnectionConfig,
  startDate: string,
): string => {
  const password = decryptToken(config.encryptedPassword);
  const now = new Date();
  const dtClient = now
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14);
  // Format: YYYYMMDD
  const dtStart = startDate.replace(/-/g, "");

  const isCreditCard = config.accountType === "CREDITCARD";

  const accountBlock = isCreditCard
    ? `<CCACCTFROM><ACCTID>${config.accountNumber}</CCACCTFROM>`
    : `<BANKACCTFROM><BANKID>${config.routingNumber}<ACCTID>${config.accountNumber}<ACCTTYPE>${config.accountType}</BANKACCTFROM>`;

  const msgSet = isCreditCard ? "CREDITCARDMSGSRQV1" : "BANKMSGSRQV1";
  const trnRq = isCreditCard ? "CCSTMTTRNRQ" : "STMTTRNRQ";
  const stmtRq = isCreditCard ? "CCSTMTRQ" : "STMTRQ";

  return [
    "OFXHEADER:100",
    "DATA:OFXSGML",
    "VERSION:102",
    "SECURITY:NONE",
    "ENCODING:USASCII",
    "CHARSET:1252",
    "COMPRESSION:NONE",
    "OLDFILEUID:NONE",
    "NEWFILEUID:NONE",
    "",
    "<OFX>",
    "<SIGNONMSGSRQV1><SONRQ>",
    `<DTCLIENT>${dtClient}`,
    `<USERID>${config.username}`,
    `<USERPASS>${password}`,
    "<LANGUAGE>ENG",
    `<FI><ORG>${config.org}<FID>${config.fid}</FI>`,
    "<APPID>QWIN<APPVER>2700",
    "</SONRQ></SIGNONMSGSRQV1>",
    `<${msgSet}><${trnRq}><TRNUID>${crypto.randomUUID()}`,
    `<${stmtRq}>`,
    accountBlock,
    `<INCTRAN><DTSTART>${dtStart}<INCLUDE>Y</INCTRAN>`,
    `</${stmtRq}>`,
    `</${trnRq}></${msgSet}>`,
    "</OFX>",
  ].join("\n");
};

/**
 * Fetch transactions from a bank via OFX Direct Connect.
 * @param config - OFX connection configuration
 * @param startDate - Fetch transactions from this date (YYYY-MM-DD)
 * @returns Parsed transactions
 */
const fetchOfxTransactions = async (
  config: OfxConnectionConfig,
  startDate: string,
  options: OfxFetchOptions = {},
): Promise<ParsedTransaction[]> => {
  const requestBody = buildOfxRequest(config, startDate);

  // The server URL is user-supplied (and stored configs predate any check), so
  // fetch it through safeFetch: public https hosts only, the connection pinned
  // to the addresses it checked, and no redirects followed
  const response = await safeFetch(config.ofxUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-ofx",
      accept: "application/ofx",
    },
    body: requestBody,
    timeoutMs: OFX_REQUEST_TIMEOUT_MS,
    maxBytes: OFX_MAX_BYTES,
    ...options,
  });

  if (response.status < 200 || response.status >= 300) {
    throw namedError(
      "OfxRequestFailed",
      `OFX request failed: ${response.status}`,
      response.status,
    );
  }

  const responseText = response.text();

  // Check for OFX error in signon response
  const statusMatch = responseText.match(/<CODE>(\d+)/);
  if (statusMatch && statusMatch[1] !== "0") {
    throw namedError(
      `OfxServerError${statusMatch[1]}`,
      `OFX server returned error code: ${statusMatch[1]}`,
    );
  }

  return parseOfx(responseText);
};

export { fetchOfxTransactions };

export type { OfxConnectionConfig };
