import { describe, expect, it } from "vitest";
import { loadEnvironment } from "../src/config/env.ts";

describe("environment configuration", () => {
  it("uses documented defaults", () => {
    expect(loadEnvironment({})).toEqual({
      NODE_ENV: "development",
      PORT: 3000,
      DATABASE_PATH: "./data/jobs.sqlite",
    });
  });

  it("rejects invalid port values", () => {
    expect(() => loadEnvironment({ PORT: "70000" })).toThrow(/Invalid environment configuration/);
  });
});
