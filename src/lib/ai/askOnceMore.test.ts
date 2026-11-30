import { describe, expect, mock, test } from "bun:test";

import askOnceMore from "./askOnceMore";

describe("askOnceMore", () => {
  test("returns a usable first answer without asking again", async () => {
    const ask = mock(async () => "answer");

    expect(await askOnceMore(ask)).toBe("answer");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  test("asks once more after an unusable answer", async () => {
    const answers = [null, "answer"];
    const ask = mock(async () => answers.shift() ?? null);

    expect(await askOnceMore(ask)).toBe("answer");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test("gives up after the single retry", async () => {
    const ask = mock(async () => null);

    expect(await askOnceMore(ask)).toBeNull();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  test("never retries an error", async () => {
    const ask = mock(async () => {
      throw Object.assign(new Error("allowance used"), { status: 402 });
    });

    await expect(askOnceMore(ask)).rejects.toThrow("allowance used");
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
