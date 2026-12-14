// @vitest-environment-options {"url":"https://chatgpt.com/settings"}
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import browser from "webextension-polyfill";
import type { Message } from "@shared/messages";
import * as analytics from "@shared/analytics";
import { paidHotkeyMessages } from "@shared/paid-access-message";
import { AUTH_EPOCH_KEY, AUTH_TRANSITION_KEY } from "@shared/portal-session";
import { en } from "@shared/i18n/en";
import { ru } from "@shared/i18n/ru";

let handle: (message: Message) => Promise<unknown>;
let focusListener: EventListener;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(browser.storage.local.get).mockResolvedValue({});
  vi.mocked(browser.storage.session.get).mockResolvedValue({});
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ ok: true });
  vi.stubGlobal("defineContentScript", (script: unknown) => script);
  const listeners = vi.spyOn(document, "addEventListener");
  const { default: script } = await import("../entrypoints/content/index");
  (script as unknown as { main: () => void }).main();
  focusListener = listeners.mock.calls.find(([type]) => type === "focusin")![1] as EventListener;
  handle = vi
    .mocked(browser.runtime.onMessage.addListener)
    .mock.calls.at(-1)![0] as unknown as typeof handle;
});

afterEach(() => {
  document.removeEventListener("focusin", focusListener);
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["password", "email"])(
  "does not send a focused %s field to improvement or quota handoff",
  async (type) => {
    const field = document.createElement("input");
    field.type = type;
    field.value = "fake-sensitive-value@example.com";
    document.body.append(field);
    field.focus();
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      if ((raw as Message).type === "IMPROVE_REQUEST")
        throw new Error("Monthly improvement quota exhausted");
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
    expect(field.value).toBe("fake-sensitive-value@example.com");
  },
);

it.each(["textarea", "div"])("rejects a detached previously focused %s", async (tag) => {
  const field = document.createElement(tag);
  field.setAttribute("contenteditable", "true");
  field.tabIndex = 0;
  document.body.append(field);
  field.focus();
  field.remove();
  expect(
    await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
  ).toEqual({
    success: false,
  });
  expect(field instanceof HTMLTextAreaElement ? field.value : field.innerText).not.toBe(
    "New prompt",
  );
});

it.each(["readOnly", "disabled"] as const)(
  "rejects a composer that became %s",
  async (property) => {
    const field = document.createElement("textarea");
    document.body.append(field);
    field.focus();
    field[property] = true;
    expect(
      await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
    ).toEqual({
      success: false,
    });
    expect(field.value).toBe("");
  },
);

it.each(["checkbox", "radio", "range", "number", "date", "file", "button"])(
  "rejects a focused non-text input of type %s",
  async (type) => {
    const field = document.createElement("input");
    field.type = type;
    document.body.append(field);
    field.focus();
    const original = field.value;
    expect(
      await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
    ).toEqual({
      success: false,
    });
    expect(field.value).toBe(original);
  },
);

it.each(["text", "search"])(
  "acknowledges insertion into a live text input of type %s",
  async (type) => {
    const field = document.createElement("input");
    field.type = type;
    document.body.append(field);
    field.focus();
    expect(
      await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
    ).toEqual({
      success: true,
    });
    expect(field.value).toBe("New prompt");
  },
);

it("acknowledges insertion into a live editable composer", async () => {
  const field = document.createElement("textarea");
  document.body.append(field);
  field.focus();
  expect(
    await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
  ).toEqual({
    success: true,
  });
  expect(field.value).toBe("New prompt");
});

it("shows a quota outcome for paid exhaustion instead of silently abandoning the hotkey", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "original paid input";
  document.body.append(field);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const msg = raw as Message;
    if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if (msg.type === "IMPROVE_REQUEST")
      return {
        type: "IMPROVE_ERROR",
        account_epoch: "",
        error: {
          kind: "api",
          status: 429,
          detail: "Purchased improvement quota exhausted or reserved",
          quota_source: "paid",
        },
      };
    return { ok: true };
  });
  await expect(
    handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" }),
  ).resolves.toBeUndefined();
  expect(field.value).toBe("original paid input");
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
    type: "SHOW_QUOTA",
    payload: {
      original: "original paid input",
      account_epoch: "",
      goal: "chatgpt",
      paid_refusal: true,
    },
  });
});

