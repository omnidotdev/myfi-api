import { createSynapseClient } from "@omnidotdev/providers/ai";

import askOnceMore from "lib/ai/askOnceMore";
import { INFER_MAX_TOKENS, inferModel } from "lib/ai/models";
import { SYNAPSE_BASE_URL } from "lib/ai/synapse";

/** Result returned by LLM inference */
interface InferenceResult {
  debitAccountId: string;
  creditAccountId: string;
  confidence: number;
  reasoning: string;
}

interface AccountInfo {
  id: string;
  name: string;
  code: string | null;
  type: string;
}

interface InferCategoryInput {
  merchantName: string | null;
  memo: string | null;
  amount: number;
  isIncome: boolean;
  bookType: string;
  accounts: AccountInfo[];
}

// The gateway's myfi default (a small model suited to high-volume
// categorization) unless MYFI_INFER_MODEL overrides it
const MODEL = inferModel();

// Route through the Synapse gateway (allowance enforcement, metering, billing),
// not a direct provider call. No default key: every call carries the
// product-scoped key for the book's workspace. Null when the gateway is not
// configured, which disables LLM inference (rules apply upstream)
const client = SYNAPSE_BASE_URL
  ? createSynapseClient({ baseUrl: SYNAPSE_BASE_URL, model: MODEL })
  : null;

/** Markdown code fence some models wrap a JSON answer in */
const CODE_FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

/**
 * Validate the model's raw answer against the book's accounts. Returns null
 * when the answer is unusable: blank, cut off or otherwise not JSON, naming an
 * account code outside the chart, or naming the same account on both sides.
 * The confidence is clamped to [0, 1] and a malformed one reads as 0, so a bad
 * confidence can never auto-approve an entry
 * @param text - The model's answer text
 * @param accounts - The book's active chart of accounts
 */
export const parseInference = (
  text: string,
  accounts: AccountInfo[],
): InferenceResult | null => {
  const trimmed = text.trim();
  if (!trimmed) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed.replace(CODE_FENCE, "$1"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;

  const r = raw as Record<string, unknown>;
  const debitCode =
    typeof r.debitAccountCode === "string" ? r.debitAccountCode : null;
  const creditCode =
    typeof r.creditAccountCode === "string" ? r.creditAccountCode : null;
  if (!debitCode || !creditCode || debitCode === creditCode) return null;

  // Resolve account codes to IDs
  const debitAccount = accounts.find((a) => a.code === debitCode);
  const creditAccount = accounts.find((a) => a.code === creditCode);
  if (!debitAccount || !creditAccount) return null;

  const confidenceRaw = typeof r.confidence === "number" ? r.confidence : NaN;
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : 0;

  return {
    debitAccountId: debitAccount.id,
    creditAccountId: creditAccount.id,
    confidence,
    reasoning: typeof r.reasoning === "string" ? r.reasoning.trim() : "",
  };
};

/**
 * Use LLM inference to categorize a transaction.
 * Returns suggested debit/credit accounts with confidence, or null when the
 * model's answer is still unusable after one retry. Gateway failures (e.g. 402 when the included AI
 * allowance is used) throw a SynapseRequestError carrying the status, for the
 * caller's book AI runner to classify
 * @param input - Transaction details and available accounts
 * @param apiKey - Product-scoped Synapse key billed to the book's workspace
 */
const inferCategory = async (
  input: InferCategoryInput,
  apiKey: string,
): Promise<InferenceResult | null> => {
  // Nothing to choose from, so skip the call rather than spend the allowance
  if (!client || input.accounts.length === 0) return null;

  const accountList = input.accounts
    .map((a) => `${a.code ?? "N/A"} | ${a.name} (${a.type})`)
    .join("\n");

  const prompt = `You are a bookkeeping assistant. Categorize this transaction by selecting the best debit and credit accounts from the chart of accounts below.

Transaction:
- Merchant: ${input.merchantName ?? "Unknown"}
- Description: ${input.memo ?? "N/A"}
- Amount: ${input.amount}
- Is income: ${input.isIncome}
- Book type: ${input.bookType}

Chart of Accounts:
${accountList}

Respond with ONLY a JSON object (no markdown, no explanation outside JSON):
{
  "debitAccountCode": "<code of debit account>",
  "creditAccountCode": "<code of credit account>",
  "confidence": <number between 0 and 1>,
  "reasoning": "<brief explanation>"
}`;

  // An unusable answer is asked for once more, then left uncategorized for
  // review rather than saved
  const result = await askOnceMore(async () => {
    const { text } = await client.messages({
      system: "",
      messages: [{ role: "user", content: prompt }],
      maxTokens: INFER_MAX_TOKENS,
      apiKey,
    });

    return parseInference(text, input.accounts);
  });

  if (!result) console.warn("LLM inference returned an unusable answer");

  return result;
};

export default inferCategory;
