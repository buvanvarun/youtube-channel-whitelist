# YouTube Channel Whitelist

A Chrome extension that only lets you watch YouTube videos from channels
you've explicitly whitelisted. Search still works, but non-whitelisted
videos, Shorts, and community posts are blocked — a self-imposed
restriction for when you want YouTube for specific channels only, not
whatever the algorithm wants to show you next.

![Demo](assets/demo.gif)

## Features

- **Blocks anything not whitelisted** — watch pages, Shorts, and community
  posts from channels you haven't approved are blocked or dimmed, on the
  home feed, search results, and channel pages alike.
- **Search still works.** You can look up anything; you just can't watch it
  unless the channel is whitelisted.
- **Kill-switch friction.** Turning enforcement off requires a forced pause
  ("take a breath...") followed by an explicit confirmation — no
  impulse-clicking your way out of it.
- **Whitelist is locked while enforcement is on.** You can't add or remove
  channels on the fly to sneak in whatever you want to watch right now —
  editing the list requires the same friction as turning enforcement off.
- **Fail-safe by default.** An empty whitelist blocks everything once
  enforcement is on, rather than silently allowing everything.
- **Focus timer.** Tracks how long you've been in enforced "focus" mode —
  both the current streak and a lifetime total — survives the browser being
  closed mid-session without inflating the count.
- **Bulk-add channels.** Paste a comma-separated list of `@handles` to add
  several at once.

## Install

This isn't published on the Chrome Web Store — load it as an unpacked
extension:

1. Clone this repo.
2. Go to `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the cloned folder.

## Usage

1. Click the extension icon and add channels via their `@handle` (from the
   channel's YouTube URL), a full channel URL, or just its display name.
   You can add several at once, comma-separated — see
   [`starter-pack.txt`](starter-pack.txt) for a ready-to-paste example list.
2. Toggle **Enforce whitelist** on.
3. That's it — anything not from a whitelisted channel gets blocked or
   dimmed. To change the list again, you'll need to turn enforcement off
   first (with the breathe-then-confirm friction that's the whole point of
   this tool).

The whitelist is capped at 100 channels — if you need more than that, this
probably isn't doing its job as a *deliberate* list anymore.

## How it works

- `background.js` — service worker. Seeds default storage on install, and
  tracks the focus-timer stats (`chrome.alarms`-driven heartbeat so a
  closed browser doesn't get silently counted as focus time).
- `content.js` — runs on `youtube.com`. Identifies the channel behind
  watch pages, Shorts, feed/search cards, and community posts, and
  blocks/dims anything that doesn't match the whitelist. Handles
  YouTube's SPA navigation, multiple generations of its DOM/component
  structure, and shadow DOM.
- `popup.js` / `popup.html` — the whitelist management + enforcement
  toggle UI.

## Permissions

- `storage` — to persist the whitelist, enforcement state, and focus-timer
  stats.
- `alarms` — for the focus-timer heartbeat.
- `host_permissions` on `*://*.youtube.com/*` — to run the content script
  that does the actual blocking.

No data leaves your browser; nothing is sent anywhere.

## A note on what this actually is

This is a soft, self-imposed restriction, not real parental-control-grade
enforcement. Anyone (including future-you) can bypass it via
`chrome://extensions`, DevTools, or just uninstalling it. The friction
(breathe-then-confirm, locked editing while enforcement is on) is designed
to slow down impulsive bypassing, not to make it impossible — that's not
achievable for a browser extension acting against its own user, and isn't
really the goal here.
