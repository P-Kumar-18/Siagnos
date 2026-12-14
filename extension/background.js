import { SIAGNOS_CONFIG } from "./config.js";

const TRACKING_ENDPOINT = `${SIAGNOS_CONFIG.API_BASE_URL}/tracker/event`;
const PENDING_KEY = "pending_close_events";

/*
 * Serialize read-modify-write updates to pending_close_events so
 * overlapping close events or confirmation clicks cannot overwrite
 * each other in chrome.storage.local.
 */
let pendingMutation = Promise.resolve();

function withPendingLock(operation) {
  const result = pendingMutation.then(operation, operation);
  pendingMutation = result.catch(() => { });
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "PAGE_STATE") {
    const pageState = {
      ...message.data,
      tab_id: sender.tab?.id ?? null,
      window_id: sender.tab?.windowId ?? null,
    };
    chrome.storage.local.set({ latest_page_state: pageState });
    return;
  }

  if (message?.type === "TRACKING_EVENT") {
    const payload = buildTrackingPayload(message.data);
    const storedEvent = {
      ...payload,
      tab_id: sender.tab?.id ?? null,
      window_id: sender.tab?.windowId ?? null,
    };
    // Keep the MV3 message channel open until storage and fetch finish.
    void handleTrackingEvent(storedEvent, payload, sender.tab?.id)
      .then((result) => sendResponse(result))
      .catch((error) => {
        console.error("Siagnos tracking handler error:", error);
        sendResponse({ ok: false, error: "unexpected" });
      });
    return true;
  }

  if (message?.type === "GET_PENDING_CLOSE") {
    void getPendingClose(message.fic_id).then((pending) => sendResponse({ pending }));
    return true;
  }

  if (message?.type === "CONFIRM_PENDING_CLOSE" || message?.type === "DISCARD_PENDING_CLOSE") {
    void resolvePendingClose(message).then(sendResponse);
    return true;
  }
});

async function readPending() {
  const result = await chrome.storage.local.get(PENDING_KEY);
  return result[PENDING_KEY] || {};
}

async function getPendingClose(ficId) {
  const all = await readPending();
  return all[String(ficId)] || null;
}

async function storePendingClose(event, tabId) {
  const pending = await withPendingLock(async () => {
    const all = await readPending();
    const key = String(event.fic_id);
    const oldEvent = all[key];
    // Strictly higher replaces. Equal and lower events cannot disturb the prompt.
    if (oldEvent && Number(event.chapter_number) <= Number(oldEvent.chapter_number)) return null;

    const replacement = {
      fic_id: event.fic_id,
      chapter_number: event.chapter_number,
      event_type: "close",
      timestamp: event.timestamp,
      id: crypto.randomUUID(),
    };
    all[key] = replacement;
    await chrome.storage.local.set({ [PENDING_KEY]: all });
    return replacement;
  });
  if (!pending) return;
  if (Number.isInteger(tabId)) {
    try { await chrome.tabs.sendMessage(tabId, { type: "PENDING_CLOSE_UPDATED", pending }); }
    catch { /* Page may already have navigated; the next page reads storage. */ }
  }
}

// Strip internal tab/window metadata before sending to TrackingEvent.
function buildTrackingPayload(data = {}) {
  const payload = {
    fic_id: data.fic_id,
    chapter_number: data.chapter_number,
    event_type: data.event_type,
    timestamp: data.timestamp,
  };
  if (data.destination_chapter !== undefined && data.destination_chapter !== null) {
    payload.destination_chapter = data.destination_chapter;
  }
  if (data.is_confirmation !== undefined) {
    payload.is_confirmation = data.is_confirmation;
  }
  return payload;
}

async function handleTrackingEvent(storedEvent, payload, tabId) {
  await chrome.storage.local.set({ latest_tracking_event: storedEvent });
  console.log("Siagnos tracking event:", payload);
  return submitTrackingEvent(payload, tabId);
}

async function submitTrackingEvent(event, tabId) {
  try {
    const response = await fetch(TRACKING_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
    const responseText = await response.text();
    if (!response.ok) {
      console.error("Siagnos tracker API error:", response.status, responseText);
      return { ok: false, status: response.status }; // Failed requests must never create a pending event.
    }
    let result = {};
    try { result = responseText ? JSON.parse(responseText) : {}; } catch { /* API may return plain text. */ }
    // Unresolved closes (written === false) wait for explicit user confirmation.
    if (event.event_type === "close" && result.written === false) {
      await storePendingClose(event, tabId);
    }
    console.log("Siagnos tracker API response:", response.status, responseText);
    return { ok: true, result };
  } catch (error) {
    console.error("Siagnos tracker API request failed:", error);
    return { ok: false, error: "network" };
  }
}

async function resolvePendingClose(message) {
  return withPendingLock(() => resolvePendingCloseLocked(message));
}

async function resolvePendingCloseLocked(message) {
  const key = String(message.fic_id);
  const current = await getPendingClose(message.fic_id);
  if (!current || current.id !== message.pending_id) return { ok: false, stale: true };

  if (message.type === "CONFIRM_PENDING_CLOSE") {
    const confirmation = {
      fic_id: current.fic_id,
      chapter_number: current.chapter_number,
      event_type: "close",
      timestamp: current.timestamp, // Preserve the original close time.
      is_confirmation: true,
    };
    try {
      const response = await fetch(TRACKING_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(confirmation),
      });
      const responseText = await response.text();
      if (!response.ok) {
        console.error("Siagnos confirmation failed:", response.status, responseText);
        return { ok: false, error: `HTTP ${response.status}` };
      }
    } catch (error) {
      console.error("Siagnos confirmation request failed:", error);
      return { ok: false, error: "network" };
    }
  }

  // Re-read before deletion so a higher replacement during the request survives.
  const all = await readPending();
  if (!all[key] || all[key].id !== message.pending_id) return { ok: false, stale: true };
  delete all[key];
  await chrome.storage.local.set({ [PENDING_KEY]: all });
  return { ok: true };
}
