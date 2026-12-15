let hasReportedThisDocument = false;
let leaveEventSent = false;
let pendingNavigation = false;
let confirmationHost = null;
let oneshotHost = null;
let displayedPendingId = null;
let pagePort = null;

/*
 * Guard against invalidated extension contexts (e.g. after reloading the
 * extension) and consume runtime.lastError when a tab unloads mid-message.
 */
function safeSendMessage(message, callback) {
  if (!chrome.runtime?.id) {
    if (callback) callback(undefined, new Error("Extension context invalidated"));
    return;
  }
  try {
    chrome.runtime.sendMessage(message, (response) => {
      const lastError = chrome.runtime.lastError;
      if (callback) callback(response, lastError);
    });
  } catch (error) {
    if (callback) callback(undefined, error);
  }
}

// Ask the background worker if this fic has an unresolved close to confirm.
function requestPendingClose() {
  const state = getPageState();
  if (!state) return;
  safeSendMessage(
    { type: "GET_PENDING_CLOSE", fic_id: state.fic_id },
    (response, lastError) => {
      if (lastError) return;
      renderPendingClose(response?.pending ?? null);
    }
  );
}

/*
 * Render the in-page confirmation prompt inside a closed shadow root
 * so AO3 skins and site CSS cannot alter or hide it.
 */
function renderPendingClose(pending) {
  if (!pending) {
    confirmationHost?.remove();
    confirmationHost = null;
    displayedPendingId = null;
    return;
  }
  const state = getPageState();
  if (!state) return;
  if (displayedPendingId === pending.id && confirmationHost) return;

  // Show the pending fic title when confirming from a different AO3 page.
  const isSameFic = Number(state.fic_id) === Number(pending.fic_id);
  const ficLabel = pending.title || `Work #${Number(pending.fic_id)}`;

  confirmationHost?.remove();
  displayedPendingId = pending.id;
  confirmationHost = document.createElement("div");
  confirmationHost.id = "siagnos-confirmation-host";
  confirmationHost.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:20px;bottom:20px;";
  const shadow = confirmationHost.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `
    @keyframes siagnos-pop{from{opacity:0;transform:translateY(12px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}
    .card{position:relative;overflow:hidden;font:14px/1.45 system-ui,-apple-system,sans-serif;color:#f8fafc;background:linear-gradient(165deg,#1b1f2e 0%,#121520 100%);border:1px solid rgba(255,255,255,.14);border-radius:14px;box-shadow:0 18px 44px rgba(0,0,0,.48),0 0 0 1px rgba(224,90,71,.28);padding:16px 18px;width:320px;box-sizing:border-box;animation:siagnos-pop .18s cubic-bezier(.16,1,.3,1)}
    .card::before{content:"";position:absolute;top:0;left:0;right:0;height:3px;background:linear-gradient(90deg,#e05a47,#f59e0b)}
    .header{display:flex;align-items:center;gap:8px;margin:0 0 8px}
    .badge{font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#ffd8cf;background:rgba(224,90,71,.22);border:1px solid rgba(224,90,71,.45);border-radius:999px;padding:2px 8px}
    .title{font-weight:650;font-size:14px;margin:0;color:#fff}
    .fic-name{margin:0 0 4px;font-size:12px;color:#fbbf24;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .copy{margin:0 0 14px;color:#cbd5e1;font-size:13.5px}
    .copy strong{color:#fff;font-weight:650}
    .actions{display:flex;gap:8px;justify-content:flex-end}
    button{font:600 13px system-ui,-apple-system,sans-serif;border:0;border-radius:8px;padding:8px 14px;cursor:pointer;transition:transform .12s ease,background-color .12s ease,box-shadow .12s ease}
    button:active:not(:disabled){transform:translateY(1px)}
    .yes{background:#e05a47;color:#fff;box-shadow:0 4px 14px rgba(224,90,71,.38)}
    .yes:hover:not(:disabled){background:#eb6b58;transform:translateY(-1px)}
    .no{background:#262b3b;color:#e2e8f0;border:1px solid rgba(255,255,255,.1)}
    .no:hover:not(:disabled){background:#32384d}
    button:disabled{opacity:.55;cursor:wait}
    .error{color:#fca5a5;margin:10px 0 0;font-size:12px}
  `;
  const card = document.createElement("section");
  card.className = "card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Confirm reading progress");
  card.innerHTML = `<div class="header"><span class="badge">Siagnos</span><p class="title">Reading check</p></div>${isSameFic ? "" : '<p class="fic-name"></p>'}<p class="copy">Did you read through <strong>chapter ${Number(pending.chapter_number)}</strong>?</p><div class="actions"><button class="no" type="button">No</button><button class="yes" type="button">Yes</button></div><p class="error" role="status" hidden></p>`;
  if (!isSameFic) {
    card.querySelector(".fic-name").textContent = ficLabel;
  }
  shadow.append(style, card);
  document.documentElement.appendChild(confirmationHost);

  const noButton = shadow.querySelector(".no");
  const yesButton = shadow.querySelector(".yes");
  const error = shadow.querySelector(".error");
  noButton.addEventListener("click", () => resolvePrompt("DISCARD_PENDING_CLOSE", pending));
  yesButton.addEventListener("click", () => resolvePrompt("CONFIRM_PENDING_CLOSE", pending));

  function resolvePrompt(type, item) {
    noButton.disabled = true;
    yesButton.disabled = true;
    error.hidden = true;
    safeSendMessage({
      type,
      fic_id: item.fic_id,
      pending_id: item.id,
    }, (result, lastError) => {
      if (lastError) {
        noButton.disabled = false;
        yesButton.disabled = false;
        error.textContent = "Could not reach the tracker. Your prompt is saved; please retry.";
        error.hidden = false;
        return;
      }
      if (result?.ok || result?.stale) {
        if (displayedPendingId === item.id) requestPendingClose();
        return;
      }
      noButton.disabled = false;
      yesButton.disabled = false;
      error.textContent = "Confirmation failed. Your prompt is still saved; please retry.";
      error.hidden = false;
    });
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "PENDING_CLOSE_UPDATED") renderPendingClose(message.pending);
});

