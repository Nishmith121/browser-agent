import type { ExecuteMsg } from "../shared/protocol";
import type { Msg } from "../shared/types";
import { executeAction } from "./execute";
import { boxesForRanges, snapshot } from "./snapshot";

/** Resolves when nothing on the page has changed for `still` ms: single-page apps load content after the click. */
function quiet(still = 250, max = 2500): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(limit);
      watch.disconnect();
      resolve();
    };
    let timer = setTimeout(finish, still);
    const limit = setTimeout(finish, max); // animated pages never stop
    const watch = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(finish, still);
    });
    watch.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
}

// The page may get this script twice (manifest match and background injection); only the first copy answers.
const w = window as unknown as { __privasightContent?: boolean };
if (!w.__privasightContent) {
  w.__privasightContent = true;
  chrome.runtime.onMessage.addListener((msg: Msg | ExecuteMsg | { type: "ping" }, _sender, sendResponse) => {
    if (msg.type === "quiet") {
      void quiet().then(() => sendResponse({ ok: true }));
      return true; // async response
    }
    if (msg.type === "ping") sendResponse({ ok: true });
    else if (msg.type === "snapshot") sendResponse(snapshot());
    else if (msg.type === "boxes") sendResponse(boxesForRanges(msg.items));
    else if (msg.type === "execute") {
      void executeAction(msg.action).then(sendResponse);
      return true; // async response
    }
    return false;
  });
}
