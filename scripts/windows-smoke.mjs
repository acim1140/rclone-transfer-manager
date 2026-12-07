import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const root = resolve(process.argv.slice(2).find(argument => !argument.startsWith("--")) || "src-tauri/target/qa-user");
const config = join(root, "isolated.conf");
const profile = join(root, "state");
const first = join(root, "remote-a");
const second = join(root, "remote-b");
const downloads = join(root, "downloads");
if (process.argv.includes("--prepare")) {
  if (!root.startsWith(resolve("src-tauri/target") + "\\") || /[\r\n]/.test(root)) {
    throw new Error("Use a dedicated smoke test directory under src-tauri/target.");
  }
  await mkdir(join(first, "docs"), { recursive: true });
  await mkdir(profile, { recursive: true });
  await mkdir(second, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await writeFile(config, [
    "[fixture-a]", "type = alias", "remote = " + first,
    "[fixture-b]", "type = alias", "remote = " + second,
    "[fixture-drive-options]", "type = drive", "scope = drive",
    "[fixture-offline]", "type = webdav", "url = http://127.0.0.1:1/", "vendor = other", "",
  ].join("\n"), { flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
  await writeFile(join(profile, "settings.json"), JSON.stringify({ configPath: config, language: "en" }),
    { flag: "wx" }).catch(error => { if (error.code !== "EEXIST") throw error; });
  await writeFile(join(first, "docs", "readme.txt"), "AlirDrive smoke test");
  await writeFile(join(second, "second.txt"), "Fixture B");
  await writeFile(join(root, "upload.txt"), "Local upload fixture");
  await writeFile(join(root, "slow.bin"), Buffer.alloc(1_048_576));
  console.log("Prepared isolated fixture at " + root);
  process.exit(0);
}
const port = Number(process.env.RTM_SMOKE_PORT || 9237);
const origin = "http://127.0.0.1:" + port;
const waitForDevTools = async () => {
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      const pages = await (await fetch(origin + "/json/list")).json();
      const page = pages.find(target => target.type === "page" && target.url.startsWith("http://127.0.0.1:1420/"));
      if (page?.webSocketDebuggerUrl) return page;
    } catch {}
    await setTimeout(500);
  }
  throw new Error("WebView2 did not open its loopback DevTools endpoint.");
};
const page = await waitForDevTools();
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", reject, { once: true });
});
let next = 0;
const requests = new Map();
const runtimeErrors = [];
socket.addEventListener("message", ({ data }) => {
  const message = JSON.parse(data);
  if (message.method === "Runtime.exceptionThrown") runtimeErrors.push(message.params.exceptionDetails.text);
  if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
    runtimeErrors.push([message.params.entry.text, message.params.entry.url].filter(Boolean).join(" "));
  }
  if (!message.id || !requests.has(message.id)) return;
  const { resolve, reject, timer } = requests.get(message.id);
  clearTimeout(timer);
  requests.delete(message.id);
  if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
});
function cdp(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++next;
    const timer = globalThis.setTimeout(() => {
      requests.delete(id);
      reject(new Error("DevTools timed out: " + method));
    }, 45_000);
    requests.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const reply = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
  if (reply.exceptionDetails) {
    throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
  }
  return reply.result.value;
}
const quote = JSON.stringify;
async function call(name, args = {}) {
  const response = await evaluate("window.__TAURI_INTERNALS__.invoke(" + quote(name) + ", " + quote(args)
    + ").then(value => ({ ok: true, value }), error => ({ ok: false, error: String(error) }))");
  if (!response.ok) throw new Error(response.error);
  return response.value;
}
async function until(condition, label, timeout = 15_000) {
  const started = Date.now();
  do {
    const value = await condition();
    if (value) return value;
    await setTimeout(150);
  } while (Date.now() - started < timeout);
  throw new Error("Timed out: " + label);
}
const text = () => evaluate("document.body?.innerText ?? ''");
const contains = (value, timeout) => until(async () => (await text()).includes(value), value, timeout);
function click(selector) {
  return evaluate("(() => { const button = document.querySelector(" + quote(selector) + "); if (!button || button.disabled) throw new Error('Unavailable control: ' + " + quote(selector) + "); button.click(); })()");
}
function clickText(selector, word) {
  return evaluate("(() => { const button = [...document.querySelectorAll(" + quote(selector) + ")].find(node => node.textContent.trim() === " + quote(word) + "); if (!button || button.disabled) throw new Error('Unavailable text control: ' + " + quote(word) + "); button.click(); })()");
}
const item = (remote, path) => ({ remote, path });
const a = path => item("fixture-a", path);
const b = path => item("fixture-b", path);
const remote = location => ({ kind: "remote", location });
const local = path => ({ kind: "local", path });
const operation = (source, destination, options = {}) => ({ source, destination, directory: false, action: "copy", conflict: "overwrite", ...options });
const pickerOption = process.argv.find(argument => argument.startsWith("--picker="))?.split("=")[1];
const pickerCount = process.argv.find(argument => argument.startsWith("--picker-count="))?.split("=")[1];
const jobs = () => call("transfer_jobs");
const terminal = status => !["queued", "preparing", "running"].includes(status);
async function submit(batch) {
  const baseline = Math.max(0, ...(await jobs()).map(job => job.id));
  await call("enqueue_transfers", { requests: batch });
  return (await jobs()).filter(job => job.id > baseline).sort((a, b) => a.id - b.id);
}
function finish(id) {
  return until(async () => (await jobs()).find(job => job.id === id && terminal(job.status)), "transfer " + id, 40_000);
}
async function complete(request) {
  const [job] = await submit([request]);
  const result = await finish(job.id);
  assert.equal(result.status, "completed", result.logs.join("\n"));
  return result;
}
function read(path) { return readFile(path, "utf8"); }

