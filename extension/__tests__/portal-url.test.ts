import { expect, it } from "vitest";
import { isPortalAuthorizeUrlAllowed } from "@shared/portal-url";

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
