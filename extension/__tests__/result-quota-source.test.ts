import { describe, expect, it } from "vitest";
import { getResultQuotaSource } from "@shared/result-quota-source";
import type { ImproveResponse } from "@shared/types";

const receipt = {
  journal_key: "journal",
  idempotency_key: "key",
  operation_id: "operation",
};
const quota = {
  per_minute_remaining: 5,
  per_day_remaining: 5,
  per_minute_total: 10,
  per_day_total: 10,
};

describe("getResultQuotaSource", () => {
  const cases: {
    name: string;
    result: Pick<ImproveResponse, "paid_receipt" | "rate_limit"> | undefined;
    expected: "paid" | "installation" | undefined;
  }[] = [
    { name: "receipt without quota", result: { paid_receipt: receipt }, expected: "paid" },
    {
      name: "receipt takes precedence over installation quota",
      result: { paid_receipt: receipt, rate_limit: { ...quota, quota_source: "installation" } },
      expected: "paid",
    },
    {
      name: "paid quota",
      result: { rate_limit: { ...quota, quota_source: "paid" } },
      expected: "paid",
    },
    {
      name: "installation quota",
      result: { rate_limit: { ...quota, quota_source: "installation" } },
      expected: "installation",
    },
    { name: "quota without source", result: { rate_limit: quota }, expected: undefined },
    { name: "result without provenance", result: {}, expected: undefined },
    { name: "no result", result: undefined, expected: undefined },
  ];
  it.each(cases)("attributes $name", ({ result, expected }) => {
    expect(getResultQuotaSource(result)).toBe(expected);
  });
});