try {
  await cdp("Runtime.enable");
  await cdp("Log.enable");
  const engine = await call("engine_info");
  assert.equal(resolve(engine.configPath), config, "Refusing to proceed with a non-fixture configuration");
  assert.match(engine.version, /^rclone v1\./);
  await until(() => evaluate("document.title === 'AlirDrive'"), "AlirDrive window title");
  const remotes = await call("remotes");
  assert(remotes.every(entry => ["fixture-a", "fixture-b", "fixture-offline", "fixture-drive-options"].includes(entry.name)));
  if (pickerOption) {
    assert(["files", "folders", "folder"].includes(pickerOption));
    await evaluate(`(() => {
      window.rtmQaPicker = null;
      window.__TAURI_INTERNALS__.invoke("pick_paths", { kind: ${quote(pickerOption)}, indonesian: false })
        .then(paths => { window.rtmQaPicker = {paths}; }, error => { window.rtmQaPicker = {error: String(error)}; });
      return true;
    })()`);
    console.log("Waiting for the native " + pickerOption + " dialog");
    if (process.argv.includes("--automate-picker")) {
      assert.equal(pickerOption, "files");
      const pid = Number(process.env.RTM_SMOKE_APP_PID);
      assert(Number.isInteger(pid) && pid > 0, "Set RTM_SMOKE_APP_PID to the isolated fixture process.");
      await promisify(execFile)("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File",
        join(dirname(fileURLToPath(import.meta.url)), "windows-native-picker-qa.ps1"),
        "-ProcessId", String(pid), "-FixtureRoot", root]);
    }
    const result = await until(() => evaluate("window.rtmQaPicker"), "native picker selection", 90_000);
    assert(!result.error, result.error);
    assert(result.paths.length, "The native picker returned no selection");
    if (pickerCount) assert.equal(result.paths.length, Number(pickerCount), "Unexpected number of native selections");
    assert(result.paths.every(path => {
      const selected = relative(root, path);
      return selected && selected !== ".." && !selected.startsWith("..\\") && !isAbsolute(selected);
    }), "Select only local QA paths");
    console.log("PASS native " + pickerOption + " dialog returned " + result.paths.length + " QA paths");
  } else if (process.argv.includes("--benchmark")) {
    const pid = Number(process.env.RTM_SMOKE_APP_PID);
    const started = Number(process.env.RTM_SMOKE_START_MS);
    assert(Number.isInteger(pid) && pid > 0);
    const settings = await call("get_settings");
    await until(() => evaluate('Boolean(document.querySelector(".file-surface .file-row"))'), "benchmark workspace readiness");
    if (Number.isFinite(started) && started > 0) console.log("Ready from process launch (ms): " + (Date.now() - started));
    async function measure(label) {
      const sample = await promisify(execFile)("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
        join(dirname(fileURLToPath(import.meta.url)), "windows-memory.ps1"), "-ProcessId", String(pid), "-Seconds", "6"]);
      console.log(label + "\n" + sample.stdout);
    }
    await measure("Fixture idle");
    await call("save_settings", { settings: { ...settings, concurrency: 1, bandwidthKib: 512 } });
    try {
      const input = join(root, "benchmark.bin");
      const size = 8 * 1024 * 1024;
      await writeFile(input, Buffer.alloc(size, 23));
      const name = "benchmark-" + Date.now() + ".bin";
      const start = Date.now();
      const [job] = await submit([operation(local(input), remote(a(name)))]);
      await until(async () => (await jobs()).some(entry => entry.id === job.id && entry.status === "running"),
        "start throttled benchmark transfer");
      await measure("Fixture upload at a 512 KiB/s bandwidth cap");
      assert.equal((await finish(job.id)).status, "completed");
      assert.equal((await stat(join(first, name))).size, size);
      console.log("Verified local fixture upload: " + size + " bytes in " + ((Date.now() - start) / 1000).toFixed(2) + " s");
    } finally {
      await call("save_settings", { settings });
    }
  } else if (process.argv.includes("--drop")) {
    const automated = process.argv.includes("--automate-drop");
    const tag = "drop-proof-" + Date.now();
    const fixtures = automated ? [
      { source: tag + ".txt", destination: tag + ".txt" },
      { source: tag + "-second.txt", destination: tag + "-second.txt" },
      { source: tag + "-folder", child: "nested.txt", destination: tag + "-folder/nested.txt" },
    ] : [{ source: "drop-proof.txt", destination: "drop-proof.txt" }];
    const payload = "AlirDrive native drag-and-drop fixture";
    for (const fixture of fixtures) {
      const source = join(root, fixture.source);
      if (fixture.child) await mkdir(source);
      await writeFile(fixture.child ? join(source, fixture.child) : source, payload);
    }
    const baseline = Math.max(0, ...(await jobs()).map(job => job.id));
    await evaluate("localStorage.setItem('activeRemote', 'fixture-a'); localStorage.setItem('fileLayout', 'list'); location.reload()");
    await contains("docs");
    if (automated) {
      const pid = Number(process.env.RTM_SMOKE_APP_PID);
      assert(Number.isInteger(pid) && pid > 0, "Set RTM_SMOKE_APP_PID to the isolated fixture process.");
      const target = await evaluate(`(() => {
        const row = [...document.querySelectorAll(".file-row[data-folder-key]")].find(node =>
          node.querySelector(".file-name span")?.textContent === "docs");
        if (!row) return null;
        const rect = row.getBoundingClientRect();
        return [Math.round((rect.x + rect.width / 2) * devicePixelRatio), Math.round((rect.y + rect.height / 2) * devicePixelRatio)];
      })()`);
      assert(target, "The QA folder drop target is unavailable.");
      await promisify(execFile)("powershell.exe", ["-NoProfile", "-STA", "-ExecutionPolicy", "Bypass", "-File",
        join(dirname(fileURLToPath(import.meta.url)), "windows-native-drop.ps1"),
        "-ProcessId", String(pid), "-ClientX", String(target[0]), "-ClientY", String(target[1]),
        "-FixtureRoot", root, "-Items", fixtures.map(fixture => join(root, fixture.source)).join("|")]);
    } else {
      console.log("Drag " + join(root, fixtures[0].source) + " from Explorer onto the docs folder in AlirDrive.");
    }
    for (const fixture of fixtures) {
      const job = await until(async () => (await jobs()).find(entry => entry.id > baseline &&
        entry.request.destination.kind === "remote" &&
        entry.request.destination.location.remote === "fixture-a" &&
        entry.request.destination.location.path === "docs/" + fixture.source), "Native file drop onto the QA folder",
      automated ? 90_000 : 300_000);
      assert.equal((await finish(job.id)).status, "completed");
      assert.equal(await read(join(first, "docs", fixture.destination)), payload);
    }
    assert(await evaluate("Boolean(document.querySelector('.global-transfers'))"));
    console.log("PASS " + (automated ? "Windows native file drop (two files and one folder)" : "Explorer file drop") +
      " onto a destination folder, verified upload, and global progress panel");
  } else if (process.argv.includes("--persist")) {
    const records = await jobs();
    assert(records.length >= 8 && records.some(job => job.status === "cancelled") && records.some(job => job.status === "failed"));
    assert(records.every(job => terminal(job.status)));
    const settings = await call("get_settings");
    assert.equal(settings.theme, "system");
    assert.equal(settings.language, "system");
    assert.equal(settings.concurrency, 4);
    assert.equal(settings.filesPerJob, 8);
    assert.equal(settings.driveChunkMib, 32);
    assert.equal(settings.bandwidthKib, 0);
    assert.equal(settings.prioritizeTransfers, false);
    assert.equal(settings.previewThumbnails, false);
    assert.equal(settings.previewCacheMib, 12);
    await call("save_settings", { settings: { ...settings, prioritizeTransfers: true, previewThumbnails: true, previewCacheMib: 8 } });
    console.log("PASS persisted settings, High Performance preset, and transfer history after restart");
  } else if (process.argv.includes("--large")) {
    const folder = "many-files-" + Date.now();
    const directory = join(first, folder);
    const settings = await call("get_settings");
    await call("save_settings", { settings: { ...settings, language: "en" } });
    await mkdir(directory);
    for (let base = 0; base < 1500; base += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, offset) =>
        writeFile(join(directory, "item-" + String(base + offset).padStart(4, "0") + ".txt"), "")));
    }
    await evaluate("localStorage.setItem('activeRemote', 'fixture-a'); localStorage.setItem('fileLayout', 'list'); location.reload()");
    await contains(folder, 25_000);
    await clickText(".file-name span", folder);
    await contains("1,500 items", 25_000);
    assert((await evaluate("document.querySelectorAll('.file-row').length")) < 80);
    await evaluate("const list = document.querySelector('.file-surface'); list.scrollTop = list.scrollHeight;");
    await contains("item-1499.txt");
    assert((await evaluate("document.querySelectorAll('.file-row').length")) < 80);
    await call("save_settings", { settings });
    console.log("PASS 1500-file listing and virtualized scroll to the final item");
  } else {
    const name = "qa-" + Date.now();
    const fixtureSettings = await call("get_settings");
    await call("save_settings", { settings: { ...fixtureSettings, language: "en" } });
    await evaluate("location.reload()");
    await until(() => evaluate("document.documentElement?.lang === 'en-US'"), "English QA interface");
    if (!(await text()).includes("docs")) {
      await until(() => evaluate("Boolean(document.querySelector('.file-row'))"), "initial file list");
      if (!(await text()).includes("docs")) {
        await click('button[aria-label="Switch account"]');
        await click('[role="option"][data-account="fixture-a"]');
      }
    }
    await contains("docs");
    await click('button[aria-label="Switch account"]');
    await click('[role="option"][data-account="fixture-b"]');
    await contains("second.txt");
    assert(!(await text()).includes("readme.txt"));
    await click('button[aria-label="Switch account"]');
    await click('[role="option"][data-account="fixture-a"]');
    await contains("docs");
    await evaluate("document.querySelector('.file-row[data-folder-key]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))");
    await contains("readme.txt");
    await click('button[aria-label="Back (Alt+Left)"]');
    await contains("docs");
    await click('button[aria-label="Forward (Alt+Right)"]');
    await contains("readme.txt");
    await click('button[aria-label="Grid view"]');
    assert(await evaluate("Boolean(document.querySelector('.file-grid'))"));
    await click('button[aria-label="List view"]');
    await evaluate("document.querySelector('.file-name').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 70, clientY: 120 }))");
    await clickText('[role="menuitem"]', "Properties");
    assert(await evaluate("document.querySelector('dialog .properties').innerText.includes('Modified')"));
    await click('button[aria-label="Close dialog"]');
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    await click('input[aria-label="Select all matching items"]');
    const visibleItems = await call("browse", { location: a("docs") });
    await contains(new Intl.NumberFormat("en-US").format(visibleItems.length) + " selected");
    await evaluate("document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
    const preview = await call("preview", { location: a("docs/readme.txt") });
    assert.equal(preview.data, "AlirDrive smoke test");
    assert.equal(preview.mime, "text/plain");
    await evaluate("(() => { const input = document.querySelector('.search input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'zz-no-match'); input.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await contains("No matching files");
    await clickText("button", "Clear search");
    await contains("readme.txt");
    console.log("PASS WebView account switching, folder history, list/grid, selection, search, properties and text preview");

    const initial = await call("get_settings");
    await call("save_settings", { settings: { ...initial, theme: "dark", retries: 1, timeoutSeconds: 5 } });
    await evaluate("location.reload()");
    await until(() => evaluate("document.documentElement?.dataset.theme === 'dark'"), "dark mode after reload");
    await cdp("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
    assert(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"));
    await cdp("Emulation.clearDeviceMetricsOverride");
    await call("save_settings", { settings: { ...initial, theme: "light", retries: 1, timeoutSeconds: 5 } });
    await evaluate("location.reload()");
    await until(() => evaluate("document.documentElement?.dataset.theme === 'light'"), "light mode after reload");
    await call("save_settings", { settings: { ...initial, theme: "system", retries: 1, timeoutSeconds: 5 } });
    await evaluate("location.reload()");
    await contains("docs");
    await clickText(".side-nav button span", "Settings");
    for (const link of ["Website", "Downloads", "Documentation", "Support", "Privacy policy", "Terms of service"]) {
      await contains(link);
    }
    const savedTransferSettings = await call("get_settings");
    for (const [value, jobs, files, chunk] of [
      ["lowMemory", 1, 2, 8], ["high", 4, 8, 32], ["balanced", 2, 4, 32],
    ]) {
      await evaluate(`(() => {
        const select = document.querySelector('.settings-page option[value="lowMemory"]').parentElement;
        select.value = ${quote(value)};
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await until(() => evaluate("!document.querySelector('.settings-actions button').disabled"), "preset draft changed");
      await click(".settings-actions button");
      await until(async () => {
        const saved = await call("get_settings");
        return saved.concurrency === jobs && saved.filesPerJob === files && saved.driveChunkMib === chunk &&
          saved.bandwidthKib === savedTransferSettings.bandwidthKib;
      }, "transfer preset persisted");
      await until(() => evaluate("document.querySelector('.settings-actions button').disabled"), "preset save completed");
    }
    await call("save_settings", { settings: savedTransferSettings });
    console.log("PASS the three transfer presets, including 8 MiB chunks and preserved bandwidth");
    const changeLanguage = value => evaluate(`(() => {
      const select = [...document.querySelectorAll('.settings-page select')].find(node => node.options[1]?.value === 'en');
      select.value = ${quote(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await changeLanguage("id");
    await contains("Pengaturan");
    assert.equal(await evaluate("document.documentElement.lang"), "id-ID");
    await cdp("Emulation.setDeviceMetricsOverride", { width: 640, height: 480, deviceScaleFactor: 1, mobile: false });
    assert(await evaluate("document.documentElement.scrollWidth <= window.innerWidth"));
    await cdp("Emulation.clearDeviceMetricsOverride");
    await evaluate("location.reload()");
    await contains("File penyimpanan");
    await clickText(".side-nav button span", "Pengaturan");
    await changeLanguage("en");
    await contains("Settings");
    await changeLanguage("system");
    await until(async () => (await call("get_settings")).language === "system", "system language persisted");
    await contains("Settings");
    await clickText(".side-nav button span", "Accounts");
    await clickText("button", "Add account");
    if (!(await call("google_login_available"))) {
      await contains("Google Drive sign-in is unavailable in this build.");
    }
    assert.equal(await evaluate("document.querySelector('dialog input')"), null);
    await click('button[aria-label="Close dialog"]');
    await clickText(".side-nav button span", "Remote files");
    console.log("PASS live English/Indonesian switching, system locale, persisted language, small window, and simple sign-in dialog");
    await assert.rejects(call("save_settings", { settings: { ...initial, concurrency: 0 } }), /outside/);
    await assert.rejects(call("browse", { location: a("../remote-b") }), /Invalid remote path/);
    await assert.rejects(call("browse", { location: item("fixture-a,backend=local", "") }), /remote name/);
    await assert.rejects(call("enqueue_transfers", { requests: [
      operation(local(join(profile, "settings.json")), remote(a("protected-probe.json"))),
    ] }), /Application account data/);
    console.log("PASS persisted Light/Dark/System, 640×480 viewport, settings and backend path validation");

    await call("new_folder", { location: a(""), name });
    assert((await stat(join(first, name))).isDirectory());
    await call("change_account", { change: { action: "edit", name: "fixture-b", description: "Isolated smoke fixture" } });
    assert((await call("remotes")).some(entry => entry.name === "fixture-b" && entry.description === "Isolated smoke fixture"));
    if (remotes.some(entry => entry.name === "fixture-drive-options")) {
      const drive = { skipShortcuts: true, skipGoogleDocs: true };
      await call("change_account", { change: { action: "edit", name: "fixture-drive-options", description: "Drive options fixture", drive } });
      assert.deepEqual(await call("drive_options", { name: "fixture-drive-options" }), drive);
      await assert.rejects(call("change_account", { change: { action: "revoke", name: "fixture-drive-options" } }), /different client/);
      await call("change_account", { change: { action: "remove", name: "fixture-drive-options" } });
      assert(!(await call("remotes")).some(entry => entry.name === "fixture-drive-options"));
      console.log("PASS local Drive configuration editing and removal using an unauthenticated fixture");
    }

    const uploaded = name + "/upload.txt";
    const upload = await complete(operation(local(join(root, "upload.txt")), remote(a(uploaded))));
    assert(upload.elapsedSeconds > 0);
    await until(() => evaluate("[...document.querySelectorAll('.transfer-meta')].some(node => node.textContent.includes('Average '))"),
      "completed upload average shown in the transfer panel");
    assert.equal(await read(join(first, uploaded)), "Local upload fixture");
    await complete(operation(remote(a(uploaded)), local(join(downloads, name + ".txt"))));
    assert.equal(await read(join(downloads, name + ".txt")), "Local upload fixture");
    await complete(operation(local(join(first, "docs")), remote(b(name + "/folder")), { directory: true }));
    await complete(operation(remote(b(name + "/folder")), local(join(downloads, name)), { directory: true }));
    assert.equal(await read(join(downloads, name, "readme.txt")), preview.data);
    const [collision] = await submit([operation(local(join(root, "upload.txt")), remote(a(uploaded)), { conflict: "fail" })]);
    assert.equal((await finish(collision.id)).status, "failed");
    assert.equal(await read(join(first, uploaded)), "Local upload fixture");
    await complete(operation(remote(a(uploaded)), remote(b(name + "/copied.txt"))));
    assert.equal(await read(join(second, name, "copied.txt")), "Local upload fixture");
    await complete(operation(remote(b(name + "/copied.txt")), remote(b(name + "/renamed.txt")), { action: "move", conflict: "fail" }));
    assert.equal(await read(join(second, name, "renamed.txt")), "Local upload fixture");
    await assert.rejects(stat(join(second, name, "copied.txt")), { code: "ENOENT" });
    await complete(operation(remote(a(uploaded)), remote(b(name + "/renamed.txt")), { conflict: "rename" }));
    assert.equal(await read(join(second, name, "renamed (1).txt")), "Local upload fixture");
    await complete(operation(remote(a(uploaded)), remote(b(name + "/renamed.txt")), { conflict: "skip", action: "move" }));
    assert.equal(await read(join(first, uploaded)), "Local upload fixture");
    await complete(operation(remote(a(uploaded)), remote(b(name + "/moved.txt")), { action: "move" }));
    await assert.rejects(stat(join(first, uploaded)), { code: "ENOENT" });
    assert.equal(await read(join(second, name, "moved.txt")), "Local upload fixture");
    await call("delete_items", { items: [{ location: a(name), directory: true }], permanent: true });
    await assert.rejects(stat(join(first, name)), { code: "ENOENT" });
    console.log("PASS Rclone upload/download (files and folders), cross-remote copy/move, rename, conflict handling and fixture-only deletion");

    const settings = await call("get_settings");
    await call("save_settings", { settings: { ...settings, concurrency: 2, bandwidthKib: 32 } });
    const slow = local(join(root, "slow.bin"));
    const batch = await submit(["one", "two", "three"].map(suffix =>
      operation(slow, remote(a(name + "-" + suffix + ".bin")))));
    await until(async () => {
      const values = (await jobs()).filter(job => batch.some(entry => entry.id === job.id));
      return values.filter(job => job.status === "running").length === 2 &&
        values.filter(job => job.status === "queued").length === 1 && values.some(job => job.progress.transferring?.length);
    }, "2 concurrent transfers with file-level statistics and a queued transfer");
    const activeBeforePreset = (await jobs()).filter(job => batch.some(entry => entry.id === job.id) && job.status === "running");
    await call("save_settings", { settings: { ...settings, concurrency: 1, filesPerJob: 2, driveChunkMib: 8, bandwidthKib: 32 } });
    await until(async () => {
      const active = (await jobs()).filter(job => activeBeforePreset.some(entry => entry.id === job.id));
      return active.length === 2 && active.every(job => job.status === "running") &&
        active.some(job => job.progress.bytes > activeBeforePreset.find(before => before.id === job.id).progress.bytes);
    }, "active uploads continue with their original jobs after applying the low memory preset");
    await until(() => evaluate("Boolean(document.querySelector('.global-transfer-list'))"), "global transfer panel opens");
    await click('button[aria-label="Minimize transfer progress"]');
    assert.equal(await evaluate("Boolean(document.querySelector('.global-transfer-list'))"), false);
    await click('button[aria-label="Switch account"]');
    await click('[role="option"][data-account="fixture-b"]');
    await click('.side-nav button:has(.queue-count)');
    assert.equal(await evaluate("Boolean(document.querySelector('.global-transfer-list'))"), false);
    await click('button[aria-label="Expand transfer progress"]');
    await contains("View all transfers");
    await click('button[aria-label="Close transfer progress"]');
    await click('button[aria-label="Open transfer progress"]');
    assert((await jobs()).filter(job => batch.some(entry => entry.id === job.id))
      .every(job => job.request.destination.location.remote === "fixture-a"));
    await call("cancel_transfer", { id: batch[2].id });
    await call("cancel_transfer", { id: batch[0].id });
    await call("cancel_transfer", { id: batch[1].id });
    for (const job of batch) assert.equal((await finish(job.id)).status, "cancelled");
    await call("save_settings", { settings: { ...settings, bandwidthKib: 0 } });
    await call("retry_transfer", { id: batch[0].id });
    const retry = await until(async () => (await jobs()).find(job => job.id > batch[2].id), "retried job");
    assert.equal((await finish(retry.id)).status, "completed");
    assert.equal((await stat(join(first, name + "-one.bin"))).size, 1_048_576);
    await clickText(".global-transfers button", "Clear completed");
    assert((await jobs()).some(job => job.id === retry.id && job.status === "completed"));
    console.log("PASS concurrency, queue, file stats, bandwidth, panel controls, account/page switching, cancel and retry");

    const before = await read(config);
    const offline = item("fixture-offline", name + ".txt");
    if (before.includes("type = webdav")) {
      const [failed] = await submit([operation(local(join(root, "upload.txt")), remote(offline))]);
      const status = await finish(failed.id);
      assert.equal(status.status, "failed");
      assert(status.logs.some(entry => /refus|connect|exited|destination/i.test(entry)), status.logs.join("\n"));
      try {
        await mkdir(join(root, "reconnected"), { recursive: true });
        await writeFile(config, before.replace(/\[fixture-offline\][\s\S]*$/m, "[fixture-offline]\ntype = alias\nremote = " + join(root, "reconnected") + "\n"));
        await call("retry_transfer", { id: failed.id });
        const recovered = await until(async () => (await jobs()).find(job => job.id > failed.id), "retry after reconnection");
        assert.equal((await finish(recovered.id)).status, "completed");
        assert.equal(await read(join(root, "reconnected", name + ".txt")), "Local upload fixture");
      } finally {
        await writeFile(config, before);
      }
      console.log("PASS refused-connection failure, error log and retry after reconnecting the dummy destination");
    } else {
      throw new Error("The network failure fixture is unavailable");
    }
    const persisted = await call("get_settings");
    await call("save_settings", { settings: { ...persisted, concurrency: 4, filesPerJob: 8, driveChunkMib: 32, bandwidthKib: 0,
      prioritizeTransfers: false, previewThumbnails: false, previewCacheMib: 12 } });
    assert.equal(runtimeErrors.length, 0, runtimeErrors.join("\n"));
    console.log("PASS no WebView2 JavaScript exceptions or browser error log entries");
  }
} finally {
  socket.close();
}