function getWorkTitle() {
  return document.querySelector("h2.title.heading")?.textContent?.trim() || null;
}

function getPageState() {
  const path = window.location.pathname;

  // Multi-chapter work (including /collections/<name>/works/<id>/chapters/<cid>):
  const chapterMatch = path.match(/^(?:\/collections\/[^/]+)?\/works\/(\d+)\/chapters\/(\d+)/);

  if (chapterMatch) {
    const [, ficId, chapterId] = chapterMatch;

    return {
      fic_id: Number(ficId),
      chapter_id: Number(chapterId),
      chapter_number: getChapterNumber(),
      title: getWorkTitle(),
      url: window.location.href,
      timestamp: new Date().toISOString(),
    };
  }

  // Single-chapter work (one-shot):
  const workMatch = path.match(/^(?:\/collections\/[^/]+)?\/works\/(\d+)\/?$/);

  if (workMatch) {
    const [, ficId] = workMatch;

    return {
      fic_id: Number(ficId),
      chapter_id: null,
      chapter_number: 1,
      title: getWorkTitle(),
      url: window.location.href,
      timestamp: new Date().toISOString(),
    };
  }

  return null;
}

function getChapterNumber() {
  const chapterSelect = document.querySelector("#selected_id");
  const selectedOption = chapterSelect?.selectedOptions?.[0];

  if (chapterSelect && selectedOption) {
    const options = Array.from(chapterSelect.options);
    const selectedIndex = options.indexOf(selectedOption);

    if (selectedIndex !== -1) {
      return selectedIndex + 1;
    }
  }

  // A chapter URL without the chapter selector is treated as chapter 1.
  return 1;
}

/*
 * Render a compact in-page "Mark as read" pill on single-chapter works
 * (one-shots) so they can be confirmed directly from that single page.
 */