it.each([false, true])(
  "a refreshed hotkey session keeps the prompt and avoids replay (changed account=%s)",
  async (changed) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "original prompt";
    document.body.append(field);
    const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST")
        return { type: "IMPROVE_ERROR", error: { kind: "session-replaced" } };
      if (msg.type === "ASSERT_ACCOUNT_EPOCH") return { ok: !changed };
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    const messages = vi
      .mocked(browser.runtime.sendMessage)
      .mock.calls.map(([raw]) => (raw as Message).type);
    expect(messages).toEqual(["GET_ACCOUNT_EPOCH", "IMPROVE_REQUEST", "ASSERT_ACCOUNT_EPOCH"]);
    expect(field.value).toBe("original prompt");
    if (changed) expect(alert).not.toHaveBeenCalled();
    else expect(alert).toHaveBeenCalledExactlyOnceWith(en.errorSessionReplaced);
  },
);

it("keeps the original paid key on repeated hotkeys until recovery is unavailable", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "original prompt";
  document.body.append(field);
  const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const keys: (string | undefined)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const msg = raw as Message;
    if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if (msg.type === "IMPROVE_REQUEST") {
      keys.push(msg.payload.paid_recovery_key);
      if (keys.length === 1)
        return {
          type: "IMPROVE_ERROR",
          paid_recovery_key: "original-key",
          error: { kind: "session-replaced" },
        };
      return {
        type: "IMPROVE_ERROR",
        error: {
          kind: "api",
          status: 409,
          code: keys.length === 2 ? "paid_recovery_window_unavailable" : "paid_recovery_missing",
          detail: "Paid recovery unavailable",
        },
      };
    }
    return { ok: true };
  });
  for (let attempt = 0; attempt < 4; attempt++)
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  expect(keys).toEqual([undefined, "original-key", "original-key", "original-key"]);
  expect(field.value).toBe("original prompt");
  expect(alert.mock.calls.flat()).toEqual([
    en.errorSessionReplaced,
    en.errorPaidRecoveryWindow,
    en.errorPaidRecoveryMissing,
    en.errorPaidRecoveryMissing,
  ]);
});

it("keeps independent paid retries when two hotkey failures arrive out of order", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  document.body.append(field);
  vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const pending = new Map<string, () => void>();
  const commands = vi.mocked(browser.runtime.sendMessage);
  commands.mockImplementation(async (raw) => {
    const msg = raw as Message;
    if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if (msg.type !== "IMPROVE_REQUEST") return { ok: true };
    if (!msg.payload.paid_recovery_key)
      await new Promise<void>((resolve) => pending.set(msg.payload.text, resolve));
    return {
      type: "IMPROVE_ERROR",
      paid_recovery_key: `key-${msg.payload.text}`,
      error: { kind: "session-replaced" },
    };
  });
  const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  field.value = "first";
  const first = hotkey();
  await vi.waitFor(() => expect(pending.has("first")).toBe(true));
  await hotkey();
  expect(
    commands.mock.calls.filter(([raw]) => (raw as Message).type === "IMPROVE_REQUEST"),
  ).toHaveLength(1);
  field.value = "second";
  const second = hotkey();
  await vi.waitFor(() => expect(pending.has("second")).toBe(true));
  pending.get("second")!();
  await second;
  pending.get("first")!();
  await first;
  const retry = hotkey();
  await vi.waitFor(() =>
    expect(commands).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "IMPROVE_REQUEST",
        payload: expect.objectContaining({ text: "second", paid_recovery_key: "key-second" }),
      }),
    ),
  );
  await retry;
  field.value = "first";
  await hotkey();
  expect(commands).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "IMPROVE_REQUEST",
      payload: expect.objectContaining({ text: "first", paid_recovery_key: "key-first" }),
    }),
  );
});

