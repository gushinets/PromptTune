import { beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { createPortPair } from "./port-mock";
import {
  registerAccountInsertion,
  withContentAccountInsertion,
  ACCOUNT_INSERTION_PORT,
} from "@shared/account-insertion";
import { withPortalAccountLock } from "@shared/portal-session";
let epoch: string;
beforeEach(() => {
  vi.clearAllMocks();
  epoch = "a";
  vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
    portal_auth_epoch: epoch,
  }));
  vi.mocked(browser.storage.session.get).mockResolvedValue({});
});

it("holds account publication through the synchronous content insertion", async () => {
  let publication: Promise<void> | undefined;
  vi.mocked(browser.runtime.connect).mockImplementation(() => {
    const { client, server } = createPortPair(ACCOUNT_INSERTION_PORT);
    const send = vi.mocked(server.postMessage).getMockImplementation()!;
    vi.mocked(server.postMessage).mockImplementation((message) => {
      publication = withPortalAccountLock(async () => {
        epoch = "b";
      });
      send(message);
    });
    registerAccountInsertion(server);
    return client;
  });
  const insert = vi.fn(() => {
    expect(epoch).toBe("a");
    return true;
  });
  await expect(withContentAccountInsertion("a", insert)).resolves.toBe(true);
  expect(insert).toHaveBeenCalledOnce();
  await publication;
  expect(epoch).toBe("b");
});

it("refuses an insertion for an already replaced account", async () => {
  epoch = "b";
  vi.mocked(browser.runtime.connect).mockImplementation(() => {
    const { client, server } = createPortPair(ACCOUNT_INSERTION_PORT);
    registerAccountInsertion(server);
    return client;
  });
  const insert = vi.fn(() => true);
  await expect(withContentAccountInsertion("a", insert)).rejects.toThrow("unavailable");
  expect(insert).not.toHaveBeenCalled();
});

it("releases publication when a waiting content document disconnects", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocked = withPortalAccountLock(async () => {
    entered();
    await gate;
  });
  await started;
  const { client, server } = createPortPair(ACCOUNT_INSERTION_PORT);
  vi.mocked(browser.runtime.connect).mockReturnValue(client);
  registerAccountInsertion(server);
  const insert = vi.fn(() => true);
  const outcome = withContentAccountInsertion("a", insert).catch(() => false);
  server.disconnect();
  expect(await outcome).toBe(false);
  release();
  await blocked;
  await withPortalAccountLock(async () => {
    epoch = "b";
  });
  expect(insert).not.toHaveBeenCalled();
});