function renderOneshotAction(state) {
  if (!state || state.chapter_id !== null || document.querySelector("#selected_id")) {
    return;
  }
  if (oneshotHost) return;

  oneshotHost = document.createElement("div");
  oneshotHost.id = "siagnos-oneshot-host";
  oneshotHost.style.cssText = "all:initial;position:fixed;z-index:2147483646;left:20px;bottom:20px;";
  const shadow = oneshotHost.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `
    .pill{display:flex;align-items:center;gap:10px;font:13px/1.3 system-ui,-apple-system,sans-serif;color:#f8fafc;background:linear-gradient(165deg,#1b1f2e 0%,#121520 100%);border:1px solid rgba(255,255,255,.14);border-radius:999px;box-shadow:0 12px 28px rgba(0,0,0,.38),0 0 0 1px rgba(224,90,71,.24);padding:7px 10px 7px 14px}
    .label{color:#cbd5e1;font-weight:600;font-size:12px}
    button{font:600 12px system-ui,-apple-system,sans-serif;border:0;border-radius:999px;padding:6px 12px;cursor:pointer;background:#e05a47;color:#fff;transition:background-color .12s ease,opacity .12s ease}
    button:hover:not(:disabled){background:#eb6b58}
    button:disabled{opacity:.7;cursor:default}
    button.done{background:#16a34a}
  `;
  const pill = document.createElement("div");
  pill.className = "pill";
  pill.innerHTML = `<span class="label">One-shot</span><button class="mark-read" type="button">Mark as read</button>`;
  shadow.append(style, pill);
  document.documentElement.appendChild(oneshotHost);

  const btn = shadow.querySelector(".mark-read");
  btn.addEventListener("click", () => {
    btn.disabled = true;
    btn.textContent = "Saving...";
    // Confirm chapter 1 immediately and suppress any redundant close on unload.
    const event = {
      fic_id: state.fic_id,
      chapter_number: 1,
      event_type: "close",
      timestamp: new Date().toISOString(),
      is_confirmation: true,
    };
    safeSendMessage({ type: "TRACKING_EVENT", data: event }, (result, lastError) => {
      if (lastError || !result?.ok) {
        btn.disabled = false;
        btn.textContent = "Retry mark read";
        return;
      }
      leaveEventSent = true;
      notifyPortLeaveHandled();
      btn.classList.add("done");
      btn.textContent = "Marked as read";
    });
  });
}

/*
 * Open a lightweight port so background.js can detect abrupt tab closes.
 */
function connectPagePort(pageState) {
  if (pagePort || !chrome.runtime?.id || typeof chrome.runtime.connect !== "function") {
    return;
  }
  try {
    pagePort = chrome.runtime.connect({ name: "siagnos-page" });
    pagePort.postMessage({
      type: "PAGE_CONTEXT",
      data: {
        fic_id: pageState.fic_id,
        chapter_number: pageState.chapter_number,
        title: pageState.title,
      },
    });
    pagePort.onDisconnect.addListener(() => {
      pagePort = null;
    });
  } catch {
    pagePort = null;
  }
}

function notifyPortLeaveHandled() {
  try {
    pagePort?.postMessage({ type: "LEAVE_HANDLED" });
  } catch {
    // Port may already be disconnected during unload.
  }
}

function reportVisiblePage() {
  if (hasReportedThisDocument) {
    return;
  }

  if (document.visibilityState !== "visible") {
    return;
  }

  if ("prerendering" in document && document.prerendering) {
    return;
  }

  const pageState = getPageState();

  if (!pageState) {
    return;
  }

  hasReportedThisDocument = true;
  connectPagePort(pageState);
  renderOneshotAction(pageState);

  safeSendMessage({
    type: "PAGE_STATE",
    data: pageState,
  });
}