it("keeps a digest for exact hotkey recovery and retires it only after an account switch commits", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "private composer prompt";
  document.body.append(field);
  const set = vi.spyOn(Map.prototype, "set");
  vi.stubGlobal("alert", vi.fn());
  vi.mocked(browser.storage.local.get).mockResolvedValue({ [AUTH_EPOCH_KEY]: "account-a" });
  let finishLateReply!: (value: unknown) => void;
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const message = raw as Message;
    if (message.type === "GET_ACCOUNT_EPOCH") return { account_epoch: message.account_epoch };
    if (message.type === "IMPROVE_REQUEST") {
      if (message.payload.text === "another pending prompt")
        return new Promise((resolve) => {
          finishLateReply = resolve;
        });
      return {
        type: "IMPROVE_ERROR",
        paid_recovery_key: "retained-key",
        error: {
          kind: "api",
          status: 503,
          detail: "Paid attempt interrupted",
          package_recheck_required: true,
        },
      };
    }
    return { ok: true };
  });
  const command = { type: "IMPROVE_ACTIVE_FIELD", account_epoch: "account-a" } as const;
  await handle(command);
  const index = set.mock.calls.findIndex(([, value]) => value?.key === "retained-key");
  const retained = set.mock.results[index]?.value as Map<string, { key?: string }>;
  set.mockRestore();
  expect([...retained.keys()]).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)]);
  field.value = "  private composer prompt  ";
  await handle(command);
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "IMPROVE_REQUEST",
      payload: expect.objectContaining({ paid_recovery_key: "retained-key" }),
    }),
  );
  field.value = "another pending prompt";
  const pending = handle(command);
  await vi.waitFor(() => expect(finishLateReply).toBeTypeOf("function"));
  const onStorageChanged = vi.mocked(browser.storage.onChanged.addListener).mock.calls.at(-1)![0];
  vi.mocked(browser.storage.local.get).mockResolvedValue({
    [AUTH_EPOCH_KEY]: "account-b",
    [AUTH_TRANSITION_KEY]: { pending: true },
  });
  await onStorageChanged({ [AUTH_EPOCH_KEY]: { newValue: "account-b" } }, "local");
  expect(retained.size).toBe(1);
  vi.mocked(browser.storage.local.get).mockResolvedValue({ [AUTH_EPOCH_KEY]: "account-b" });
  await onStorageChanged({ [AUTH_TRANSITION_KEY]: { oldValue: { pending: true } } }, "local");
  await vi.waitFor(() => expect(retained.size).toBe(0));
  finishLateReply({
    type: "IMPROVE_ERROR",
    paid_recovery_key: "late-key",
    error: {
      kind: "api",
      status: 503,
      detail: "Paid attempt interrupted",
      package_recheck_required: true,
    },
  });
  await pending;
  expect(retained.size).toBe(0);
});

it.each([
  {
    kind: "provider",
    error: { kind: "api", status: 503, detail: "Provider unavailable" },
    message: en.errorServiceUnavailable,
  },
  {
    kind: "network",
    error: { kind: "error", name: "TypeError", message: "Failed to fetch" },
    message: en.errorNetworkMessage,
  },
  {
    kind: "response",
    error: { kind: "error", name: "SyntaxError", message: "Invalid JSON" },
    message: en.errorServiceUnavailable,
  },
])("explains an installation $kind failure after the paid fallback", async ({ error, message }) => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "keep my input";
  document.body.append(field);
  const show = vi.fn();
  vi.stubGlobal("alert", show);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const { type } = raw as Message;
    if (type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if (type === "IMPROVE_REQUEST")
      return {
        type: "IMPROVE_ERROR",
        error: {
          ...error,
          package_recheck_required: true,
          request_quota_source: "installation",
        },
      };
    return { ok: true };
  });
  await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  expect(show).toHaveBeenCalledExactlyOnceWith(message);
  expect(field.value).toBe("keep my input");
});

it("starts new work on the next hotkey after the original key is confirmed terminal", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "original prompt";
  document.body.append(field);
  const alert = vi.spyOn(window, "alert").mockImplementation(() => undefined);
  const keys: (string | undefined)[] = [];
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const msg = raw as Message;
    if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if (msg.type !== "IMPROVE_REQUEST") return { ok: true };
    keys.push(msg.payload.paid_recovery_key);
    if (keys.length === 1)
      return {
        type: "IMPROVE_ERROR",
        paid_recovery_key: "original-key",
        error: { kind: "session-replaced" },
      };
    if (keys.length === 2)
      return {
        type: "IMPROVE_ERROR",
        error: { kind: "api", status: 409, code: "paid_operation_terminal", detail: "Failed" },
      };
    return { type: "IMPROVE_RESULT", payload: { request_id: "new", improved_text: "new result" } };
  });
  const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  await hotkey();
  await hotkey();
  expect(alert).toHaveBeenLastCalledWith(en.errorPaidRecoveryTerminal);
  expect(field.value).toBe("original prompt");
  await hotkey();
  expect(keys).toEqual([undefined, "original-key", undefined]);
  expect(field.value).toBe("new result");
});

it.each(["textarea", "input"])(
  "updates a React-controlled %s and survives re-render",
  async (tag) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const changed = vi.fn();
    function Composer({ revision }: { revision: number }) {
      const [value, setValue] = useState("Before insertion");
      return createElement(tag, {
        value,
        "data-revision": revision,
        onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
          changed(event.target.value);
          setValue(event.target.value);
        },
      });
    }
    try {
      await act(async () => {
        root.render(createElement(Composer, { revision: 0 }));
      });
      const field = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(tag)!;
      field.focus();
      let response;
      await act(async () => {
        response = await handle({
          type: "PASTE_TEXT",
          payload: { text: "New prompt", account_epoch: "" },
        });
      });
      expect(response).toEqual({ success: true });
      expect(changed).toHaveBeenCalledWith("New prompt");
      await act(async () => {
        root.render(createElement(Composer, { revision: 1 }));
      });
      expect(field.value).toBe("New prompt");
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  },
);

