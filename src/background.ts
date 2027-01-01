// Background event page — the hub for the two things a content script can't do
// on its own: fetch image bytes with the extension's own host access (the page's
// origin and CORS block that in the content script), and relay a message from
// one frame of a tab to the others. The fetch contract + logic live in
// ./messages; this file just wires them onto the runtime.
import { FETCH_PORT, isFetchGifRequest, isPickEndedRequest, streamFetchGif } from "./messages";
import type { ExitPickRequest, FetchGifEvent } from "./messages";

// Register at the top level so Firefox's MV3 event page re-registers the
// listener every time it wakes. Non-matching messages return undefined so other
// listeners can handle them.
browser.runtime.onMessage.addListener((message, sender) => {
  // One frame resolved a pick. Frames can't message each other, so relay it back
  // out to every frame of the sending tab and the rest drop out of pick mode.
  if (isPickEndedRequest(message)) broadcastExitPick(sender.tab?.id);
  return undefined;
});

/**
 * How often to show the browser that a fetch is still going. Both browsers stop
 * a background that has been idle for 30 s, and neither counts an open port, or
 * a fetch waiting for data, as activity, so a slow download would be cut off. An
 * extension API call resets that timer in both. Posting on the port wouldn't be
 * enough: Firefox counts only the messages the background receives, not those it
 * sends.
 *
 * Well inside the 30 s, and long enough that most fetches finish without one.
 */
const KEEP_ALIVE_MS = 10_000;

// One port per image fetch. A port rather than a `sendMessage` reply because the
// bytes arrive in chunks (see ./messages) and because disconnecting it — which
// is what the loading toast's ✕ does — aborts the download for real instead of
// leaving it running with nobody listening.
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== FETCH_PORT) return;
  const cancel = new AbortController();
  port.onDisconnect.addListener(() => cancel.abort());
  // Post-disconnect sends throw; the transfer is over either way.
  const post = (event: FetchGifEvent) => {
    try {
      port.postMessage(event);
    } catch {
      cancel.abort();
    }
  };
  let started = false;
  port.onMessage.addListener((message) => {
    if (started || !isFetchGifRequest(message)) return; // one fetch per port
    started = true;
    // Runs only as long as the fetch, which gives up by itself when no data
    // comes, so a dead server can't keep the background alive for good.
    const keepAlive = setInterval(() => {
      // Any call would do; this one needs no permission and changes nothing.
      void browser.runtime.getPlatformInfo().catch(() => {});
    }, KEEP_ALIVE_MS);
    void streamFetchGif(message.url, post, { page: port.sender, signal: cancel.signal }).finally(
      () => clearInterval(keepAlive),
    );
  });
});

function broadcastExitPick(tabId: number | undefined): void {
  if (tabId == null) return;
  const message: ExitPickRequest = { type: "EXIT_PICK" };
  // Reaches every frame (no frameId), the sender included — leaving pick mode is
  // idempotent, so the echo costs nothing. Rejections just mean a frame went away
  // mid-pick.
  void browser.tabs.sendMessage(tabId, message).catch(() => {});
}
