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
  let delivered: unknown;
  server.onMessage.addListener((message: unknown) => {
    delivered = message;
  });
  registerAccountInsertion(server);
  const insert = vi.fn(() => true);
  const outcome = withContentAccountInsertion("a", insert).catch(() => false);
  try {
    await vi.waitFor(() =>
      expect(delivered).toMatchObject({ type: "request", account_epoch: "a" }),
    );
    // The request is queued behind the still-held account lock, not dropped by transport.
    expect(server.postMessage).not.toHaveBeenCalled();
    server.disconnect();
    expect(await outcome).toBe(false);
  } finally {
    server.disconnect();
    release();
    await blocked;
  }
  await withPortalAccountLock(async () => {
    epoch = "b";
  });
  expect(insert).not.toHaveBeenCalled();
});

it("revokes a stalled still-connected renderer and releases account publication", async () => {
  vi.useFakeTimers();
  const { client, server } = createPortPair(ACCOUNT_INSERTION_PORT);
  registerAccountInsertion(server);
  const disconnected = vi.fn();
  client.onDisconnect.addListener(disconnected);
  client.postMessage({
    type: "request",
    id: "stalled",
    account_epoch: "a",
    expires_at: Date.now() + 2000,
  });
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  let published = false;
  const publication = withPortalAccountLock(async () => {
    epoch = "b";
    published = true;
  });
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(published).toBe(true);
    expect(disconnected).toHaveBeenCalledOnce();
  } finally {
    client.disconnect();
    await publication;
    vi.useRealTimers();
  }
});

it.each(["offer", "commit", "cancel"])(
  "never inserts after an expired or revoked %s",
  async (stage) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    const { client } = createPortPair(ACCOUNT_INSERTION_PORT);
    vi.mocked(browser.runtime.connect).mockReturnValue(client);
    const insert = vi.fn(() => true);
    const outcome = withContentAccountInsertion("a", insert).catch(() => false);
    const request = vi.mocked(client.postMessage).mock.calls[0]![0] as {
      id: string;
      expires_at: number;
    };
    const deliver = vi.mocked(client.onMessage.addListener).mock.calls[0]![0];
    const offer = {
      type: "offer",
      id: request.id,
      account_epoch: "a",
      expires_at: request.expires_at,
    };
    try {
      if (stage === "commit") deliver(offer, client);
      if (stage === "cancel") deliver({ type: "cancel", id: request.id }, client);
      clock.mockReturnValue(request.expires_at + 1);
      deliver({ ...offer, type: stage === "commit" ? "commit" : "offer" }, client);
      expect(await outcome).toBe(false);
      expect(insert).not.toHaveBeenCalled();
    } finally {
      client.disconnect();
      clock.mockRestore();
    }
  },
);

it("rechecks grant validity after synchronous field preflight before writing", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
  const { client } = createPortPair(ACCOUNT_INSERTION_PORT);
  vi.mocked(browser.runtime.connect).mockReturnValue(client);
  let wrote = false;
  const outcome = withContentAccountInsertion("a", (assertLive) => {
    clock.mockReturnValue(4000); // A synchronous composer/layout read used the remaining lease.
    assertLive();
    wrote = true;
    return true;
  }).catch(() => false);
  const request = vi.mocked(client.postMessage).mock.calls[0]![0] as {
    id: string;
    expires_at: number;
  };
  const deliver = vi.mocked(client.onMessage.addListener).mock.calls[0]![0];
  const grant = { id: request.id, account_epoch: "a", expires_at: request.expires_at };
  try {
    deliver({ ...grant, type: "offer" }, client);
    deliver({ ...grant, type: "commit" }, client);
    expect(await outcome).toBe(false);
    expect(wrote).toBe(false);
  } finally {
    client.disconnect();
    clock.mockRestore();
  }
});