it("rejects insertion when the editor restores its previous text", async () => {
  const field = document.createElement("textarea");
  field.value = "Previous";
  field.addEventListener("input", () => {
    field.value = "Previous";
  });
  document.body.append(field);
  field.focus();
  expect(
    await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
  ).toEqual({
    success: false,
  });
});

it("does not acknowledge a React-controlled composer that rejects the change", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  function Composer() {
    return createElement("textarea", { value: "Previous", onChange: () => {} });
  }
  try {
    await act(async () => {
      root.render(createElement(Composer));
    });
    const field = host.querySelector("textarea")!;
    field.focus();
    let response;
    await act(async () => {
      response = await handle({
        type: "PASTE_TEXT",
        payload: { text: "New prompt", account_epoch: "" },
      });
    });
    expect(response).toEqual({ success: false });
    expect(field.value).toBe("Previous");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

it.each([true, false])(
  "acknowledges a paid hotkey only when the controlled composer accepts it (%s)",
  async (accepted) => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const receipt = {
      journal_key: "paid_operation_owner_input",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    function Composer() {
      const [value, setValue] = useState("Original");
      return createElement("textarea", {
        id: "prompt-textarea",
        value,
        onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => {
          if (accepted) setValue(event.target.value);
        },
      });
    }
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST")
        return { request_id: "paid-op", improved_text: "Improved", paid_receipt: receipt };
      return { ok: true };
    });
    try {
      await act(async () => root.render(createElement(Composer)));
      const field = host.querySelector("textarea")!;
      field.focus();
      await act(async () => {
        await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
      });
      expect(field.value).toBe(accepted ? "Improved" : "Original");
      const ack = expect.objectContaining({ type: "ACK_PAID_RESULT" });
      if (accepted) expect(browser.runtime.sendMessage).toHaveBeenCalledWith(ack);
      else expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(ack);
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it.each(["validation", "acknowledgment", "account lookup started during acknowledgment"] as const)(
  "keeps the paid hotkey locked through result %s",
  async (phase) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const receipt = {
      journal_key: "journal",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    const keys: (string | undefined)[] = [];
    let finish!: (value: unknown) => void;
    const gate = new Promise((resolve) => {
      finish = resolve;
    });
    const heldMessage = phase === "validation" ? "ASSERT_ACCOUNT_EPOCH" : "ACK_PAID_RESULT";
    let held = false;
    let ackReleased = false;
    let accountChecks = 0;
    let finishSecondLookup: ((value: unknown) => void) | undefined;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === heldMessage && !held) {
        held = true;
        return gate;
      }
      if (msg.type === "GET_ACCOUNT_EPOCH") {
        accountChecks++;
        if (
          phase === "account lookup started during acknowledgment" &&
          accountChecks === 2 &&
          !ackReleased
        )
          return new Promise((resolve) => {
            finishSecondLookup = resolve;
          });
        return { account_epoch: "" };
      }
      if (msg.type === "IMPROVE_REQUEST") {
        keys.push(msg.payload.paid_recovery_key);
        return { request_id: "paid-op", improved_text: "Improved", paid_receipt: receipt };
      }
      return { ok: true };
    });
    const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    const first = hotkey();
    try {
      await vi.waitFor(() => expect(held).toBe(true));
      if (phase !== "validation") field.value = "Original";
      const duplicate = hotkey();
      if (phase === "account lookup started during acknowledgment") {
        ackReleased = true;
        finish({ ok: true });
        await first;
        finishSecondLookup?.({ account_epoch: "" });
      }
      await duplicate;
      expect(keys).toEqual([undefined]);
    } finally {
      finish({ ok: true });
      await first;
    }
    expect(accountChecks).toBe(1);
    field.value = "Original";
    await hotkey();
    expect(keys).toEqual([undefined, undefined]);
  },
);

