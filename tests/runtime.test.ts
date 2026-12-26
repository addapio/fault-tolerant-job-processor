import { describe, expect, it } from "vitest";
import { defaultJobRuntime, retryDelayMs } from "../src/jobs/runtime.ts";

describe("retry backoff", () => {
  it("doubles the delay ceiling and caps it before applying full jitter", () => {
    const runtime = {
      ...defaultJobRuntime,
      random: () => 0.25,
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 500,
    };

    expect(retryDelayMs(1, runtime)).toBe(25);
    expect(retryDelayMs(2, runtime)).toBe(50);
    expect(retryDelayMs(4, runtime)).toBe(125);
    expect(retryDelayMs(8, runtime)).toBe(125);
  });
});
