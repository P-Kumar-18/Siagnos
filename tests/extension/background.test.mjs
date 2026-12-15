// Runs extension/background.js UNMODIFIED with stubbed chrome, fetch and config.js.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_SRC = path.join(here, "../../extension/background.js");

let listener, connectListener, stored, fetches, tabMessages, fetchImpl, tabSendImpl;

async function loadBackground({ preserveStorage = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "siagnos-bg-"));
  fs.copyFileSync(BACKGROUND_SRC, path.join(dir, "background.js"));
  fs.writeFileSync(
    path.join(dir, "config.js"),
    'export const SIAGNOS_CONFIG = { API_BASE_URL: "http://127.0.0.1:8000" };'
  );
  listener = null;
  connectListener = null;
  if (!preserveStorage) stored = {};
  fetches = [];
  tabMessages = [];
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener: (fn) => { listener = fn; } },
      onConnect: { addListener: (fn) => { connectListener = fn; } },
    },
    tabs: {
      sendMessage: async (tabId, msg) => {
        tabMessages.push({ tabId, msg });
        if (tabSendImpl) return tabSendImpl(tabId, msg);
      },
    },
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === "string") return { [key]: stored[key] };
          return { ...stored };
        },
        set: async (obj, cb) => {
          Object.assign(stored, obj);
          cb?.();
        },
      },
    },
  };
  globalThis.fetch = async (url, init) => {
    fetches.push({ url, init });
    return fetchImpl(url, init);
  };
  console.log = () => {};
  console.error = () => {};
  await import(pathToFileURL(path.join(dir, "background.js")).href + `?t=${Date.now()}-${Math.random()}`);
}

const settle = () => new Promise((r) => setTimeout(r, 10));

function sendMessageToBg(message, msgSender = sender) {
  return new Promise((resolve) => {
    let settled = false;
    const keepOpen = listener(message, msgSender, (res) => {
      settled = true;
      resolve({ keepOpen, response: res });
    });
    if (!keepOpen && !settled) {
      resolve({ keepOpen: Boolean(keepOpen), response: undefined });
    }
  });
}

const sender = { tab: { id: 17, windowId: 3 } };
const EVENT = {
  fic_id: 1,
  chapter_number: 2,
  event_type: "progress",
  destination_chapter: 3,
  timestamp: "2026-01-01T10:00:00Z",
};
const CLOSE_EVENT = {
  fic_id: 42,
  chapter_number: 7,
  event_type: "close",
  timestamp: "2026-01-02T12:00:00Z",
};

beforeEach(async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: true }) });
  tabSendImpl = null;
  await loadBackground();
});

test("TRACKING_EVENT keeps MV3 channel open and POSTs clean TrackingEvent JSON", async () => {
  const { keepOpen, response } = await sendMessageToBg({ type: "TRACKING_EVENT", data: EVENT });
  assert.equal(keepOpen, true);
  assert.equal(response.ok, true);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "http://127.0.0.1:8000/tracker/event");
  assert.equal(fetches[0].init.method, "POST");
  const body = JSON.parse(fetches[0].init.body);
  assert.deepEqual(body, EVENT);
  assert.equal(stored.latest_tracking_event.tab_id, 17);
  assert.equal(stored.latest_tracking_event.window_id, 3);
});

test("PAGE_STATE is stored locally and never sent to the backend", async () => {
  const { keepOpen } = await sendMessageToBg({ type: "PAGE_STATE", data: { fic_id: 1, chapter_number: 2 } });
  assert.equal(keepOpen, false);
  assert.equal(fetches.length, 0);
  assert.equal(stored.latest_page_state.fic_id, 1);
  assert.equal(stored.latest_page_state.tab_id, 17);
});

test("failed requests (network or HTTP error) do not throw and never create pending closes", async () => {
  fetchImpl = async () => { throw new TypeError("fetch failed"); };
  const netRes = await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  assert.equal(netRes.response.ok, false);

  fetchImpl = async () => ({ ok: false, status: 500, text: async () => "boom" });
  const httpRes = await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  assert.equal(httpRes.response.ok, false);

  assert.equal(fetches.length, 2);
  assert.equal(stored.pending_close_events, undefined);
});

test("close with written: false stores pending close, notifies tab, and enforces chapter precedence", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });

  await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  const firstPending = stored.pending_close_events["42"];
  assert.equal(firstPending.chapter_number, 7);
  assert.equal(firstPending.timestamp, CLOSE_EVENT.timestamp);
  assert.equal(tabMessages.length, 1);
  assert.equal(tabMessages[0].msg.type, "PENDING_CLOSE_UPDATED");

  // Equal or lower chapter does not replace existing pending close.
  await sendMessageToBg({ type: "TRACKING_EVENT", data: { ...CLOSE_EVENT, chapter_number: 6, timestamp: "2026-01-02T12:05:00Z" } });
  assert.equal(stored.pending_close_events["42"].id, firstPending.id);
  assert.equal(stored.pending_close_events["42"].chapter_number, 7);

  // Strictly higher chapter replaces existing pending close.
  await sendMessageToBg({ type: "TRACKING_EVENT", data: { ...CLOSE_EVENT, chapter_number: 8, timestamp: "2026-01-02T12:10:00Z" } });
  assert.notEqual(stored.pending_close_events["42"].id, firstPending.id);
  assert.equal(stored.pending_close_events["42"].chapter_number, 8);
  assert.equal(stored.pending_close_events["42"].timestamp, "2026-01-02T12:10:00Z");

  // Different fic retains its own pending close.
  await sendMessageToBg({ type: "TRACKING_EVENT", data: { ...CLOSE_EVENT, fic_id: 99, chapter_number: 2 } });
  assert.equal(Object.keys(stored.pending_close_events).length, 2);
});