function getDestinationChapter(link) {
  if (!link) {
    return null;
  }

  const currentState = getPageState();

  if (!currentState) {
    return null;
  }

  let destinationUrl;

  try {
    destinationUrl = new URL(link.href, window.location.origin);
  } catch {
    return null;
  }

  const match = destinationUrl.pathname.match(
    /^(?:\/collections\/[^/]+)?\/works\/(\d+)\/chapters\/(\d+)/
  );

  if (!match) {
    return null;
  }

  const ficId = Number(match[1]);
  const chapterId = Number(match[2]);

  if (ficId !== currentState.fic_id) {
    return null;
  }

  /*
   * AO3's chapter selector can expose either:
   *
   *   1. the chapter ID directly as option.value
   *   2. a URL containing the chapter ID
   *
   * Support both forms.
   */
  const chapterSelect = document.querySelector("#selected_id");

  if (chapterSelect) {
    const options = Array.from(chapterSelect.options);

    for (let index = 0; index < options.length; index++) {
      const option = options[index];

      if (!option.value) {
        continue;
      }

      // Case 1: AO3 gives us the chapter ID directly.
      if (String(option.value) === String(chapterId)) {
        return {
          fic_id: ficId,
          chapter_id: chapterId,
          chapter_number: index + 1,
        };
      }

      // Case 2: AO3 gives us a URL containing the chapter ID.
      try {
        const optionUrl = new URL(
          option.value,
          window.location.origin
        );

        const optionMatch = optionUrl.pathname.match(
          /^\/works\/(\d+)\/chapters\/(\d+)/
        );

        if (
          optionMatch &&
          Number(optionMatch[1]) === ficId &&
          Number(optionMatch[2]) === chapterId
        ) {
          return {
            fic_id: ficId,
            chapter_id: chapterId,
            chapter_number: index + 1,
          };
        }
      } catch {
        // Ignore values that are not valid URLs.
      }
    }
  }

  /*
   * AO3's explicit next/previous links give us enough
   * information to resolve adjacent chapter navigation.
   */
  const linkText = link.textContent
    ?.replace(/[←→]/g, "")
    .trim()
    .toLowerCase();

  if (linkText === "next chapter") {
    return {
      fic_id: ficId,
      chapter_id: chapterId,
      chapter_number: currentState.chapter_number + 1,
    };
  }

  if (linkText === "previous chapter") {
    return {
      fic_id: ficId,
      chapter_id: chapterId,
      chapter_number: Math.max(
        1,
        currentState.chapter_number - 1
      ),
    };
  }

  return null;
}

function sendProgressEvent(destination) {
  if (leaveEventSent) {
    return;
  }

  const currentState = getPageState();

  if (!currentState) {
    return;
  }

  leaveEventSent = true;
  pendingNavigation = true;
  notifyPortLeaveHandled();

  const event = {
    fic_id: currentState.fic_id,
    chapter_number: currentState.chapter_number,
    event_type: "progress",
    destination_chapter: destination.chapter_number,
    timestamp: new Date().toISOString(),
  };

  safeSendMessage({
    type: "TRACKING_EVENT",
    data: event,
  });

  console.log("Siagnos navigation detected:", event);
}

// Resolve text-node or nested-element click targets to their enclosing link.
function closestLink(target) {
  const element = target instanceof Element ? target : target?.parentElement;
  return element?.closest("a") ?? null;
}

function handleChapterNavigation(event) {
  if (event.defaultPrevented) {
    return;
  }

  if (event.button !== 0) {
    return;
  }

  if (
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }

  const link = closestLink(event.target);

  if (!link) {
    return;
  }

  const destination = getDestinationChapter(link);

  if (!destination) {
    return;
  }

  sendProgressEvent(destination);
}

function sendCloseEvent() {
  /*
   * A known chapter navigation is not a close event.
   */
  if (leaveEventSent || pendingNavigation) {
    return;
  }

  const currentState = getPageState();

  if (!currentState) {
    return;
  }

  leaveEventSent = true;
  notifyPortLeaveHandled();

  const event = {
    fic_id: currentState.fic_id,
    chapter_number: currentState.chapter_number,
    event_type: "close",
    timestamp: new Date().toISOString(),
  };

  safeSendMessage({
    type: "TRACKING_EVENT",
    data: event,
  });

  console.log("Siagnos close detected:", event);
}

// Report the currently visible page once.
reportVisiblePage();
requestPendingClose();

// Handle pages that become visible after being prerendered/hidden.
document.addEventListener(
  "visibilitychange",
  reportVisiblePage
);

if ("prerendering" in document) {
  document.addEventListener(
    "prerenderingchange",
    reportVisiblePage,
    { once: true }
  );
}

/*
 * Capture the navigation before AO3/browser navigation
 * begins unloading the current document.
 */
document.addEventListener(
  "click",
  handleChapterNavigation,
  true
);

/*
 * If the document leaves without a known chapter navigation,
 * treat it as a close.
 */
window.addEventListener(
  "pagehide",
  sendCloseEvent
);
