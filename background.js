// Sets up default storage on install, and cleans up the retired
// per-tab "dim toggle" setting for anyone upgrading from an older version
// (dimming is now always on — a toggle to disable it defeated the purpose).
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install") {
    const existing = await chrome.storage.sync.get(["whitelist", "enabled"]);
    if (!existing.whitelist) {
      await chrome.storage.sync.set({
        whitelist: [],    // array of { name, handle } objects
        enabled: false,   // off by default — an empty whitelist blocks
                           // everything once enforcement is on, so turning
                           // it on should be a deliberate step the user
                           // takes after setting up their whitelist, not
                           // something sprung on them at install time
      });
    }
  }
  if (details.reason === "update") {
    chrome.storage.sync.remove("dimFeed");
  }

  reconcileFocusTimer();
});

// ---------- focus timer ----------
//
// Tracks cumulative time enforcement has been switched on, so the popup can
// show it as a stat. Deliberately NOT a live running clock in the service
// worker (MV3 workers get unloaded after ~30s idle and wouldn't survive),
// and instead just two persisted values that let the total be derived
// on demand from anywhere:
//   focusCumulativeMs   — total ms from all COMPLETED past on-sessions.
//   focusEnabledSince   — timestamp the CURRENT on-session started, or
//                         null if enforcement is currently off.
// total so far = focusCumulativeMs + (enabled ? now - focusEnabledSince : 0)
//
// Kept in storage.local rather than storage.sync: "is Chrome currently
// running" is inherently a per-device fact (syncing it would make no sense
// across two machines that aren't both open at once), and the heartbeat
// below writes every minute, which is fine for local but would be a wasteful
// way to spend sync's write quota.

const HEARTBEAT_ALARM_NAME = "ytwlFocusHeartbeat";
const HEARTBEAT_INTERVAL_MINUTES = 1;
// A gap bigger than this between "now" and the last confirmed heartbeat
// means the browser was closed (or the machine was asleep) in between —
// that dead time should not silently count as focus time just because
// nobody explicitly turned enforcement off first.
const HEARTBEAT_GAP_THRESHOLD_MS = HEARTBEAT_INTERVAL_MINUTES * 60 * 1000 * 2.5;

function startHeartbeat() {
  chrome.alarms.create(HEARTBEAT_ALARM_NAME, { periodInMinutes: HEARTBEAT_INTERVAL_MINUTES });
}

function stopHeartbeat() {
  chrome.alarms.clear(HEARTBEAT_ALARM_NAME);
}

// Safe to call at any time (extension startup, every heartbeat tick, right
// after install/update) — folds elapsed time into the cumulative total and
// re-anchors the current session to "now" whenever the gap since the last
// heartbeat is too large to have been normal ticking, and otherwise just
// refreshes the heartbeat and leaves everything else alone.
function reconcileFocusTimer() {
  chrome.storage.sync.get(["enabled"], (syncData) => {
    const enabled = syncData.enabled === true;

    chrome.storage.local.get(
      ["focusCumulativeMs", "focusEnabledSince", "focusHeartbeat"],
      (localData) => {
        const cumulative = localData.focusCumulativeMs || 0;

        if (!enabled) {
          if (localData.focusEnabledSince) {
            chrome.storage.local.set({ focusEnabledSince: null, focusHeartbeat: null });
          }
          stopHeartbeat();
          return;
        }

        const now = Date.now();

        if (!localData.focusEnabledSince) {
          // Enabled but no session anchor yet — fresh install/migration
          // edge case. Start counting from now.
          chrome.storage.local.set({
            focusCumulativeMs: cumulative,
            focusEnabledSince: now,
            focusHeartbeat: now,
          });
          startHeartbeat();
          return;
        }

        const lastKnownAlive = localData.focusHeartbeat || localData.focusEnabledSince;
        const gap = now - lastKnownAlive;

        if (gap > HEARTBEAT_GAP_THRESHOLD_MS) {
          // Credit only up to the last confirmed-alive heartbeat, then
          // start a fresh session from now — the gap itself is discarded.
          const confirmedSessionMs = Math.max(0, lastKnownAlive - localData.focusEnabledSince);
          chrome.storage.local.set({
            focusCumulativeMs: cumulative + confirmedSessionMs,
            focusEnabledSince: now,
            focusHeartbeat: now,
          });
        } else {
          chrome.storage.local.set({ focusHeartbeat: now });
        }

        startHeartbeat();
      }
    );
  });
}

chrome.runtime.onStartup.addListener(reconcileFocusTimer);

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM_NAME) reconcileFocusTimer();
});

// The popup is the only place `enabled` gets toggled, so this is the single
// place that opens/closes a focus session in response.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.enabled) return;
  const enabled = changes.enabled.newValue === true;
  const now = Date.now();

  if (enabled) {
    chrome.storage.local.set({ focusEnabledSince: now, focusHeartbeat: now });
    startHeartbeat();
  } else {
    chrome.storage.local.get(["focusCumulativeMs", "focusEnabledSince"], (localData) => {
      const cumulative = localData.focusCumulativeMs || 0;
      const since = localData.focusEnabledSince;
      const elapsed = since ? now - since : 0;
      chrome.storage.local.set({
        focusCumulativeMs: cumulative + Math.max(0, elapsed),
        focusEnabledSince: null,
        focusHeartbeat: null,
      });
    });
    stopHeartbeat();
  }
});
