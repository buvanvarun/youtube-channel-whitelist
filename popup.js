const listEl = document.getElementById("list");
const emptyMsg = document.getElementById("emptyMsg");
const input = document.getElementById("channelInput");
const addBtn = document.getElementById("addBtn");
const enabledToggle = document.getElementById("enabledToggle");
const lockedHint = document.getElementById("lockedHint");
const countHint = document.getElementById("countHint");
const focusSessionValue = document.getElementById("focusSessionValue");
const focusLifetimeValue = document.getElementById("focusLifetimeValue");
let isEnabled = true;
let currentWhitelist = [];

// A whitelist is meant to stay small and deliberate — if you need more than
// this many channels, the list has stopped doing the job it's for. This cap
// also keeps the stored array comfortably under chrome.storage.sync's
// 8,192-byte per-item quota, which the array would otherwise silently
// exceed somewhere in the low hundreds of entries (storage.sync.set() fails
// without throwing, so entries past that point would look added in the
// popup but never actually persist).
const MAX_WHITELIST_SIZE = 100;

// ---------- focus timer display ----------
// See background.js for how focusCumulativeMs/focusEnabledSince are
// maintained (including surviving the browser being closed entirely).
// Here we just derive and display the running total: total so far =
// focusCumulativeMs + (enabled ? now - focusEnabledSince : 0).

let focusBaseMs = 0;
let focusSessionStart = null;
let focusTickTimer = null;

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;

  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) return `${totalHours}h ${minutes}m`;

  const totalDays = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (totalDays < 365) return `${totalDays}d ${hours}h`;

  const years = Math.floor(totalDays / 365);
  const days = totalDays % 365;
  return `${years}y ${days}d`;
}

function renderFocusStat() {
  // Current session resets to 0 each time enforcement is turned off — it's
  // "how long have I been in focus mode right now." Lifetime total never
  // resets — it's the running sum across every session there's ever been.
  const sessionElapsed = isEnabled && focusSessionStart ? Date.now() - focusSessionStart : 0;
  focusSessionValue.textContent = formatDuration(sessionElapsed);
  focusLifetimeValue.textContent = formatDuration(focusBaseMs + sessionElapsed);
}

function startFocusTicking() {
  if (focusTickTimer) {
    clearInterval(focusTickTimer);
    focusTickTimer = null;
  }
  renderFocusStat();
  // Only needs to tick while a session is actively running — otherwise the
  // total is static until enforcement is turned on again.
  if (isEnabled) {
    focusTickTimer = setInterval(renderFocusStat, 1000);
  }
}

function loadFocusStats() {
  chrome.storage.local.get(["focusCumulativeMs", "focusEnabledSince"], (data) => {
    focusBaseMs = data.focusCumulativeMs || 0;
    focusSessionStart = data.focusEnabledSince || null;
    startFocusTicking();
  });
}

// background.js writes these in response to the enabled toggle (and its own
// heartbeat reconciliation), so react to that rather than assuming our own
// toggle click has already been processed by the time we re-read storage.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.focusCumulativeMs || changes.focusEnabledSince)) {
    loadFocusStats();
  }
});

// The whitelist itself can only be edited while enforcement is OFF. If
// adding/removing were allowed while it's on, someone could just add
// whatever channel they want to watch in the moment — the whitelist would
// no longer mean anything. Locking edits behind the same off-switch that
// already has breathe-then-confirm friction makes editing carry that same
// friction, instead of being a free side door around it.
function updatePowerButton(enabled) {
  isEnabled = enabled;
  enabledToggle.classList.toggle("on", enabled);
  enabledToggle.classList.toggle("off", !enabled);
  enabledToggle.setAttribute(
    "aria-label",
    enabled ? "Enforcement is on — click to turn off" : "Enforcement is off — click to turn on"
  );
  enabledToggle.title = enabled ? "Enforcement: On" : "Enforcement: Off";

  input.disabled = enabled;
  addBtn.disabled = enabled;
  lockedHint.style.display = enabled ? "block" : "none";
  render(currentWhitelist);
}

