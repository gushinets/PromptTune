import { expect, it } from "vitest";
import { isPortalAuthorizeUrlAllowed, isPortalPurchaseUrlAllowed } from "@shared/portal-url";

it.each([
  "http://localhost:39669/ru/backend/authorize",
  "http://127.0.0.1:39669/ru/backend/authorize",
  "http://[::1]:39669/ru/backend/authorize",
])("allows explicit local HTTP authorize %s only with a local API", (url) => {
  expect(isPortalAuthorizeUrlAllowed(url, "http://localhost:8099", true)).toBe(true);
  expect(isPortalAuthorizeUrlAllowed(url, "http://localhost:8099", false)).toBe(false);
  expect(isPortalAuthorizeUrlAllowed(url, "https://api.anytoolai.store", true)).toBe(false);
});

it.each([
  "http://portal.example.com/authorize",
  "http://localhost.evil/authorize",
  "http://192.168.1.2/authorize",
  "javascript:alert(1)",
  "http://user:pass@localhost:39669/authorize",
])("rejects unsafe authorize %s", (url) => {
  expect(isPortalAuthorizeUrlAllowed(url, "http://localhost:8099", true)).toBe(false);
});

it("retains ordinary HTTPS authorization", () => {
  expect(
    isPortalAuthorizeUrlAllowed(
      "https://portal.example.com/authorize",
      "https://api.anytoolai.store",
      false,
    ),
  ).toBe(true);
});

it("opens the Portal product-card route handed off by DEV-962", () => {
  expect(
    isPortalPurchaseUrlAllowed(
      "https://portal.test/ru/products/prompt_optimizer",
      "https://api.anytoolai.store",
      false,
    ),
  ).toBe(true);
  expect(
    isPortalPurchaseUrlAllowed(
      "http://localhost:39669/ru/products/prompt_optimizer",
      "http://localhost:8099",
      true,
    ),
  ).toBe(true);
  expect(
    isPortalPurchaseUrlAllowed(
      "http://localhost:39669/ru/products/prompt_optimizer",
      "http://localhost:8099",
      false,
    ),
  ).toBe(false);
});
it.each([
  "https://portal.test/ru/auth-checkout?product=prompt-optimizer",
  "https://portal.test/ru/products/prompt-optimizer",
  "https://portal.test/ru/products/other",
  "https://portal.test/ru/products/prompt_optimizer?token=secret",
  "https://portal.test/ru/products/prompt_optimizer#paid",
])("rejects obsolete or unrelated purchase URL %s", (url) => {
  expect(isPortalPurchaseUrlAllowed(url, "https://api.anytoolai.store", false)).toBe(false);
});