test("pending close survives simulated service worker restart and confirms with original timestamp", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });
  await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  const savedId = stored.pending_close_events["42"].id;

  // Reload background.js while keeping chrome.storage.local intact.
  await loadBackground({ preserveStorage: true });

  const getRes = await sendMessageToBg({ type: "GET_PENDING_CLOSE", fic_id: 42 });
  assert.equal(getRes.response.pending.id, savedId);

  // Network failure on confirmation preserves the pending event.
  fetchImpl = async () => { throw new TypeError("offline"); };
  const failRes = await sendMessageToBg({ type: "CONFIRM_PENDING_CLOSE", fic_id: 42, pending_id: savedId });
  assert.equal(failRes.response.ok, false);
  assert.equal(stored.pending_close_events["42"].id, savedId);

  // Successful confirmation sends original timestamp + is_confirmation: true and clears storage.
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: true }) });
  const okRes = await sendMessageToBg({ type: "CONFIRM_PENDING_CLOSE", fic_id: 42, pending_id: savedId });
  assert.equal(okRes.response.ok, true);
  assert.equal(fetches.length, 2);
  const confirmBody = JSON.parse(fetches[1].init.body);
  assert.deepEqual(confirmBody, {
    fic_id: 42,
    chapter_number: 7,
    event_type: "close",
    timestamp: CLOSE_EVENT.timestamp,
    is_confirmation: true,
  });
  assert.equal(stored.pending_close_events["42"], undefined);
});

test("DISCARD_PENDING_CLOSE removes pending event without calling backend", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });
  await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  const savedId = stored.pending_close_events["42"].id;

  const res = await sendMessageToBg({ type: "DISCARD_PENDING_CLOSE", fic_id: 42, pending_id: savedId });
  assert.equal(res.response.ok, true);
  assert.equal(fetches.length, 1); // Only the initial close event was posted.
  assert.equal(stored.pending_close_events["42"], undefined);
});

test("stale pending_id on confirm or discard does not mutate newer pending close or POST", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });
  await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  const oldId = stored.pending_close_events["42"].id;

  // Higher chapter replaces the pending close.
  await sendMessageToBg({
    type: "TRACKING_EVENT",
    data: { ...CLOSE_EVENT, chapter_number: 9, timestamp: "2026-01-02T12:15:00Z" },
  });
  const newId = stored.pending_close_events["42"].id;

  const confirmStale = await sendMessageToBg({ type: "CONFIRM_PENDING_CLOSE", fic_id: 42, pending_id: oldId });
  assert.deepEqual(confirmStale.response, { ok: false, stale: true });

  const discardStale = await sendMessageToBg({ type: "DISCARD_PENDING_CLOSE", fic_id: 42, pending_id: oldId });
  assert.deepEqual(discardStale.response, { ok: false, stale: true });

  assert.equal(fetches.length, 2); // Only the two initial close events were posted.
  assert.equal(stored.pending_close_events["42"].id, newId);
});

test("HTTP 500 on CONFIRM_PENDING_CLOSE preserves the pending event", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });
  await sendMessageToBg({ type: "TRACKING_EVENT", data: CLOSE_EVENT });
  const savedId = stored.pending_close_events["42"].id;

  fetchImpl = async () => ({ ok: false, status: 500, text: async () => "server error" });
  const res = await sendMessageToBg({ type: "CONFIRM_PENDING_CLOSE", fic_id: 42, pending_id: savedId });
  assert.equal(res.response.ok, false);
  assert.equal(res.response.error, "HTTP 500");
  assert.equal(stored.pending_close_events["42"].id, savedId);
});

test("port disconnect sends close fallback only when leave was not already handled", async () => {
  fetchImpl = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ written: false }) });

  let onPortMsg, onPortDisconnect;
  const port = {
    name: "siagnos-page",
    sender,
    onMessage: { addListener: (fn) => { onPortMsg = fn; } },
    onDisconnect: { addListener: (fn) => { onPortDisconnect = fn; } },
  };
  connectListener(port);
  onPortMsg({ type: "PAGE_CONTEXT", data: { fic_id: 555, chapter_number: 1, title: "One-Shot Title" } });

  // Abrupt tab close without LEAVE_HANDLED triggers fallback close POST.
  onPortDisconnect();
  await settle();
  assert.equal(fetches.length, 1);
  const posted = JSON.parse(fetches[0].init.body);
  assert.equal(posted.fic_id, 555);
  assert.equal(posted.chapter_number, 1);
  assert.equal(posted.event_type, "close");
  assert.equal(stored.pending_close_events["555"].title, "One-Shot Title");

  // GET_PENDING_CLOSE from another fic falls back to the stored pending one-shot.
  const crossRes = await sendMessageToBg({ type: "GET_PENDING_CLOSE", fic_id: 999 });
  assert.equal(crossRes.response.pending.fic_id, 555);

  // If LEAVE_HANDLED was sent, port disconnect does not send a duplicate close.
  let onPortMsg2, onPortDisconnect2;
  connectListener({
    name: "siagnos-page",
    sender,
    onMessage: { addListener: (fn) => { onPortMsg2 = fn; } },
    onDisconnect: { addListener: (fn) => { onPortDisconnect2 = fn; } },
  });
  onPortMsg2({ type: "PAGE_CONTEXT", data: { fic_id: 556, chapter_number: 1, title: "Handled" } });
  onPortMsg2({ type: "LEAVE_HANDLED" });
  onPortDisconnect2();
  await settle();
  assert.equal(fetches.length, 1);
});

test("unrelated messages are ignored", async () => {
  const { keepOpen } = await sendMessageToBg({ type: "SOMETHING_ELSE", data: {} });
  assert.equal(keepOpen, false);
  assert.equal(fetches.length, 0);
});
