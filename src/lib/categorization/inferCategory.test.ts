import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("lib/ai/synapse", () => ({
  SYNAPSE_BASE_URL: "https://gateway.test",
  synapseProvisioner: { resolveKey: async () => "unused" },
}));

const mockMessages = mock(
  async (): Promise<{ text: string }> => ({
    text: '{"debitAccountCode":"6000","creditAccountCode":"1000","confidence":0.95,"reasoning":"Office"}',
  }),
);
mock.module("@omnidotdev/providers/ai", () => ({
  createSynapseClient: () => ({ messages: mockMessages }),
}));

const { default: inferCategory, parseInference } = await import(
  "./inferCategory"
);

const accounts = [
  { id: "a1", code: "6000", name: "Office", type: "expense" },
  { id: "a2", code: "1000", name: "Checking", type: "asset" },
];

const answer = (fields: Record<string, unknown>) =>
  JSON.stringify({
    debitAccountCode: "6000",
    creditAccountCode: "1000",
    confidence: 0.95,
    reasoning: "Office purchase",
    ...fields,
  });

describe("parseInference", () => {
  test("resolves a valid answer to account ids", () => {
    expect(parseInference(answer({}), accounts)).toEqual({
      debitAccountId: "a1",
      creditAccountId: "a2",
      confidence: 0.95,
      reasoning: "Office purchase",
    });
  });

  test("accepts an answer wrapped in a markdown code fence", () => {
    const fenced = `\`\`\`json\n${answer({})}\n\`\`\``;
    expect(parseInference(fenced, accounts)?.debitAccountId).toBe("a1");
  });

  test.each([
    ["blank", ""],
    ["whitespace", "  \n "],
    ["a stray mark", "x"],
    ["cut off mid-answer", answer({}).slice(0, 30)],
    ["JSON null", "null"],
  ])("rejects a %s answer", (_label, text) => {
    expect(parseInference(text, accounts)).toBeNull();
  });

  test("rejects an account code outside the chart", () => {
    expect(
      parseInference(answer({ debitAccountCode: "9999" }), accounts),
    ).toBeNull();
  });

  test("rejects the same account on both sides", () => {
    expect(
      parseInference(answer({ creditAccountCode: "6000" }), accounts),
    ).toBeNull();
  });

  test("a malformed confidence reads as 0 so it never auto-approves", () => {
    for (const confidence of ["0.95", "high", null, Number.NaN]) {
      expect(parseInference(answer({ confidence }), accounts)?.confidence).toBe(
        0,
      );
    }
    expect(
      parseInference(answer({ confidence: undefined }), accounts)?.confidence,
    ).toBe(0);
  });

  test("clamps an out-of-range confidence", () => {
    expect(
      parseInference(answer({ confidence: 5 }), accounts)?.confidence,
    ).toBe(1);
    expect(
      parseInference(answer({ confidence: -1 }), accounts)?.confidence,
    ).toBe(0);
  });
});

describe("inferCategory", () => {
  const input = {
    merchantName: "Staples",
    memo: null,
    amount: 42.5,
    isIncome: false,
    bookType: "business",
    accounts,
  };

  beforeEach(() => {
    mockMessages.mockClear();
  });

  test("returns a usable first answer with a single call", async () => {
    const result = await inferCategory(input, "sk-scoped");

    expect(result?.debitAccountId).toBe("a1");
    expect(mockMessages).toHaveBeenCalledTimes(1);
  });

  test("asks once more after an unusable answer", async () => {
    mockMessages.mockResolvedValueOnce({ text: "x" });

    const result = await inferCategory(input, "sk-scoped");

    expect(result?.debitAccountId).toBe("a1");
    expect(mockMessages).toHaveBeenCalledTimes(2);
  });

  test("leaves the transaction uncategorized after the retry is also unusable", async () => {
    mockMessages.mockResolvedValueOnce({ text: "" });
    mockMessages.mockResolvedValueOnce({ text: "   " });

    expect(await inferCategory(input, "sk-scoped")).toBeNull();
    expect(mockMessages).toHaveBeenCalledTimes(2);
  });

  test("makes no call for a book without accounts", async () => {
    expect(
      await inferCategory({ ...input, accounts: [] }, "sk-scoped"),
    ).toBeNull();
    expect(mockMessages).not.toHaveBeenCalled();
  });
});