function parseChannelInput(raw) {
  const value = raw.trim();
  if (!value) return null;

  // Accept a full URL like https://www.youtube.com/@neetcode
  const urlMatch = value.match(/youtube\.com\/@([^/?#\s]+)/i);
  if (urlMatch) {
    return { name: urlMatch[1], handle: urlMatch[1] };
  }

  if (value.startsWith("@")) {
    const handle = value.slice(1);
    return { name: handle, handle };
  }

  // Plain display name typed in — store as both name and a best-guess handle.
  return { name: value, handle: value.replace(/\s+/g, "") };
}

function updateCountHint(count) {
  const atLimit = count >= MAX_WHITELIST_SIZE;
  countHint.textContent = atLimit
    ? `Whitelist limit reached (${count}/${MAX_WHITELIST_SIZE}) — remove one to add another.`
    : `${count}/${MAX_WHITELIST_SIZE} channels`;
  countHint.classList.toggle("locked-hint", atLimit);
  countHint.classList.toggle("hint", !atLimit);
  // Only tighten further while editing is otherwise allowed — while
  // enforcement is on, updatePowerButton() has already disabled these for
  // its own (unrelated) reason.
  if (!isEnabled) {
    input.disabled = atLimit;
    addBtn.disabled = atLimit;
  }
}

function render(whitelist) {
  currentWhitelist = whitelist;
  updateCountHint(whitelist.length);
  listEl.innerHTML = "";
  if (!whitelist.length) {
    emptyMsg.style.display = "block";
    return;
  }
  emptyMsg.style.display = "none";

  whitelist.forEach((entry, idx) => {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.innerHTML = `${escapeHtml(entry.name)}${entry.handle ? ` <span class="meta">@${escapeHtml(entry.handle)}</span>` : ""}`;
    li.appendChild(label);
    // No remove button at all while enforcement is on — the list is
    // view-only, not just remove-with-friction (see updatePowerButton).
    if (!isEnabled) {
      const removeBtn = document.createElement("button");
      removeBtn.className = "remove";
      removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", () => removeEntry(idx));
      li.appendChild(removeBtn);
    }
    listEl.appendChild(li);
  });
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function loadAndRender() {
  chrome.storage.sync.get(["whitelist", "enabled"], (data) => {
    currentWhitelist = Array.isArray(data.whitelist) ? data.whitelist : [];
    updatePowerButton(data.enabled !== false);
  });
}

function addEntry() {
  if (isEnabled) return;
  // Comma-separated entries let you paste a whole starter list in one go
  // (e.g. "@neetcode, @hello_interview, @kodekloud") instead of one add per
  // channel.
  const rawEntries = input.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rawEntries.length) return;

  chrome.storage.sync.get(["whitelist"], (data) => {
    const whitelist = Array.isArray(data.whitelist) ? data.whitelist : [];
    let added = 0;

    for (const raw of rawEntries) {
      const parsed = parseChannelInput(raw);
      if (!parsed) continue;
      // Primarily a safety net — render()/updateCountHint() already disable
      // the input and Add button once the count hits the cap, so this stops
      // a batch paste from overshooting it rather than being the main way a
      // user discovers the limit.
      if (whitelist.length >= MAX_WHITELIST_SIZE) break;
      const exists = whitelist.some(
        (e) => e.handle.toLowerCase() === parsed.handle.toLowerCase()
      );
      if (!exists) {
        whitelist.push(parsed);
        added++;
      }
    }

    if (added > 0) {
      chrome.storage.sync.set({ whitelist }, () => {
        input.value = "";
        render(whitelist);
      });
    } else {
      input.value = "";
    }
  });
}

// Only reachable while enforcement is off (render() doesn't emit remove
// buttons otherwise), so no friction is needed here — nothing is being
// blocked either way while enforcement is off.
function removeEntry(idx) {
  if (isEnabled) return;
  chrome.storage.sync.get(["whitelist"], (data) => {
    const whitelist = Array.isArray(data.whitelist) ? data.whitelist : [];
    whitelist.splice(idx, 1);
    chrome.storage.sync.set({ whitelist }, () => render(whitelist));
  });
}

addBtn.addEventListener("click", addEntry);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter") addEntry();
});

enabledToggle.addEventListener("click", () => {
  if (isEnabled) {
    // Turning it OFF requires a forced pause, then an explicit confirmation.
    // Nothing is actually disabled until the user gets through both steps
    // in the confirm panel below.
    openConfirmPanel({
      seconds: 5,
      breatheText: "Take a breath.",
      subText: "One moment before you turn this off…",
      confirmText: "Still want to turn it off?",
      confirmLabel: "Yes, turn it off",
      cancelLabel: "Keep it on",
      onConfirm: () => {
        chrome.storage.sync.set({ enabled: false }, () => updatePowerButton(false));
      },
    });
  } else {
    // Turning it ON is always instant — no reason to add friction there.
    chrome.storage.sync.set({ enabled: true }, () => updatePowerButton(true));
  }
});

// ---------- reusable confirm panel: forced pause + explicit confirmation ----------

const confirmPanel = document.getElementById("killSwitchPanel");
const cpMessage = document.getElementById("ksMessage");
const cpSubMessage = document.getElementById("ksSubMessage");
const cpCountdown = document.getElementById("ksCountdown");
const cpButtons = document.getElementById("ksConfirmButtons");
const cpConfirmBtn = document.getElementById("ksConfirmOff");
const cpCancelBtn = document.getElementById("ksCancel");

let confirmTimer = null;
let pendingConfirmAction = null;

function openConfirmPanel({
  seconds,
  breatheText,
  subText,
  confirmText,
  confirmLabel,
  cancelLabel,
  onConfirm,
}) {
  let remaining = seconds;
  pendingConfirmAction = onConfirm;

  cpMessage.textContent = breatheText;
  cpSubMessage.textContent = subText || "";
  cpButtons.classList.add("hidden");
  cpCountdown.classList.remove("hidden");
  cpCountdown.textContent = remaining;
  cpConfirmBtn.textContent = confirmLabel;
  cpCancelBtn.textContent = cancelLabel;
  confirmPanel.classList.remove("hidden");

  // No buttons are shown at all during the countdown — the pause is
  // unskippable by design.
  confirmTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(confirmTimer);
      confirmTimer = null;
      cpMessage.textContent = confirmText;
      cpSubMessage.textContent = "";
      cpCountdown.classList.add("hidden");
      cpButtons.classList.remove("hidden");
    } else {
      cpCountdown.textContent = remaining;
    }
  }, 1000);
}

function closeConfirmPanel() {
  if (confirmTimer) {
    clearInterval(confirmTimer);
    confirmTimer = null;
  }
  confirmPanel.classList.add("hidden");
  pendingConfirmAction = null;
}

cpConfirmBtn.addEventListener("click", () => {
  const action = pendingConfirmAction;
  closeConfirmPanel();
  if (action) action();
});

cpCancelBtn.addEventListener("click", () => {
  closeConfirmPanel();
});

loadAndRender();
loadFocusStats();
