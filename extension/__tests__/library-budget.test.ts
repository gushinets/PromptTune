import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { getAll, save, type LibraryEntry } from "@shared/storage";
import { LIMITS } from "@shared/constants";

const MIB = 1024 * 1024;
let data: Record<string, unknown>;
const encoded = (key: string, value: unknown) =>
  new TextEncoder().encode(key + JSON.stringify(value)).byteLength;
const total = (records: Record<string, unknown>) =>
  Object.entries(records).reduce((sum, [key, value]) => sum + encoded(key, value), 0);
const libraryBytes = () =>
  total(
    Object.fromEntries(
      Object.entries(data).filter(
        ([key]) => key === "library" || key.startsWith("portal_library_"),
      ),
    ),
  );
function entry(id: string, size: number, createdAt: number): LibraryEntry {
  return {
    id,
    createdAt,
    original: "x".repeat(Math.floor(size / 2)),
    improved: "y".repeat(Math.floor(size / 2)),
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("navigator", {});
  data = {
    portal_auth_owner: "account-a",
    portal_auth_epoch: "account-a",
    library: Array.from({ length: 5 }, (_, i) => entry(`guest-${i}`, Math.floor(1.06 * MIB), i)),
    "portal_library_account-a": Array.from({ length: 4 }, (_, i) =>
      entry(`account-${i}`, Math.floor(1.075 * MIB), i + 10),
    ),
    optimizer_draft_live: { original: "live draft" },
    installation_id: "stable-id",
  };
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({ ...data }));
  vi.mocked(browser.storage.local.set).mockImplementation(async (values) => {
    const next = { ...data, ...values };
    if (total(next) > 10 * MIB) throw new Error("QUOTA_BYTES");
    data = next;
  });
  vi.mocked(browser.storage.local.remove).mockImplementation(async (keys) => {
    for (const key of [keys].flat()) delete data[key];
  });
});
afterEach(() => vi.unstubAllGlobals());

it("shares the library budget across guest and account keys before hitting Chrome's quota", async () => {
  const incoming = entry("incoming", Math.floor(0.75 * MIB), Date.now());
  const saved = await save(
    { original: incoming.original, improved: incoming.improved },
    undefined,
    "account-a",
  );
  expect((await getAll()).some((item) => item.id === saved.id)).toBe(true);
  expect(libraryBytes()).toBeLessThanOrEqual(LIMITS.MAX_LIBRARY_BYTES);
  expect(data.optimizer_draft_live).toEqual({ original: "live draft" });
  expect(data.installation_id).toBe("stable-id");
});

it("rejects before remote work when reserving would exceed Chrome's quota", async () => {
  const original = structuredClone(data);
  const incoming = entry("incoming", Math.floor(0.75 * MIB), Date.now());
  const persist = vi.fn(async () => {});
  await expect(
    save({ original: incoming.original, improved: incoming.improved }, persist, "account-a"),
  ).rejects.toThrow("Unable to persist the local prompt library.");
  expect(persist).not.toHaveBeenCalled();
  expect(data).toEqual(original);
});

it("preserves libraries during reservation and prunes them only when committing remote success", async () => {
  (data.library as LibraryEntry[]).pop();
  data["portal_library_account-b"] = [entry("other-account", Math.floor(0.1 * MIB), 20)];
  const original = structuredClone(data);
  const incoming = entry("incoming", Math.floor(0.75 * MIB), Date.now());
  const persist = vi.fn(async () => {
    expect((data.pending_library_saves as LibraryEntry[]).length).toBe(1);
    expect(total(data)).toBeLessThanOrEqual(10 * MIB);
    for (const [key, value] of Object.entries(original)) expect(data[key]).toEqual(value);
  });
  const saved = await save(
    { original: incoming.original, improved: incoming.improved },
    persist,
    "account-a",
  );
  expect(persist).toHaveBeenCalledOnce();
  expect((await getAll()).some((item) => item.id === saved.id)).toBe(true);
  expect(libraryBytes()).toBeLessThanOrEqual(LIMITS.MAX_LIBRARY_BYTES);
  expect(data.library).not.toEqual(original.library);
  expect(data.pending_library_saves).toEqual([]);
});

it("preserves every guest and account library if a remote save fails", async () => {
  (data.library as LibraryEntry[]).pop();
  data["portal_library_account-b"] = [entry("other-account", Math.floor(0.1 * MIB), 20)];
  const original = structuredClone(data);
  const incoming = entry("incoming", Math.floor(0.75 * MIB), Date.now());
  await expect(
    save(
      { original: incoming.original, improved: incoming.improved },
      async () => {
        throw new Error("Remote failed");
      },
      "account-a",
    ),
  ).rejects.toThrow("Remote failed");
  for (const [key, value] of Object.entries(original)) expect(data[key]).toEqual(value);
  expect(data.pending_library_saves).toEqual([]);
});