it.each(["rejected", "missing response", "disconnected"] as const)(
  "keeps the paid hotkey key after an acknowledgment with %s",
  async (failure) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const receipt = {
      journal_key: "journal",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    const keys: (string | undefined)[] = [];
    let acknowledgments = 0;
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const message = raw as Message;
      if (message.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (message.type === "IMPROVE_REQUEST") {
        keys.push(message.payload.paid_recovery_key);
        return { request_id: "paid-op", improved_text: "Improved", paid_receipt: receipt };
      }
      if (message.type === "ACK_PAID_RESULT" && ++acknowledgments === 1) {
        if (failure === "rejected") return { ok: false };
        if (failure === "missing response") return undefined;
        throw new Error("Background disconnected");
      }
      return { ok: true };
    });
    const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    await hotkey();
    expect(field.value).toBe("Improved");
    expect(acknowledgments).toBe(1);
    field.value = "Original";
    await hotkey();
    expect(keys).toEqual([undefined, "paid-key"]);
    expect(acknowledgments).toBe(2);
    field.value = "Original";
    await hotkey();
    expect(keys).toEqual([undefined, "paid-key", undefined]);
  },
);

it.each([false, true])(
  "uses exact recovery until the history delivery is confirmed (confirmed=%s)",
  async (confirmed) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const receipt = {
      journal_key: "journal",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    const requests: (string | undefined)[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const message = raw as Message;
      if (message.type === "GET_ACCOUNT_EPOCH")
        return {
          account_epoch: "",
          paid_recovery_delivered:
            confirmed && message.paid_recovery_key === receipt.idempotency_key,
        };
      if (message.type === "IMPROVE_REQUEST") {
        requests.push(message.payload.paid_recovery_key);
        return { request_id: "paid-op", improved_text: "Improved", paid_receipt: receipt };
      }
      if (message.type === "ACK_PAID_RESULT") return { ok: false };
      return { ok: true };
    });
    const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    await hotkey();
    expect(field.value).toBe("Improved");
    field.value = "Original";
    await hotkey();
    expect(requests).toEqual([undefined, confirmed ? undefined : "paid-key"]);
  },
);

it.each(["installation", "paid access", "paid operation"] as const)(
  "keeps session guidance separate from the $source hotkey retry scope",
  async (source) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const show = vi.fn();
    vi.stubGlobal("alert", show);
    const attempts: Extract<Message, { type: "IMPROVE_REQUEST" }>["payload"][] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type !== "IMPROVE_REQUEST") return { ok: true };
      attempts.push(msg.payload);
      if (attempts.length === 1)
        return {
          type: "IMPROVE_ERROR",
          paid_context_ineligible: source === "installation",
          ...(source === "paid access" ? { paid_context_required: true } : {}),
          ...(source === "paid operation" ? { paid_recovery_key: "saved-key" } : {}),
          error: {
            kind: "api",
            status: 401,
            detail: "Session rejected",
            package_recheck_required: true,
          },
        };
      if (source === "installation" && msg.payload.paid_context_required)
        return {
          type: "IMPROVE_ERROR",
          error: {
            kind: "api",
            status: 409,
            code: "paid_recovery_window_unavailable",
            detail: "Private window",
          },
        };
      return { request_id: "improved", improved_text: "Recovered result" };
    });
    const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    await hotkey();
    expect(show).toHaveBeenCalledExactlyOnceWith(paidHotkeyMessages.en.sessionRejected);
    expect(field.value).toBe("Original");
    await hotkey();
    expect(attempts.at(-1)?.paid_context_required).toBe(
      source === "paid access" ? true : undefined,
    );
    expect(attempts.at(-1)?.paid_recovery_key).toBe(
      source === "paid operation" ? "saved-key" : undefined,
    );
    expect(field.value).toBe("Recovered result");
  },
);

it("releases a hotkey after its account check rejects", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "Original";
  document.body.append(field);
  const send = vi.mocked(browser.runtime.sendMessage);
  send
    .mockRejectedValueOnce(new Error("Account check unavailable"))
    .mockImplementation(async (raw) => {
      const { type } = raw as Message;
      if (type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (type === "IMPROVE_REQUEST")
        return { request_id: "improved", improved_text: "Recovered result" };
      return { ok: true };
    });
  const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  await expect(hotkey()).rejects.toThrow("Account check unavailable");
  await hotkey();
  expect(field.value).toBe("Recovered result");
});

