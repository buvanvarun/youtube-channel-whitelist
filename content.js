(() => {
  const STATE = {
    whitelist: [],   // [{ name: "NeetCode", handle: "neetcode" }, ...]
    enabled: true,
  };

  // Explicit renderer tags we know about. We also climb generically from
  // every <ytd-thumbnail> as a backstop for layouts we don't recognize
  // (e.g. a channel's "featured video" shelf on its Home tab).
  const KNOWN_ITEM_TAGS = new Set([
    "YTD-RICH-ITEM-RENDERER",
    "YTD-VIDEO-RENDERER",
    "YTD-COMPACT-VIDEO-RENDERER",
    "YTD-GRID-VIDEO-RENDERER",
    "YTD-REEL-ITEM-RENDERER",
    "YTD-CHANNEL-FEATURED-CONTENT-RENDERER",
    "YTD-PLAYLIST-VIDEO-RENDERER",
    "YTD-PLAYLIST-PANEL-VIDEO-RENDERER",
    "YTD-RICH-GRID-MEDIA",
  ]);

  const POST_SELECTORS = [
    "ytd-backstage-post-thread-renderer",
    "ytd-post-renderer",
    "ytd-shared-post-renderer",
  ];

  let overlayEl = null;
  let enforceTimer = null;
  let shortsPollTimer = null;
  let lastCheckedUrl = "";
  let lastActiveShortEl = null;

  // ---------- storage ----------

  const SIDEBAR_SELECTORS = [
    "#guide",
    "tp-yt-app-drawer#guide",
    "ytd-mini-guide-renderer",
    "ytd-guide-renderer",
    "ytm-guide-renderer",
    "ytm-app-drawer-view",
  ];

  const GUIDE_BUTTON_SELECTORS = [
    "#guide-button",
    "ytd-topbar-menu-button-renderer#guide-button",
    "tp-yt-paper-icon-button#guide-icon",
    "button[aria-label='Guide']",
    ".mobile-topbar-header-menu-button",
    "ytm-topbar-menu-button-renderer",
  ].join(",");

  function updateSidebarVisibility() {
    document.documentElement.classList.toggle("ytwl-hide-sidebar", STATE.enabled);
    enforceSidebarHidden();
  }

  // JS-level backstop: some of YouTube's layouts reserve width for the
  // sidebar via an attribute on <ytd-app> rather than the sidebar's own
  // display, so hiding the element with CSS alone can leave a collapsed
  // gap behind. This forces both the element and the layout attribute.
  function enforceSidebarHidden() {
    if (!STATE.enabled) return;

    SIDEBAR_SELECTORS.forEach((sel) => {
      document.querySelectorAll(sel).forEach((el) => {
        el.style.setProperty("display", "none", "important");
      });
    });

    const app = document.querySelector("ytd-app");
    if (app && app.hasAttribute("guide-persistent-and-visible")) {
      app.removeAttribute("guide-persistent-and-visible");
    }
  }

  function loadState() {
    chrome.storage.sync.get(["whitelist", "enabled"], (data) => {
      STATE.whitelist = Array.isArray(data.whitelist) ? data.whitelist : [];
      STATE.enabled = data.enabled !== false;
      updateSidebarVisibility();
      checkCurrentVideo();
      processPage();
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (changes.whitelist) STATE.whitelist = changes.whitelist.newValue || [];
    if (changes.enabled) STATE.enabled = changes.enabled.newValue !== false;
    updateSidebarVisibility();
    checkCurrentVideo();
    processPage();
  });

  // Stop the hamburger/menu button from opening the guide at all, rather
  // than only hiding whatever it would open — this is more robust than
  // relying on guessing the exact drawer element every time YouTube tweaks
  // its layout.
  document.addEventListener(
    "click",
    (e) => {
      if (!STATE.enabled) return;
      if (e.target.closest && e.target.closest(GUIDE_BUTTON_SELECTORS)) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    },
    true
  );

  // ---------- helpers ----------

  // Strips everything but letters/digits (and lowercases) so that
  // "Hello Interview", "hello_interview", "@hellointerview" and
  // "hello-interview" are all treated as the same channel. Whitelist
  // matching should be forgiving about cosmetic differences like this —
  // the alternative is silent, confusing mismatches.
  function normalize(str) {
    return (str || "")
      .toString()
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
  }

  function isWatchPage() {
    return location.pathname === "/watch";
  }

  function isShortsPage() {
    return location.pathname.startsWith("/shorts/");
  }

  // `loose: true` uses substring matching instead of exact equality — used
  // only for the shelf-heading fallback below, where the extracted "name"
  // can pick up a little trailing UI text (e.g. "Hello Interview Show all")
  // alongside the real channel name, so exact equality would too easily
  // fail on an otherwise-correct match.
  function matchesWhitelist(info, { loose = false } = {}) {
    if (!info) return false;
    const handle = normalize(info.handle);
    const name = normalize(info.name);
    return STATE.whitelist.some((entry) => {
      const wHandle = normalize(entry.handle);
      const wName = normalize(entry.name);
      if (loose) {
        if (wHandle && handle && (handle.includes(wHandle) || wHandle.includes(handle))) return true;
        if (wName && name && (name.includes(wName) || wName.includes(name))) return true;
        return false;
      }
      if (wHandle && handle && wHandle === handle) return true;
      if (wName && name && wName === name) return true;
      return false;
    });
  }

  function infoFromAnchor(el) {
    if (!el || !el.textContent.trim()) return null;
    const href = el.getAttribute("href") || "";
    const handleMatch = href.match(/\/@([^/?#]+)/);
    const channelIdMatch = href.match(/\/channel\/([^/?#]+)/);
    return {
      name: el.textContent.trim(),
      handle: handleMatch ? handleMatch[1] : "",
      channelId: channelIdMatch ? channelIdMatch[1] : "",
    };
  }

  // Pull channel name + handle from the regular watch page DOM.
  function extractChannelInfo() {
    const linkSelectors = [
      "ytd-watch-metadata ytd-channel-name a",
      "#owner ytd-channel-name a",
      "#above-the-fold ytd-channel-name a",
      "#channel-name a",
    ];
    for (const sel of linkSelectors) {
      const info = infoFromAnchor(document.querySelector(sel));
      if (info) return info;
    }
    // Fallback: same lookups, but able to see into open shadow roots.
    for (const sel of linkSelectors) {
      const info = infoFromAnchor(deepQuerySelector(document.body, sel));
      if (info) return info;
    }
    return null;
  }

  // If we're currently ON a channel's own page (Home/Videos/Shorts/Live/
  // Playlists/Posts/Search tab), individual cards often don't repeat the
  // channel name — so identify the channel from the URL/header instead.
  function getChannelPageInfo() {
    const handleMatch = location.pathname.match(/^\/@([^/]+)/);
    if (handleMatch) return { name: handleMatch[1], handle: handleMatch[1] };

    const cUserMatch = location.pathname.match(/^\/(?:c|user)\/([^/]+)/);
    if (cUserMatch) return { name: cUserMatch[1], handle: cUserMatch[1] };

    const idMatch = location.pathname.match(/^\/channel\/([^/]+)/);
    if (idMatch) {
      const headerSel =
        "ytd-channel-name #text, #channel-header-container #text, yt-dynamic-text-view-model h1 span";
      const headerEl =
        document.querySelector(headerSel) || deepQuerySelector(document.body, headerSel);
      if (headerEl && headerEl.textContent.trim()) {
        return { name: headerEl.textContent.trim(), handle: "", channelId: idMatch[1] };
      }
      return { name: "", handle: "", channelId: idMatch[1] };
    }
    return null;
  }

  // ---------- shorts ----------

  function getActiveShortRenderer() {
    let active = document.querySelector("ytd-reel-video-renderer[is-active]");
    if (active) return active;

    const renderers = document.querySelectorAll("ytd-reel-video-renderer");
    for (const r of renderers) {
      const rect = r.getBoundingClientRect();
      const inView = rect.top < window.innerHeight * 0.5 && rect.bottom > window.innerHeight * 0.5;
      if (inView) return r;
    }
    return null;
  }

  function extractShortsChannelInfo(renderer) {
    if (!renderer) return null;
    const linkSelectors = [
      'a[href^="/@"]',
      'a[href*="/channel/"]',
      "ytd-channel-name a",
      "#channel-name a",
    ];
    for (const sel of linkSelectors) {
      const info = infoFromAnchor(renderer.querySelector(sel));
      if (info) return info;
    }
    // Fallback: same lookups, but able to see into open shadow roots.
    for (const sel of linkSelectors) {
      const info = infoFromAnchor(deepQuerySelector(renderer, sel));
      if (info) return info;
    }
    return null;
  }

  function getShortsPlayerRect() {
    const active = getActiveShortRenderer();
    const target =
      (active && active.querySelector("#player-container")) ||
      active ||
      document.querySelector("#shorts-container");
    return target ? target.getBoundingClientRect() : null;
  }

  // ---------- overlay ----------

  function positionOverlay() {
    if (!overlayEl) return;
    let rect = null;

    if (isShortsPage()) {
      rect = getShortsPlayerRect();
    } else {
      const player = document.querySelector("#movie_player") || document.querySelector("#player");
      if (player) rect = player.getBoundingClientRect();
    }

    if (rect) {
      overlayEl.style.top = `${rect.top + window.scrollY}px`;
      overlayEl.style.left = `${rect.left + window.scrollX}px`;
      overlayEl.style.width = `${rect.width}px`;
      overlayEl.style.height = `${rect.height}px`;
    } else {
      overlayEl.style.top = "0";
      overlayEl.style.left = "0";
      overlayEl.style.width = "100vw";
      overlayEl.style.height = "100vh";
    }
  }

  function showCheckingOverlay() {
    document.documentElement.classList.add("ytwl-checking");
    removeOverlay();
    overlayEl = document.createElement("div");
    overlayEl.className = "ytwl-overlay";
    overlayEl.innerHTML = `<p class="ytwl-spinner">Checking channel…</p>`;
    document.documentElement.appendChild(overlayEl);
    positionOverlay();
  }

  function showBlockedOverlay(channelName) {
    document.documentElement.classList.remove("ytwl-checking");
    document.documentElement.classList.add("ytwl-blocked");
    removeOverlay();
    overlayEl = document.createElement("div");
    overlayEl.className = "ytwl-overlay";
    overlayEl.innerHTML = `
      <h2>🚫 ${isShortsPage() ? "Short" : "Video"} blocked</h2>
      <p>This ${isShortsPage() ? "short" : "video"} is from <span class="ytwl-channel">${escapeHtml(channelName || "an unknown channel")}</span>,
      which isn't on your whitelist.</p>
      <button id="ytwl-back-btn">Go back</button>
    `;
    document.documentElement.appendChild(overlayEl);
    positionOverlay();
    const btn = overlayEl.querySelector("#ytwl-back-btn");
    if (btn) {
      btn.addEventListener("click", () => {
        history.back();
      });
    }
    startEnforcing();
  }

  function removeOverlay() {
    if (overlayEl && overlayEl.parentNode) {
      overlayEl.parentNode.removeChild(overlayEl);
    }
    overlayEl = null;
  }

  function clearBlock() {
    document.documentElement.classList.remove("ytwl-checking");
    document.documentElement.classList.remove("ytwl-blocked");
    removeOverlay();
    stopEnforcing();
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  function startEnforcing() {
    stopEnforcing();
    enforceTimer = setInterval(() => {
      document.querySelectorAll("video").forEach((video) => {
        if (!video.paused) video.pause();
      });
      positionOverlay();
    }, 250);
  }

  function stopEnforcing() {
    if (enforceTimer) {
      clearInterval(enforceTimer);
      enforceTimer = null;
    }
  }

  // ---------- core check (watch page + shorts) ----------

  function checkCurrentVideo(attempt = 0) {
    if (isShortsPage()) {
      checkCurrentShort(attempt);
      startShortsPolling();
      return;
    }
    stopShortsPolling();

    if (!isWatchPage()) {
      clearBlock();
      return;
    }

    if (!STATE.enabled) {
      clearBlock();
      return;
    }

    const info = extractChannelInfo();

    if (!info) {
      if (attempt === 0) showCheckingOverlay();
      if (attempt < 20) {
        setTimeout(() => checkCurrentVideo(attempt + 1), 200);
      } else {
        showBlockedOverlay("this video");
      }
      return;
    }

    const matched = matchesWhitelist(info);
    if (matched) {
      clearBlock();
    } else {
      showBlockedOverlay(info.name);
    }

    // Guard against a race right after SPA navigation (yt-navigate-finish):
    // the owner/channel-name block can still briefly reflect the PREVIOUS
    // video before YouTube's data-binding catches up, so neither an allow
    // nor a block on the very first read is fully trustworthy yet.
    // Re-extract shortly after and flip the decision if the settled DOM
    // disagrees — but only if we're still on the same video, so this
    // doesn't clobber a state the user has since navigated past.
    if (attempt === 0) {
      const urlAtCheck = location.href;
      setTimeout(() => {
        if (location.href !== urlAtCheck || !isWatchPage() || !STATE.enabled) return;
        const recheck = extractChannelInfo();
        if (!recheck) return;
        const recheckMatched = matchesWhitelist(recheck);
        if (recheckMatched && !matched) {
          clearBlock();
        } else if (!recheckMatched && matched) {
          showBlockedOverlay(recheck.name);
        }
      }, 600);
    }
  }

  function checkCurrentShort(attempt = 0) {
    if (!STATE.enabled) {
      clearBlock();
      return;
    }

    const active = getActiveShortRenderer();

    if (!active) {
      if (attempt === 0) showCheckingOverlay();
      if (attempt < 15) {
        setTimeout(() => checkCurrentShort(attempt + 1), 200);
      } else {
        showBlockedOverlay("this short");
      }
      return;
    }

    const info = extractShortsChannelInfo(active);

    if (!info) {
      if (attempt === 0) showCheckingOverlay();
      if (attempt < 15) {
        setTimeout(() => checkCurrentShort(attempt + 1), 200);
      } else {
        showBlockedOverlay("this short");
      }
      return;
    }

    if (matchesWhitelist(info)) {
      clearBlock();
    } else {
      showBlockedOverlay(info.name);
    }
  }

  function startShortsPolling() {
    if (shortsPollTimer) return;
    shortsPollTimer = setInterval(() => {
      if (!isShortsPage()) {
        stopShortsPolling();
        return;
      }
      const active = getActiveShortRenderer();
      if (active !== lastActiveShortEl) {
        lastActiveShortEl = active;
        checkCurrentShort();
      }
    }, 300);
  }

  function stopShortsPolling() {
    if (shortsPollTimer) {
      clearInterval(shortsPollTimer);
      shortsPollTimer = null;
    }
    lastActiveShortEl = null;
  }

  // ---------- feed/card detection ----------

  // Regular DOM methods (querySelector, closest, TreeWalker) cannot see
  // across a Shadow DOM boundary at all — not "find less", but find
  // literally nothing inside it, silently. Some of YouTube's newer
  // components render their content in an (open) shadow root while older
  // ones render in plain light DOM, which is consistent with search
  // results sometimes matching correctly and sometimes not depending on
  // which component happens to render a given card. These helpers walk
  // into any open shadow roots they encounter as a fallback so detection
  // doesn't silently fail on whichever pieces of YouTube's UI use them.
  function deepQuerySelector(root, selector) {
    if (!root) return null;
    if (root.querySelector) {
      const found = root.querySelector(selector);
      if (found) return found;
    }
    const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of all) {
      if (el.shadowRoot) {
        const found = deepQuerySelector(el.shadowRoot, selector);
        if (found) return found;
      }
    }
    return null;
  }

  function deepQuerySelectorAll(root, selector) {
    const results = [];
    if (!root) return results;
    if (root.querySelectorAll) {
      results.push(...root.querySelectorAll(selector));
    }
    const all = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of all) {
      if (el.shadowRoot) {
        results.push(...deepQuerySelectorAll(el.shadowRoot, selector));
      }
    }
    return results;
  }

  function deepCollectText(root, skipSelector, maxLen) {
    let combined = "";
    function walk(node) {
      if (combined.length >= maxLen) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = node.textContent.trim();
        if (t) combined += (combined ? " " : "") + t;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (skipSelector && node.matches && node.matches(skipSelector)) return;
      if (node.shadowRoot) {
        Array.from(node.shadowRoot.childNodes).forEach(walk);
      }
      Array.from(node.childNodes).forEach(walk);
    }
    walk(root);
    return combined;
  }

  // Returns info from the first matching anchor that actually has text —
  // NOT just the first matching anchor. A comma-separated selector only
  // returns a single overall-first match in document order, and on channel
  // search-result cards that first match is the avatar link (wraps only an
  // <img>, no text), which would otherwise wrongly short-circuit past the
  // real name-bearing link (e.g. #main-link) later in the same card.
  function firstAnchorInfo(elements) {
    for (const el of elements) {
      const info = infoFromAnchor(el);
      if (info) return info;
    }
    return null;
  }

  function extractItemChannelInfo(item) {
    const sel =
      'ytd-channel-name a, #channel-name a, .ytd-channel-name a, a[href^="/@"], a[href*="/channel/"]';
    const shallow = firstAnchorInfo(item.querySelectorAll(sel));
    if (shallow) return shallow;
    // Fallback: the same lookup, but able to see into open shadow roots.
    const deep = firstAnchorInfo(deepQuerySelectorAll(item, sel));
    if (deep) return deep;

    // Newer "lockup" cards (yt-lockup-view-model — increasingly used for
    // sidebar/related-video cards) render the channel name as plain,
    // unlinked text with no anchor at all, so none of the above can ever
    // match. The one remaining signal is the avatar's
    // aria-label="Go to channel X", which (conveniently) also appears on
    // legacy cards' channel-thumbnail link, so this doubles as a general
    // backstop rather than a lockup-only special case.
    const goToChannelSel = '[aria-label^="Go to channel "]';
    return (
      infoFromGoToChannelEl(item.querySelector(goToChannelSel)) ||
      infoFromGoToChannelEl(deepQuerySelectorAll(item, goToChannelSel)[0])
    );
  }

  function infoFromGoToChannelEl(el) {
    if (!el) return null;
    const label = el.getAttribute("aria-label") || "";
    const match = label.match(/^Go to channel (.+)$/);
    if (!match) return null;
    const name = match[1].trim();
    if (!name) return null;
    const href = el.getAttribute("href") || "";
    const handleMatch = href.match(/\/@([^/?#]+)/);
    const channelIdMatch = href.match(/\/channel\/([^/?#]+)/);
    return {
      name,
      handle: handleMatch ? handleMatch[1] : "",
      channelId: channelIdMatch ? channelIdMatch[1] : "",
    };
  }

  // Climb from a seed element (a thumbnail, or a link to a video/short/
  // channel) up to the nearest recognizable "card" boundary. YouTube
  // periodically renames its internal components (legacy ytd-* renderers vs.
  // newer *-view-model elements), but a card is still, structurally, one of
  // several repeated siblings in a shelf/grid — so if we don't recognize the
  // tag by name, we instead climb until we find an ancestor whose tag repeats
  // among its own siblings, which is a much more redesign-resistant signal.
  function climbToCardRoot(el) {
    let cur = el;
    let hops = 0;
    while (cur && cur !== document.body && hops < 12) {
      if (KNOWN_ITEM_TAGS.has(cur.tagName)) return cur;
      const parent = cur.parentElement;
      if (parent) {
        const sameTagSiblings = Array.from(parent.children).filter(
          (c) => c.tagName === cur.tagName
        );
        if (sameTagSiblings.length > 1) return cur;
      }
      cur = parent;
      hops++;
    }
    let fallback = el;
    for (let i = 0; i < 4 && fallback.parentElement; i++) {
      fallback = fallback.parentElement;
    }
    return fallback;
  }

  function collectItemRoots() {
    const roots = new Set();

    // Known legacy renderer tags.
    document
      .querySelectorAll(Array.from(KNOWN_ITEM_TAGS).join(",").toLowerCase())
      .forEach((el) => roots.add(el));

    // Thumbnail-based seeds (legacy + newer "view model" components).
    document.querySelectorAll("ytd-thumbnail, yt-thumbnail-view-model").forEach((thumb) => {
      const root = climbToCardRoot(thumb);
      if (root && root !== document.body) roots.add(root);
    });

    // Link-based seeds: the most stable signal of all, since the actual
    // navigable URL scheme doesn't change even when wrapper components do.
    document
      .querySelectorAll('a[href^="/watch?v="], a[href^="/shorts/"]')
      .forEach((link) => {
        const root = climbToCardRoot(link);
        if (root && root !== document.body) roots.add(root);
      });

    // Channel search-result cards (not a video, but still worth treating
    // consistently rather than leaving them fully visible).
    document
      .querySelectorAll("ytd-channel-renderer, yt-lockup-view-model")
      .forEach((el) => roots.add(el));

    // Drop nested roots. A card that lives inside another card in this set
    // (e.g. the chapter list inside a video's own expandable "chapters"
    // panel, whose links also match the `a[href^="/watch?v="]` seed above)
    // is UI chrome belonging to that outer video, not a sibling item — so
    // it shouldn't be independently matched/dimmed against the whitelist.
    const rootArray = Array.from(roots);
    rootArray.forEach((root) => {
      if (rootArray.some((other) => other !== root && other.contains(root))) {
        roots.delete(root);
      }
    });

    return roots;
  }

  // Kill any hover-preview <video>/player that YouTube injects into a
  // non-whitelisted card, and stop it from starting again.
  function suppressPreview(item) {
    if (item.__ytwlGuarded) return;
    item.__ytwlGuarded = true;

    const killPreview = () => {
      item.querySelectorAll("video").forEach(killVideoElement);
    };

    ["mouseenter", "mouseover", "focus"].forEach((evt) => {
      item.addEventListener(
        evt,
        () => {
          if (item.classList.contains("ytwl-dim")) {
            killPreview();
          }
        },
        true // capture phase — run before YouTube's own listeners
      );
    });
  }

  function killVideoElement(v) {
    try {
      v.pause();
      v.removeAttribute("src");
      v.load();
    } catch (e) {
      /* ignore */
    }
  }

  // A video element belongs to the "real" player (the one governed by
  // checkCurrentVideo/checkCurrentShort, which handle blocking it via the
  // overlay) if it's inside the watch page's player or inside ANY shorts
  // reel renderer (active or preloaded neighbor — stripping a preloaded
  // one's src would break legitimate swiping between whitelisted shorts).
  // Everything else is a feed/shelf/hover preview and is fair game.
  function isRealPlayerVideo(videoEl) {
    return !!(videoEl.closest("#movie_player") || videoEl.closest("ytd-reel-video-renderer"));
  }

  // Global backstop: catches preview videos regardless of which container
  // or component YouTube injects them into — this matters because some
  // layouts (e.g. the Shorts shelf on search results) insert the preview
  // outside the card element we identified, where a per-item observer
  // would never see it.
  function guardNewVideo(videoEl) {
    if (!STATE.enabled) return;
    if (isRealPlayerVideo(videoEl)) return;

    const card = climbToCardRoot(videoEl);
    const { matched } = resolveItemMatch(card, getChannelPageInfo());
    if (matched) return;

    killVideoElement(videoEl);
  }

  const videoGuardObserver = new MutationObserver((mutations) => {
    if (!STATE.enabled) return;
    for (const m of mutations) {
      m.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;
        if (node.tagName === "VIDEO") guardNewVideo(node);
        if (node.querySelectorAll) {
          node.querySelectorAll("video").forEach(guardNewVideo);
        }
      });
    }
  });

  const ITEM_TAGS_SELECTOR = Array.from(KNOWN_ITEM_TAGS).join(",").toLowerCase();

  // Some search-result shelves (e.g. "Latest from <Channel>") group several
  // of one channel's videos under a heading, and the individual cards don't
  // repeat the channel name/link since it's implied by that heading. Since
  // this isn't a channel page either (it's /results, so getChannelPageInfo()
  // returns null), read the shelf's own heading text as a last resort.
  //
  // The heading is often split across multiple DOM nodes (e.g. the channel
  // name styled separately from "Latest from"), so we assemble text nodes
  // in order rather than checking one node at a time. We skip any text that
  // lives inside an individual video card, so this only ever sees the
  // shelf's own header chrome — never the (much larger, and unrelated)
  // text of the videos it contains.
  const shelfHeadingCache = new WeakMap();

  function getShelfHeadingInfo(item) {
    const shelf = item.closest(
      "ytd-shelf-renderer, ytd-reel-shelf-renderer, ytd-rich-shelf-renderer, ytd-horizontal-card-list-renderer"
    );
    if (!shelf) return null;

    if (shelfHeadingCache.has(shelf)) return shelfHeadingCache.get(shelf);

    // Plain TreeWalker cannot see into shadow roots, so use the
    // shadow-aware collector — this is very likely why the heading text
    // wasn't being found on some shelves even though it visibly exists.
    const combined = deepCollectText(shelf, ITEM_TAGS_SELECTOR, 300);

    const match = combined.match(/^(?:latest from|more from|from|videos from)\s+(.+)$/i);
    const result = match ? { name: match[1].trim(), handle: "" } : null;

    shelfHeadingCache.set(shelf, result);
    return result;
  }

  // Checks every available signal for a card's channel — its own link,
  // "whose channel page is this", then a shelf heading — and returns a
  // definite match decision rather than an info object to be re-checked
  // later. This matters because the shelf-heading signal is matched loosely
  // (substring, not exact equality — see matchesWhitelist), so re-checking
  // it with strict equality downstream would silently undo the match.
  function resolveItemMatch(item, pageChannel) {
    // If the card carries its own explicit channel info, that's authoritative
    // — trust it even when it DOESN'T match, rather than falling through to
    // pageChannel. Otherwise a card for some other (non-whitelisted) channel
    // would get waved through just because it happens to sit on a page/video
    // whose own channel is whitelisted (e.g. another channel's video in the
    // "up next" sidebar while a whitelisted video is playing).
    const direct = extractItemChannelInfo(item);
    if (direct) return { info: direct, matched: matchesWhitelist(direct) };

    if (pageChannel && matchesWhitelist(pageChannel)) return { info: pageChannel, matched: true };

    const shelfInfo = getShelfHeadingInfo(item);
    if (shelfInfo && matchesWhitelist(shelfInfo, { loose: true })) {
      return { info: shelfInfo, matched: true };
    }

    // Nothing matched — still return whichever info we found, purely so
    // blocked-state messaging elsewhere can show a channel name.
    return { info: pageChannel || shelfInfo || null, matched: false };
  }

  function processVideoItems() {
    const guardOn = STATE.enabled;

    if (!guardOn) {
      document.querySelectorAll(".ytwl-dim").forEach((el) => el.classList.remove("ytwl-dim"));
      return;
    }

    // On a watch page, sidebar/related-video cards for the SAME channel as
    // the video currently playing often omit their own channel byline
    // (YouTube treats it as implied), so fall back to the playing video's
    // own channel — same idea as getChannelPageInfo() does for channel pages.
    const pageChannel = getChannelPageInfo() || (isWatchPage() ? extractChannelInfo() : null);

    collectItemRoots().forEach((item) => {
      if (!item || item === document.body) return;
      suppressPreview(item);

      const { matched } = resolveItemMatch(item, pageChannel);

      if (matched) {
        item.classList.remove("ytwl-dim");
      } else {
        item.classList.add("ytwl-dim");
      }
    });
  }

  // ---------- community posts: dim for non-whitelisted channels ----------

  function extractPostAuthorInfo(post) {
    const selectors = ["#author-text a", 'a[href^="/@"]', 'a[href*="/channel/"]'];
    for (const sel of selectors) {
      const info = infoFromAnchor(post.querySelector(sel));
      if (info) return info;
    }
    return null;
  }

  function processPosts() {
    const guardOn = STATE.enabled;
    if (!guardOn) {
      document
        .querySelectorAll(POST_SELECTORS.map((s) => `${s}.ytwl-dim`).join(","))
        .forEach((el) => el.classList.remove("ytwl-dim"));
      return;
    }

    const pageChannel = getChannelPageInfo();

    document.querySelectorAll(POST_SELECTORS.join(",")).forEach((post) => {
      const info = extractPostAuthorInfo(post) || pageChannel;
      if (info && matchesWhitelist(info)) {
        post.classList.remove("ytwl-dim");
        return;
      }
      // Dim rather than remove: removing collapses the feed's height and
      // keeps YouTube's infinite-scroll loader sentinel in view, which makes
      // it fetch endlessly (each new batch gets removed too) — visible as a
      // wall of spinners that never resolves. Dimming keeps the post's
      // layout space intact so the scroll loader is satisfied normally.
      post.classList.add("ytwl-dim");
    });
  }

  function processPage() {
    enforceSidebarHidden();
    processVideoItems();
    processPosts();
    document.querySelectorAll("video").forEach(guardNewVideo);
  }

  // ---------- navigation hooks ----------

  function onNavigate() {
    const url = location.href;
    if (url === lastCheckedUrl) return;
    lastCheckedUrl = url;
    if (isWatchPage() || isShortsPage()) {
      showCheckingOverlay();
    } else {
      clearBlock();
    }
    checkCurrentVideo();
    processPage();
  }

  document.addEventListener("yt-navigate-start", () => {
    if (location.pathname === "/watch" || location.pathname.startsWith("/shorts/")) {
      showCheckingOverlay();
    }
  });
  document.addEventListener("yt-navigate-finish", onNavigate);
  document.addEventListener("yt-page-data-updated", () => {
    checkCurrentVideo();
    processPage();
  });

  let processScheduled = false;
  function scheduleProcessPage() {
    if (processScheduled) return;
    processScheduled = true;
    setTimeout(() => {
      processScheduled = false;
      processPage();
    }, 250);
  }

  const feedObserver = new MutationObserver(() => {
    scheduleProcessPage();
  });

  function initObservers() {
    if (document.body) {
      feedObserver.observe(document.body, { childList: true, subtree: true });
      videoGuardObserver.observe(document.body, { childList: true, subtree: true });
    } else {
      setTimeout(initObservers, 50);
    }
  }
  initObservers();

  window.addEventListener("resize", positionOverlay);
  window.addEventListener("scroll", positionOverlay, true);

  document.addEventListener("DOMContentLoaded", () => {
    loadState();
  });

  if (document.readyState !== "loading") {
    loadState();
  }
})();
