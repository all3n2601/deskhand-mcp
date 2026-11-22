// Classic-script dependency-injected core. background.js imports this file;
// it owns no tabs or browser connections itself and never closes/navigates UI.
(function installDraftPreservation(global) {
  "use strict";
  const PREFIX = "preservedTab:";
  const validateTabId = (tabId) => {
    if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("tabId must be a nonnegative integer");
  };
  const markerKey = (tabId) => { validateTabId(tabId); return PREFIX + tabId; };

  function safeResumeMetadata(tab) {
    let resumeUrl = null;
    let resumeUrlRedacted = false;
    try {
      const url = new URL(tab.url || "");
      if (["http:", "https:"].includes(url.protocol)) {
        resumeUrlRedacted = !!(url.username || url.password || url.search || url.hash);
        url.username = ""; url.password = ""; url.search = ""; url.hash = "";
        resumeUrl = url.href;
      } else resumeUrlRedacted = !!tab.url;
    } catch { resumeUrlRedacted = !!tab.url; }
    return {
      resumeUrl, resumeUrlRedacted,
      windowId: Number.isSafeInteger(tab.windowId) ? tab.windowId : null,
      pageMayHaveChanged: tab.status === "loading" || !!tab.pendingUrl,
    };
  }

  function create(deps) {
    const {
      chrome, assertOwned, clientState, forgetTab, persistOwnedState,
      agentInputAt, hideCursor, detachTab, unmarkTab,
      now = () => Date.now(),
      newId = () => global.crypto.randomUUID(),
    } = deps;
    if (!chrome?.storage?.session || !chrome?.tabs?.get) throw new Error("draft preservation requires session storage and tab metadata");
    for (const [name, fn] of Object.entries({assertOwned, clientState, forgetTab, persistOwnedState})) {
      if (typeof fn !== "function") throw new Error("missing draft-preservation dependency: " + name);
    }

    // Missing is distinct from unreadable/corrupt. Cleanup/restore must propagate
    // failures, leaving a possibly preserved tab open rather than closing it.
    async function readMarker(tabId) {
      const key = markerKey(tabId);
      const stored = await chrome.storage.session.get(key);
      if (!stored || typeof stored !== "object") throw new Error("preservation marker storage could not be read");
      if (!Object.prototype.hasOwnProperty.call(stored, key)) return null;
      const marker = stored[key];
      if (!marker || marker.version !== 1 || marker.tabId !== tabId ||
          typeof marker.preservationId !== "string" || !marker.preservationId ||
          typeof marker.fromClient !== "string" || !marker.fromClient ||
          !Number.isFinite(marker.createdAt)) {
        throw new Error("preservation marker is invalid; leave this tab open");
      }
      return marker;
    }

    async function preserve(clientId, tabId) {
      validateTabId(tabId);
      if (typeof clientId !== "string" || !clientId) throw new Error("clientId is required");
      assertOwned(clientId, tabId);
      const original = await chrome.tabs.get(tabId);
      assertOwned(clientId, tabId);
      const state = clientState(clientId);
      if (!state.tabs.has(tabId)) throw new Error("tab is no longer owned by this session");
      const wasAdopted = state.adopted.has(tabId);
      const expectedGroupId = state.groupId;
      const metadata = safeResumeMetadata(original);
      const marker = {
        version: 1, tabId, preservationId: newId(), createdAt: now(),
        fromClient: clientId, ...metadata,
      };
      if (typeof marker.preservationId !== "string" || !marker.preservationId) throw new Error("could not allocate preservation ID");
      // Independent keys avoid whole-map races among concurrent session writes.
      await chrome.storage.session.set({[markerKey(tabId)]: marker});
      const persisted = await readMarker(tabId);
      if (persisted?.preservationId !== marker.preservationId) throw new Error("preservation marker was not retained; ownership not released");
      const warnings = [];
      const base = {
        status: "preserved", tabId, disposition: "released_to_user", ...metadata,
        adoptedBeforePreserve: wasAdopted, ownershipReleased: false,
        durabilityVerified: true, pageDraftSaved: "unverified", cleanupWarnings: warnings,
      };
      try { assertOwned(clientId, tabId); }
      catch {
        return {...base, status:"preservation_unverified", disposition:"unchanged",
          cleanupWarnings:["Ownership changed while preservation was recorded; no other session was modified. Inspect before retrying."]};
      }
      const cleanup = async (label, fn) => {
        // Cleanup while ownership is retained: detachTab relies on attached
        // bookkeeping, and a peer cannot adopt before our badge is removed.
        assertOwned(clientId, tabId);
        if (typeof fn !== "function") { warnings.push(label + " cleanup is unavailable."); return; }
        try { if (await fn(tabId) === false) warnings.push(label + " cleanup could not be verified."); }
        catch { warnings.push(label + " cleanup failed; tab preservation remains recorded."); }
      };
      try {
        await cleanup("Cursor", hideCursor);
        await cleanup("Debugger", detachTab);
        await cleanup("Indicators", unmarkTab);
        if (!wasAdopted && expectedGroupId !== null && expectedGroupId !== undefined) {
          try {
            const current = await chrome.tabs.get(tabId);
            assertOwned(clientId, tabId);
            if (current.groupId === expectedGroupId) await chrome.tabs.ungroup(tabId);
          } catch { warnings.push("Agent-group removal could not be verified."); }
        }
        assertOwned(clientId, tabId);
      } catch {
        return {...base, status:"preservation_unverified", disposition:"unchanged",
          cleanupWarnings:[...warnings,"Ownership changed during cleanup; no further action taken. Inspect before retrying."]};
      }
      // No await between final owner check and removal. Same-client operations
      // must also be serialized by the caller's existing session command queue.
      forgetTab(clientId, tabId);
      agentInputAt?.delete(tabId);
      base.ownershipReleased = true;
      if (state.tabs.size === 0) state.groupId = null;
      try { await persistOwnedState(); }
      catch { warnings.push("Normal ownership persistence failed; durable preservation marker remains authoritative."); }
      try {
        const current = await chrome.tabs.get(tabId);
        return {...base, ...safeResumeMetadata(current),
          pageMayHaveChanged: metadata.pageMayHaveChanged || current.url !== original.url || current.status === "loading" || !!current.pendingUrl};
      } catch {
        // tabs.get rejecting alone cannot distinguish a closed tab from a
        // transient browser transport failure. A query confirms disappearance.
        try {
          if (typeof chrome.tabs.query === "function") {
            const tabs = await chrome.tabs.query({});
            if (Array.isArray(tabs) && !tabs.some(tab => tab.id === tabId)) {
              return {...base, status:"tab_gone", disposition:"not_open", pageMayHaveChanged:true};
            }
          }
        } catch {}
        return {...base, status:"preservation_unverified", pageMayHaveChanged:true,
          cleanupWarnings:[...warnings,"Tab existence could not be verified after release; inspect before recreating or retrying."]};
      }
    }
    return Object.freeze({preserve, readMarker});
  }
  global.DeskhandDraftPreservation = Object.freeze({create, markerKey, safeResumeMetadata});
})(globalThis);
