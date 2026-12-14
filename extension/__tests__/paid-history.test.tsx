import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import { PaidHistory } from "../entrypoints/popup/components/PaidHistory";

it("reopens a historical result through owner-checked background messages", async () => {
  const saved = {
    operation_id: "old-op",
    idempotency_key: "old-key",
    allowance_id: "old-package",
    status: "succeeded",
    original_text: "old prompt",
    audience_mode: "ai",
    goal: "general",
    created_at: "2026-12-01T10:00:00Z",
    expires_at: "2026-12-01T10:15:00Z",
    result: { request_id: "old-op", improved_text: "paid answer" },
  };
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    const msg = message as { type: string; account_epoch: string; operation_id?: string };
    expect(msg.account_epoch).toBe("owner-epoch");
    if (msg.type === "PAID_HISTORY") return { operations: [saved], account_epoch: "owner-epoch" };
    expect(msg.operation_id).toBe("old-op");
    return { operation: saved, account_epoch: "owner-epoch" };
  });
  const onOpen = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={onOpen} />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("old prompt");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent?.includes("old prompt"))!
        .click(),
    );
    expect(onOpen).toHaveBeenCalledWith(saved);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("discards a history response that belongs to a different account epoch", async () => {
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({
    operations: [
      {
        operation_id: "foreign-op",
        idempotency_key: "foreign-key",
        allowance_id: "foreign-package",
        status: "succeeded",
        original_text: "foreign private prompt",
        audience_mode: "ai",
        goal: "general",
        created_at: "2026-12-01T10:00:00Z",
        expires_at: "2026-12-01T10:15:00Z",
        result: { request_id: "foreign-op", improved_text: "foreign result" },
      },
    ],
    account_epoch: "foreign",
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={vi.fn()} />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).not.toContain("foreign private prompt");
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not claim history is empty while an older successful page may exist", async () => {
  const recent = Array.from({ length: 50 }, (_, index) => ({
    operation_id: `cancel-${String(99 - index).padStart(3, "0")}`,
    idempotency_key: `key-${index}`,
    allowance_id: null,
    status: "cancelled",
    original_text: "cancelled",
    audience_mode: "ai",
    goal: "general",
    created_at: "2026-12-01T10:00:00Z",
    expires_at: "2026-12-01T10:15:00Z",
    result: null,
  }));
  const older = {
    ...recent[0],
    operation_id: "cancel-049",
    status: "succeeded",
    original_text: "older paid prompt",
    result: { request_id: "old-success", improved_text: "older paid answer" },
  };
  let page = 0;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    const request = message as {
      type: string;
      before?: { created_at: string; operation_id: string };
    };
    expect(request.type).toBe("PAID_HISTORY");
    if (++page === 1) {
      expect(request.before).toBeUndefined();
      return { operations: recent, account_epoch: "owner-epoch" };
    }
    expect(request.before).toEqual({
      created_at: recent.at(-1)!.created_at,
      operation_id: recent.at(-1)!.operation_id,
    });
    return { operations: [older], account_epoch: "owner-epoch" };
  });
  const host = document.createElement("div"),
    root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={vi.fn()} />));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).not.toContain("No completed paid improvements yet.");
    await act(async () =>
      [...host.querySelectorAll("button")]
        .find((button) => button.textContent === "Older results")!
        .click(),
    );
    expect(page).toBe(2);
    expect(host.textContent).toContain("older paid prompt");
  } finally {
    await act(async () => root.unmount());
  }
});

it("collapses loaded history and refreshes it when expanded again", async () => {
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({
    account_epoch: "owner-epoch",
    operations: [{ operation_id: "old-op", original_text: "saved prompt", status: "succeeded" }],
  });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={vi.fn()} />));
    const toggle = host.querySelector("button")!;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("ul")?.textContent).toContain("saved prompt");
    const requests = vi.mocked(browser.runtime.sendMessage).mock.calls.length;
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector("ul")?.closest("[hidden]")).not.toBeNull();
    vi.mocked(browser.runtime.sendMessage).mockResolvedValue({
      account_epoch: "owner-epoch",
      operations: [
        { operation_id: "new-op", original_text: "new saved prompt", status: "succeeded" },
      ],
    });
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelector("ul")?.textContent).toContain("new saved prompt");
    expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(requests + 1);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps history collapsed when a pending page completes", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<PaidHistory epoch="owner-epoch" onOpen={vi.fn()} />));
    const toggle = host.querySelector("button")!;
    await act(async () => toggle.click());
    await act(async () => toggle.click());
    await act(async () =>
      finish({
        account_epoch: "owner-epoch",
        operations: [
          { operation_id: "old-op", original_text: "late saved prompt", status: "succeeded" },
        ],
      }),
    );
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("late saved prompt");
    expect(toggle.disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it.each(["initial page", "older page"])(
  "keeps history usable when Improve interrupts the %s",
  async (page) => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onOpen = vi.fn();
    const render = (disabled = false) =>
      root.render(<PaidHistory epoch="owner-epoch" disabled={disabled} onOpen={onOpen} />);
    const saved = {
      operation_id: "saved",
      original_text: "Saved result",
      status: "succeeded",
      created_at: "2026-12-01T10:00:00Z",
    };
    const firstPage = {
      account_epoch: "owner-epoch",
      operations: Array.from({ length: 50 }, (_, index) => ({
        ...saved,
        operation_id: `saved-${index}`,
        original_text: `Saved result ${index}`,
      })),
    };
    let finish!: (value: unknown) => void;
    const interrupted = new Promise((resolve) => {
      finish = resolve;
    });
    const send = vi.mocked(browser.runtime.sendMessage);
    if (page === "older page") send.mockResolvedValueOnce(firstPage);
    send
      .mockReturnValueOnce(interrupted)
      .mockResolvedValue({ account_epoch: "owner-epoch", operations: [saved] });
    try {
      await act(async () => render());
      const toggle = host.querySelector("button")!;
      await act(async () => toggle.click());
      const next = () =>
        [...host.querySelectorAll("button")].find((item) => item.textContent === "Older results");
      if (page === "older page") await act(async () => next()!.click());
      await act(async () => render(true));
      expect(toggle.disabled).toBe(true);
      await act(async () => render());
      expect(toggle.disabled).toBe(false);
      expect(toggle.getAttribute("aria-expanded")).toBe(page === "older page" ? "true" : "false");
      await act(async () =>
        finish({
          account_epoch: "owner-epoch",
          operations: [{ ...saved, original_text: "Stale result" }],
        }),
      );
      expect(host.textContent).not.toContain("Stale result");
      if (page === "older page") expect(host.textContent).toContain("Saved result 0");
      await act(async () => (page === "older page" ? next()! : toggle).click());
      expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ type: "PAID_HISTORY" });
      expect(host.querySelector("li:last-child")?.textContent).toBe("Saved result");
      expect(onOpen).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);