it.each([401, 503])(
  "explains marked paid hotkey HTTP %s and scopes it to the original input",
  async (status) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const show = vi.fn();
    vi.stubGlobal("alert", show);
    let validation: "current" | "edited" | "changed account" = "current";
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST")
        return {
          type: "IMPROVE_ERROR",
          account_epoch: "",
          error: { kind: "api", status, detail: "Unavailable", package_recheck_required: true },
        };
      if (msg.type === "ASSERT_ACCOUNT_EPOCH" && validation === "edited")
        field.value = "Changed input";
      return { ok: validation !== "changed account" };
    });
    const hotkey = () => handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    await hotkey();
    expect(show).toHaveBeenCalledExactlyOnceWith(
      status === 401
        ? paidHotkeyMessages.en.sessionRejected
        : paidHotkeyMessages.en.packageUnavailable,
    );
    expect(field.value).toBe("Original");
    validation = "edited";
    await hotkey();
    expect(field.value).toBe("Changed input");
    validation = "changed account";
    await hotkey();
    expect(show).toHaveBeenCalledTimes(1);
  },
);

it.each(["password", "email", "tel", "url"])(
  "preserves a focused %s field when the supported site has no composer",
  async (type) => {
    expect(location.hostname).toBe("chatgpt.com");
    expect(document.querySelector("#prompt-textarea")).toBeNull();
    const field = document.createElement("input");
    field.type = type;
    field.value = "existing-value";
    document.body.append(field);
    field.focus();
    expect(
      await handle({ type: "PASTE_TEXT", payload: { text: "New prompt", account_epoch: "" } }),
    ).toEqual({
      success: false,
    });
    expect(field.value).toBe("existing-value");
  },
);

it.each([0, 1])(
  "opens quota UI for a final hotkey result only without pending work (%i pending)",
  async (pending) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as Message).type === "ASSERT_ACCOUNT_EPOCH") return { ok: true };
      if ((message as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if ((message as { type?: string }).type === "IMPROVE_REQUEST")
        return {
          request_id: "last",
          improved_text: "Inserted last result",
          rate_limit: {
            remaining: 0,
            total: 50,
            pending_improvements: pending,
            exhausted: pending === 0,
            bonus_claimed: false,
            per_day_remaining: 0,
            per_day_total: 50,
            per_minute_remaining: 9,
            per_minute_total: 10,
          },
        };
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    expect(field.value).toBe("Inserted last result");
    const call = expect.objectContaining({ type: "SHOW_QUOTA" });
    if (pending === 0) expect(browser.runtime.sendMessage).toHaveBeenCalledWith(call);
    else expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(call);
  },
);

it("routes an exhausted hotkey attempt to quota UI without changing the field", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "Existing result";
  document.body.append(field);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    if ((message as Message).type === "ASSERT_ACCOUNT_EPOCH") return { ok: true };
    if ((message as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if ((message as { type?: string }).type === "IMPROVE_REQUEST")
      throw new Error("API 429: Monthly improvement quota exhausted");
    return { ok: true };
  });
  await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  expect(field.value).toBe("Existing result");
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({ type: "SHOW_QUOTA" }),
  );
});

it.each([
  [502, "temporarily reserved by pending requests"],
  [502, "monthly improvement quota exhausted"],
  [429, "temporarily reserved by pending requests"],
  [429, "monthly improvement quota exhausted"],
] as const)("uses restored HTTP %s before hotkey quota detail (%s)", async (status, detail) => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "Existing prompt";
  document.body.append(field);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
    if ((message as Message).type === "ASSERT_ACCOUNT_EPOCH") return { ok: true };
    if ((message as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if ((message as Message).type === "IMPROVE_REQUEST")
      return {
        type: "IMPROVE_ERROR",
        account_epoch: "submitted-account",
        error: { kind: "api", status, detail },
      };
    return { ok: true };
  });
  const work = handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  if (status === 502) await expect(work).rejects.toMatchObject({ status: 502 });
  else await work;
  expect(field.value).toBe("Existing prompt");
  const showQuota = expect.objectContaining({ type: "SHOW_QUOTA" });
  if (status === 429)
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "SHOW_QUOTA",
        payload: expect.objectContaining({ account_epoch: "submitted-account" }),
      }),
    );
  else expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(showQuota);
});

it.each(["changed", "transitioning"])(
  "does not insert a result delivered while the account is %s",
  async (state) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "original";
    document.body.append(field);
    let epoch = "account-a";
    let transitioning = false;
    vi.mocked(browser.storage.local.get).mockImplementation(async () => ({
      portal_auth_epoch: epoch,
      portal_auth_transition: transitioning ? { pending: true } : undefined,
    }));
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (message) => {
      if ((message as Message).type === "ASSERT_ACCOUNT_EPOCH") return { ok: true };
      if ((message as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: epoch };
      if ((message as Message).type === "IMPROVE_REQUEST") {
        if (state === "changed") epoch = "account-b";
        else transitioning = true;
        return {
          type: "IMPROVE_RESULT",
          payload: {
            request_id: "result",
            improved_text: "account-a private result",
            account_epoch: "account-a",
          },
        };
      }
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "account-a" });
    expect(field.value).toBe("original");
  },
);

