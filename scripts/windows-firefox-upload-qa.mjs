import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

export async function firefoxQa() {
  const socket = new WebSocket("ws://127.0.0.1:9256/session");
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("The Firefox QA loopback session is unavailable.")), { once: true });
  });
  let next = 0;
  const pending = new Map();
  let fileDialog = null;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === "input.fileDialogOpened") fileDialog = message.params;
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.type === "error") request.reject(new Error("Firefox QA command " + request.method + ": " + message.error));
    else request.resolve(message.result);
  });
  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The Firefox QA command did not respond: " + method));
      }, 25_000);
      pending.set(id, { timer, method, resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  const { capabilities } = await send("session.new", { capabilities: {} });
  assert.equal(capabilities.browserName, "firefox");
  const { contexts } = await send("browsingContext.getTree", { maxDepth: 0 });
  const tab = contexts.find(entry => /^https:\/\/drive\.google\.com\//.test(entry.url));
  assert(tab, "Sign in to the designated account in the isolated Firefox window and open Google Drive.");
  const context = tab.context;
  await send("session.subscribe", { events: ["input.fileDialogOpened"], contexts: [context] });
  async function evaluate(expression) {
    const reply = await send("script.evaluate", { expression, target: { context }, awaitPromise: true });
    if (reply.type !== "success") throw new Error("Firefox could not inspect the upload controls.");
    return reply.result.value;
  }
  async function waitFor(check, message, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    do {
      const value = await check();
      if (value) return value;
      await delay(350);
    } while (Date.now() < deadline);
    throw new Error(message);
  }
  async function click(selector, label) {
    await waitFor(() => evaluate(`(() => {
      const matches = new RegExp(${JSON.stringify(label)}, "i");
      for (const node of document.querySelectorAll(${JSON.stringify(selector)})) {
        if (![node.getAttribute("aria-label"), node.textContent?.trim()].some(value => value && matches.test(value))) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || getComputedStyle(node).visibility !== "visible") continue;
        node.focus();
        if (document.activeElement === node || node.contains(document.activeElement)) return true;
      }
    })()`), "The upload menu control could not be focused in the Firefox QA tab.");
    await send("input.performActions", { context, actions: [{
      type: "key", id: "qa-keyboard",
      actions: [{ type: "keyDown", value: "\uE007" }, { type: "keyUp", value: "\uE007" }],
    }] });
  }

  return {
    version: capabilities.browserVersion,
    async prepare(folder, name, paths) {
      assert.match(folder, /^[a-zA-Z0-9_-]{8,128}$/);
      assert.match(name, /^upload-qa-[a-f0-9]+-[a-z0-9-]+$/);
      fileDialog = null;
      await send("browsingContext.activate", { context });
      await send("browsingContext.navigate", { context, url: "https://drive.google.com/drive/folders/" + folder, wait: "interactive" });
      await waitFor(() => evaluate(`document.title.includes(${JSON.stringify(name)})`),
        "The Firefox account could not open its benchmark folder.");
      await click("button,[role=button]", "^(New|Baru)$");
      await click("[role=menuitem]", "^(File upload|Upload file|Unggah file)(?:\\s|Alt|$)");
      const dialog = await waitFor(() => fileDialog, "Firefox did not report opening the file upload picker.");
      assert(dialog.element?.sharedId && dialog.context === context && (paths.length === 1 || dialog.multiple),
        "The Firefox picker did not accept the requested fixture selection.");

      return async () => {
        const startedAt = Date.now();
        const started = performance.now();
        await send("input.setFiles", { context, element: dialog.element, files: paths });
        await waitFor(() => evaluate(`(() => {
          const visible = document.body.innerText.split(/\\r?\\n/).map(line => line.trim());
          return visible.some(line => /^(\\d+ uploads? complete(?:d)?|uploads? complete(?:d)?|\\d+ upload selesai|upload selesai|\\d+ unggahan selesai|unggahan selesai)[.!]?$/i.test(line));
        })()`), "Google Drive Web did not show a recognized upload-complete status in Firefox.", 900_000);
        return { elapsedSeconds: (performance.now() - started) / 1000, startedAt, retries: null };
      };
    },
    async close() {
      await send("session.end").catch(() => {});
      socket.close();
    },
  };
}
