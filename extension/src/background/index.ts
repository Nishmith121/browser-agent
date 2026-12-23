import { WATCHDOG, agentStatus, isRunning, replyToAgent, resumeInterrupted, runTask, stopTask } from "./agent";
import { syncContentScripts } from "./capture";
import { warmUp } from "./ml";
import { getSettings } from "../shared/settings";
import { observe } from "./observe";
import { resetMap } from "./session";

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Load the on-device models in the background so the first step does not pay for it.
void warmUp().catch((e) => console.warn("[ml] warm-up failed", e));

// Settings changes take effect at once (origins, server URL, limits are read when a task starts).
void syncContentScripts().catch((e) => console.warn("[settings] content script sync failed", e));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.settings) void syncContentScripts().catch((e) => console.warn("[settings] content script sync failed", e));
});
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === WATCHDOG) void resumeInterrupted().catch((e) => console.warn("[agent] resume failed", e));
});
// If the previous worker was killed in the middle of a task, continue it.
void resumeInterrupted().catch((e) => console.warn("[agent] resume failed", e));

/** Is the agent server up, and does it have its model? Carries no page data. */
async function serverHealth(): Promise<{ up: boolean; model?: string; modelReady?: boolean }> {
  try {
    const r = await fetch(`${(await getSettings()).serverUrl}/health`, { signal: AbortSignal.timeout(7000) });
    const h = await r.json();
    return { up: r.ok, model: h.model, modelReady: h.model_reachable === true && h.model_installed !== false };
  } catch {
    return { up: false };
  }
}

type PanelMsg =
  | { type: "capture"; tabId?: number }
  | { type: "agent:start"; task: string; tabId?: number }
  | { type: "agent:stop" }
  | { type: "agent:reply"; answer: string }
  | { type: "agent:status" }
  | { type: "server:health" };

chrome.runtime.onMessage.addListener((msg: PanelMsg, _sender, sendResponse) => {
  if (msg.type === "capture") {
    // A manual capture is its own session and starts with a fresh placeholder map, so it must not run during a task:
    // the task's placeholders would be lost.
    agentStatus().then((s) => {
      if (s.running || s.waiting) throw new Error("A task is using the page. Stop it first; the Privacy view shows each of its steps.");
      return resetMap();
    }).then(() => observe(msg.tabId)).then(
      (result) => sendResponse({ ok: true, result }),
      (e) => sendResponse({ ok: false, error: String(e instanceof Error ? e.message : e) }),
    );
    return true; // async response
  }
  if (msg.type === "agent:start") {
    if (isRunning()) sendResponse({ ok: false, error: "a task is already running" });
    else {
      void runTask(msg.task, msg.tabId); // progress arrives as agent:* events
      sendResponse({ ok: true });
    }
    return false;
  }
  if (msg.type === "agent:stop") {
    stopTask();
    sendResponse({ ok: true });
  }
  if (msg.type === "agent:reply") {
    replyToAgent(msg.answer).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
  if (msg.type === "server:health") {
    serverHealth().then(sendResponse);
    return true;
  }
  if (msg.type === "agent:status") {
    agentStatus().then(sendResponse, () => sendResponse({ running: false }));
    return true;
  }
  return false;
});