it.each(["changed", "transitioning"])(
  "rejects manual paste delivered while account is %s",
  async (state) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "next user's composer";
    document.body.append(field);
    vi.mocked(browser.storage.local.get).mockResolvedValue({
      portal_auth_epoch: state === "changed" ? "account-b" : "account-a",
      portal_auth_transition: state === "transitioning" ? { pending: true } : undefined,
    });
    const response = await handle({
      type: "PASTE_TEXT",
      payload: { text: "account-a private result", account_epoch: "account-a" },
    } as Message);
    expect(response).toEqual({ success: false });
    expect(field.value).toBe("next user's composer");
  },
);

it("accepts manual paste belonging to the current account", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  document.body.append(field);
  vi.mocked(browser.storage.local.get).mockResolvedValue({ portal_auth_epoch: "account-a" });
  expect(
    await handle({
      type: "PASTE_TEXT",
      payload: { text: "current result", account_epoch: "account-a" },
    }),
  ).toEqual({ success: true });
  expect(field.value).toBe("current result");
});

it("validates paste in background without reading private session storage in content", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  document.body.append(field);
  vi.mocked(browser.storage.session.get).mockRejectedValue(
    new Error("Access denied for this context"),
  );
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ ok: true });
  expect(
    await handle({ type: "PASTE_TEXT", payload: { text: "guest result", account_epoch: "" } }),
  ).toEqual({ success: true });
  expect(browser.storage.session.get).not.toHaveBeenCalled();
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
    type: "ASSERT_ACCOUNT_EPOCH",
    account_epoch: "",
  });
});

it("rejects paste when background blocks recovery despite a matching local epoch", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "keep composer";
  document.body.append(field);
  vi.mocked(browser.runtime.sendMessage).mockResolvedValue({ ok: false });
  expect(
    await handle({ type: "PASTE_TEXT", payload: { text: "unresolved result", account_epoch: "" } }),
  ).toEqual({ success: false });
  expect(field.value).toBe("keep composer");
});

it("submits the hotkey-time prompt and preserves later edits during account lookup", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "Draft A at command";
  document.body.append(field);
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    const message = raw as Message;
    if (message.type === "GET_ACCOUNT_EPOCH") {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { account_epoch: "" };
    }
    if (message.type === "IMPROVE_REQUEST")
      return { request_id: "command-a", improved_text: "Improved A", account_epoch: "" };
    return { ok: true };
  });
  const improve = handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  await waiting;
  field.value = "Draft B edited while waiting";
  release();
  await improve;
  expect(browser.runtime.sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "IMPROVE_REQUEST",
      payload: expect.objectContaining({ text: "Draft A at command", account_epoch: "" }),
    }),
  );
  expect(field.value).toBe("Draft B edited while waiting");
});

it("preserves text edited while a manual paste waits for its grant", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "original composer";
  document.body.append(field);
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as Message).type === "ASSERT_ACCOUNT_EPOCH") {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return { ok: true };
  });
  const paste = handle({ type: "PASTE_TEXT", payload: { text: "late paste", account_epoch: "" } });
  await waiting;
  field.value = "new user edit";
  release();
  expect(await paste).toEqual({ success: false });
  expect(field.value).toBe("new user edit");
});

it.each(["current", "changed"])(
  "handles exhausted quota for an edited composer with %s account",
  async (account) => {
    const track = vi.spyOn(analytics, "trackEvent").mockResolvedValue(undefined);
    let assertions = 0;
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "command original";
    document.body.append(field);
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const message = raw as Message;
      if (message.type === "ASSERT_ACCOUNT_EPOCH") {
        assertions++;
        return { ok: account !== "changed" || assertions < 2 };
      }
      if (message.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (message.type === "IMPROVE_REQUEST") {
        field.value = "new user edit";
        return {
          request_id: "last",
          improved_text: "uninserted result",
          account_epoch: "",
          rate_limit: {
            remaining: 0,
            total: 50,
            exhausted: true,
            pending_improvements: 0,
            per_day_remaining: 0,
            per_day_total: 50,
            per_minute_remaining: 9,
            per_minute_total: 10,
          },
        };
      }
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    expect(field.value).toBe("new user edit");
    const showQuota = expect.objectContaining({ type: "SHOW_QUOTA" });
    if (account === "current") expect(browser.runtime.sendMessage).toHaveBeenCalledWith(showQuota);
    else expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(showQuota);
    expect(track).not.toHaveBeenCalled();
  },
);

it.each(["restored", "readonly", "detached"])(
  "keeps paid recovery when the editor becomes %s during the final account check",
  async (mode) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    field.focus();
    let entered!: () => void;
    const checking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let checks = 0;
    const receipt = {
      journal_key: "paid_operation_owner_input",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST")
        return { request_id: "paid-op", improved_text: "Improved", paid_receipt: receipt };
      if (msg.type === "ASSERT_ACCOUNT_EPOCH" && ++checks === 2) {
        entered();
        await gate;
      }
      return { ok: true };
    });
    const work = handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    try {
      await checking;
      expect(field.value).toBe("Improved");
      if (mode === "restored") field.value = "Original";
      else if (mode === "readonly") field.readOnly = true;
      else field.remove();
    } finally {
      release();
    }
    await work;
    expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ACK_PAID_RESULT" }),
    );
  },
);

it.each(["en", "ru"])(
  "explains a typed package refusal from the hotkey in %s and permits retry",
  async (language) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "original paid input";
    document.body.append(field);
    const previousI18n = browser.i18n;
    Object.assign(browser, { i18n: { getUILanguage: () => language } });
    const show = vi.fn();
    vi.stubGlobal("alert", show);
    const texts: string[] = [];
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST") {
        texts.push(msg.payload.text);
        if (texts.length === 1)
          return {
            type: "IMPROVE_ERROR",
            error: {
              kind: "api",
              status: 403,
              detail: "Package expired",
              code: "paid_admission_refused",
            },
          };
        return { request_id: "retried", improved_text: "Recovered result" };
      }
      return { ok: true };
    });
    try {
      await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
      expect(show).toHaveBeenCalledWith((language === "ru" ? ru : en).errorPaidAccessMessage);
      expect(field.value).toBe("original paid input");
      expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "SHOW_QUOTA" }),
      );
      await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
      expect(texts).toEqual(["original paid input", "original paid input"]);
      expect(field.value).toBe("Recovered result");
    } finally {
      Object.assign(browser, { i18n: previousI18n });
    }
  },
);

it("does not describe an untyped 403 as an expired paid package", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "retained input";
  document.body.append(field);
  const show = vi.fn();
  vi.stubGlobal("alert", show);
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if ((raw as Message).type === "IMPROVE_REQUEST")
      return {
        type: "IMPROVE_ERROR",
        error: { kind: "api", status: 403, detail: "Invalid login" },
      };
    return { ok: true };
  });
  await expect(handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" })).rejects.toThrow("403");
  expect(show).not.toHaveBeenCalled();
  expect(field.value).toBe("retained input");
});

it("does not show a stale package refusal after account custody changes", async () => {
  const field = document.createElement("textarea");
  field.id = "prompt-textarea";
  field.value = "retained input";
  document.body.append(field);
  const show = vi.fn();
  vi.stubGlobal("alert", show);
  vi.mocked(browser.storage.local.get).mockResolvedValue({ portal_auth_epoch: "other-owner" });
  vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
    if ((raw as Message).type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
    if ((raw as Message).type === "IMPROVE_REQUEST")
      return {
        type: "IMPROVE_ERROR",
        error: {
          kind: "api",
          status: 403,
          detail: "Package expired",
          code: "paid_admission_refused",
        },
      };
    return { ok: true };
  });
  await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
  expect(show).not.toHaveBeenCalled();
  expect(field.value).toBe("retained input");
});

it.each(["\r\n", "\r"])(
  "acknowledges a retained paid result after textarea normalizes %j",
  async (newline) => {
    const field = document.createElement("textarea");
    field.id = "prompt-textarea";
    field.value = "Original";
    document.body.append(field);
    const receipt = {
      journal_key: "paid_operation_owner_input",
      idempotency_key: "paid-key",
      operation_id: "paid-op",
    };
    vi.mocked(browser.runtime.sendMessage).mockImplementation(async (raw) => {
      const msg = raw as Message;
      if (msg.type === "GET_ACCOUNT_EPOCH") return { account_epoch: "" };
      if (msg.type === "IMPROVE_REQUEST")
        return {
          request_id: "paid-op",
          improved_text: `First${newline}Second`,
          paid_receipt: receipt,
        };
      return { ok: true };
    });
    await handle({ type: "IMPROVE_ACTIVE_FIELD", account_epoch: "" });
    expect(field.value).toBe("First\nSecond");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "ACK_PAID_RESULT",
      account_epoch: "",
      receipt,
    });
  },
);
