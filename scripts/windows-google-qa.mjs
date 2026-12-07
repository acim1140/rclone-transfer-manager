import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { benchmarkUploads } from "./windows-google-upload-benchmark.mjs";
import { driveFeatureQa, drivePriorityQa } from "./windows-drive-feature-qa.mjs";

const profile = resolve(process.argv[2] || ".");
const mode = process.argv[3] || "--verify";
const port = Number(process.env.RTM_GOOGLE_QA_PORT ?? 9247);
const packagedFeatureQa = ["--drive-feature", "--drive-priority", "--transfer", "--verify"].includes(mode) && profile.toLowerCase() ===
  resolve(process.env.LOCALAPPDATA ?? ".", "io.github.acim1140.rclonetransfermanager.featureqa").toLowerCase();
const knownLoginErrors = new Set([
  "Could not open your default browser.", "Browser default tidak dapat dibuka.",
  "Google sign-in was cancelled.", "Proses masuk Google dibatalkan.",
  "Google sign-in timed out. Try again.", "Waktu untuk masuk ke Google habis. Coba lagi.",
  "Google could not authorize this connection.", "Google tidak dapat mengizinkan koneksi ini.",
  "Could not contact Google to complete sign-in.", "Google tidak dapat dihubungi untuk menyelesaikan proses masuk.",
  "Google could not complete sign-in. Try again.", "Google tidak dapat menyelesaikan proses masuk. Coba lagi.",
  "Could not contact Google Drive. Check your connection.", "Google Drive tidak dapat dihubungi. Periksa sambungan internet.",
  "Google Drive denied access or reached its request limit.", "Akses Google Drive ditolak atau batas permintaan sudah tercapai.",
  "Google did not grant offline access. Retry sign-in.",
  "Could not verify the saved Google Drive connection.",
  "This Google account is already connected. Use Reconnect if needed.",
]);
if (!packagedFeatureQa) {
  assert.equal(dirname(profile).toLowerCase(), resolve(tmpdir()).toLowerCase(), "Use an isolated temporary Windows profile.");
  assert.match(basename(profile), /^AlirDrive-LiveQA-[a-z0-9]+$/, "Use a named AlirDrive live QA profile.");
}

async function until(check, message, milliseconds = 15_000) {
  const deadline = Date.now() + milliseconds;
  do {
    const result = await check();
    if (result) return result;
    await setTimeout(350);
  } while (Date.now() < deadline);
  throw new Error(message);
}

const page = await until(async () => {
  try {
    const pages = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
    return pages.find(item => item.type === "page" && (packagedFeatureQa
      ? /^https?:\/\/tauri\.localhost\//.test(item.url)
      : item.url.startsWith("http://127.0.0.1:1420/")));
  } catch { return null; }
}, "The isolated AlirDrive QA window did not start.", 60_000);
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolveOpen, reject) => {
  socket.onopen = resolveOpen;
  socket.onerror = () => reject(new Error("Could not connect to the QA WebView."));
});
let next = 0;
const pending = new Map();
socket.onmessage = ({ data }) => {
  const reply = JSON.parse(data);
  const request = pending.get(reply.id);
  if (!request) return;
  pending.delete(reply.id);
  clearTimeout(request.timer);
  if (reply.error || reply.result?.exceptionDetails) request.reject(new Error("The QA WebView operation failed."));
  else request.resolve(reply.result.result.value);
};

function evaluate(expression) {
  return new Promise((resolveValue, reject) => {
    const id = ++next;
    const timer = setTimeoutCallback(() => {
      pending.delete(id);
      reject(new Error("The QA WebView operation timed out."));
    }, 45_000);
    pending.set(id, { resolve: resolveValue, reject, timer });
    socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    } }));
  });
}
const setTimeoutCallback = globalThis.setTimeout;
const quote = JSON.stringify;
async function call(command, args = {}) {
  const result = await evaluate("window.__TAURI_INTERNALS__.invoke(" + quote(command) + ", " + quote(args) +
    ").then(value => ({ ok: true, value }), () => ({ ok: false }))");
  if (!result.ok) throw new Error("AlirDrive rejected the QA " + command + " command.");
  return result.value;
}
const remotes = () => call("remotes");
const remote = (name, path) => ({ kind: "remote", location: { remote: name, path } });
const local = path => ({ kind: "local", path });
const terminal = job => !["queued", "preparing", "running"].includes(job.status);

async function verifyAccounts() {
  const accounts = await remotes();
  assert(accounts.length, "Finish signing in to at least one approved test account.");
  const unique = new Set();
  for (const [index, entry] of accounts.entries()) {
    const details = await call("account", { name: entry.name });
    const email = details.identity?.email;
    assert(email && email.includes("@"), "Google did not provide an account email.");
    assert(details.identity.name, "Google did not provide a display name.");
    assert(!details.identityError, "Google identity refresh failed.");
    unique.add(email.toLowerCase());
    if (!await evaluate('document.querySelector(".account-trigger small")?.textContent === ' + quote(email))) {
      await evaluate('document.querySelector(".account-trigger").click()');
      await until(() => evaluate(`(() => {
        const option = [...document.querySelectorAll(".account-options [data-account]")].find(node => node.dataset.account === ${quote(entry.name)});
        if (!option) return false;
        option.click();
        return true;
      })()`), "The connected Google account was not offered in the sidebar switcher.");
    }
    await until(() => evaluate('document.querySelector(".account-trigger small")?.textContent === ' + quote(email)),
      "The selected Google account email did not appear in the sidebar.");
    await until(() => evaluate('document.querySelector(".account-trigger strong")?.textContent === ' +
      quote(entry.description || details.identity.name)), "The selected Google account name did not appear in the sidebar.");
    if (details.quota?.total != null || details.unlimited) {
      await until(() => evaluate('Boolean(document.querySelector(".sidebar .storage dl"))'),
        "The selected account quota did not appear in the sidebar.");
    }
    if (details.identity.photo) {
      await until(() => evaluate('Boolean(document.querySelector(".account-trigger img")?.naturalWidth)'),
        "Google supplied a profile photo, but it did not render in the sidebar.");
    }
    console.log("PASS Google identity and email for account " + (index + 1) +
      "; profile photo " + (details.identity.photo ? "available" : "not supplied") +
      "; quota " + (details.unlimited ? "unlimited" : details.quota?.total != null ? "limited" : "not supplied"));
  }
  assert.equal(unique.size, accounts.length, "Account identities are not distinct.");
  const guard = Buffer.alloc(256);
  const config = await open(join(profile, "rclone.conf"), "r");
  try { await config.read(guard); } finally { await config.close(); }
  assert(guard.includes(Buffer.from("RCLONE_ENCRYPT_V0:")), "The live QA Rclone config is not encrypted.");
  for (const filename of ["rclone.dpapi.json", "identities.dpapi.json"]) {
    const blob = JSON.parse(await readFile(join(profile, filename), "utf8"));
    assert(Array.isArray(blob) && blob.length > 32, "Expected a Windows-protected data blob.");
  }
  console.log("PASS encrypted local Rclone config and separate Windows-protected password and identity blobs.");
  return accounts;
}

async function connect(expectedName) {
  const before = (await remotes()).length;
  await until(() => evaluate(`(() => {
    if (document.querySelector("dialog[open]")) return true;
    const button = [...document.querySelectorAll(".side-nav button")].find(node => /^(Accounts|Akun)$/.test(node.textContent.trim()));
    if (!button) return false;
    button.click();
    return true;
  })()`), "The Accounts page was unavailable.");
  await until(() => evaluate(`(() => {
    if (document.querySelector("dialog[open]")) return true;
    const button = document.querySelector(".page-actions .primary");
    if (!button || !/^(Add account|Tambah akun)$/.test(button.textContent.trim())) return false;
    button.click();
    return true;
  })()`), "The Add account control was unavailable.");
  await until(() => evaluate(`(() => {
    const dialog = document.querySelector("dialog[open]");
    const button = dialog?.querySelector(".dialog-actions .primary");
    if (!button || button.disabled || dialog.querySelector("input")) return false;
    if (!/^(Sign in with Google|Masuk dengan Google|Retry|Coba lagi)$/.test(button.textContent.trim())) return false;
    button.click();
    return true;
  })()`), "The direct Google sign-in control was unavailable.");
  console.log("Google sign-in requested. Complete the browser consent for the approved QA account.");
  const joined = await until(async () => {
    const connected = await remotes();
    if (connected.length > before) return connected;
    const failed = await evaluate('document.querySelector("dialog[open] .error-banner span")?.textContent ?? ""');
    if (failed) throw new Error(knownLoginErrors.has(failed) ? failed :
      "The Google sign-in dialog reported an error. Review the application dialog.");
    return false;
  }, "Google browser consent did not complete before the QA timeout.", 200_000);
  if (expectedName) {
    assert(joined.some(entry => entry.name === expectedName),
      "The browser selected a different QA account from the one being restored.");
  }
  await verifyAccounts();
}

async function testLifecycle() {
  const [revoked, disconnected, ...other] = await verifyAccounts();
  assert(revoked && disconnected && other.length === 0, "Use the two previously authorized QA accounts.");

  async function assertRemoved(name) {
    assert(!(await remotes()).some(entry => entry.name === name), "The local connection still exists.");
    assert(!Object.hasOwn(await call("cached_accounts"), name), "The disconnected identity is still cached.");
  }

  await call("change_account", { change: { action: "remove", name: disconnected.name } });
  await assertRemoved(disconnected.name);
  console.log("PASS local disconnect removed the connection and cached identity while leaving the Google grant alone.");

  await call("change_account", { change: { action: "revoke", name: revoked.name } });
  await assertRemoved(revoked.name);
  console.log("PASS Google accepted OAuth revoke and AlirDrive removed the local connection and cached identity.");

  console.log("Sign in with the revoked QA account first, then the locally disconnected QA account.");
  // The backend changes above bypass the rendered Accounts view. Reload its
  // state before pressing the same login control a user would use.
  await evaluate("location.reload(); true");
  await connect(revoked.name);
  console.log("PASS the same Google account could sign in after revoke.");
  await connect(disconnected.name);
  console.log("PASS the disconnected QA account was restored for the demo.");
}

async function transfer() {
  const accounts = await verifyAccounts();
  const [source, destination] = accounts;
  const name = "AlirDrive-QA-" + randomBytes(5).toString("hex");
  const directory = join(dirname(profile), basename(profile) + "-transfer-files", name);
  await mkdir(directory, { recursive: true });
  const original = join(directory, "original.txt");
  const body = "AlirDrive disposable Google Drive transfer test " + name;
  await writeFile(original, body, { flag: "wx" });
  async function createFolder(account) {
    await call("new_folder", { location: { remote: account.name, path: "" }, name });
  }
  async function queue(source, destination, directory = false) {
    const baseline = Math.max(0, ...(await call("transfer_jobs")).map(job => job.id));
    await call("enqueue_transfers", { requests: [{ source, destination, directory, action: "copy", conflict: "fail" }] });
    const job = await until(async () => (await call("transfer_jobs")).find(job => job.id > baseline && terminal(job)),
      "The Google Drive transfer did not finish.", 90_000);
    assert.equal(job.status, "completed", "The Google Drive transfer did not complete successfully.");
    return job;
  }
  await createFolder(source);
  const path = name + "/fixture.txt";
  await queue(local(original), remote(source.name, path));
  const downloaded = join(directory, "downloaded.txt");
  await queue(remote(source.name, path), local(downloaded));
  assert.equal(await readFile(downloaded, "utf8"), body);
  console.log("PASS Google Drive upload and download with byte-for-byte verification.");
  const sourceFolder = join(directory, "source-folder");
  const downloadedFolder = join(directory, "downloaded-folder");
  await mkdir(join(sourceFolder, "nested"), { recursive: true });
  await writeFile(join(sourceFolder, "top.txt"), body, { flag: "wx" });
  await writeFile(join(sourceFolder, "nested", "child.txt"), body + "\nNested file.", { flag: "wx" });
  const folder = remote(source.name, name + "/fixture-folder");
  await queue(local(sourceFolder), folder, true);
  await queue(folder, local(downloadedFolder), true);
  assert.equal(await readFile(join(downloadedFolder, "top.txt"), "utf8"), body);
  assert.equal(await readFile(join(downloadedFolder, "nested", "child.txt"), "utf8"), body + "\nNested file.");
  console.log("PASS Google Drive folder upload and download with nested file verification.");
  if (destination) {
    await createFolder(destination);
    await queue(remote(source.name, path), remote(destination.name, path));
    const copied = join(directory, "copied.txt");
    await queue(remote(destination.name, path), local(copied));
    assert.equal(await readFile(copied, "utf8"), body);
    console.log("PASS Google Drive copy across two accounts with byte-for-byte verification.");
  }
  console.log("QA folder created in the authorized test Drive account(s): " + name);
}

try {
  const engine = await call("engine_info");
  assert.equal(resolve(engine.configPath).toLowerCase(), join(profile, "rclone.conf").toLowerCase(),
    "Refusing to use a Google configuration outside the designated QA profile.");
  assert.match(engine.version, /^rclone v1\.76\.0$/);
  assert(await call("google_login_available"), "The test app lacks its Desktop OAuth client.");
  const existing = await remotes();
  assert(existing.every(entry => entry.type === "drive" && entry.name.startsWith("gdrive-")),
    "Refusing to operate on external or synthetic remotes.");
  if (mode === "--connect") await connect();
  else if (mode === "--transfer") await transfer();
  else if (mode === "--verify") await verifyAccounts();
  else if (mode === "--lifecycle") await testLifecycle();
  else if (mode === "--drive-feature") await driveFeatureQa({ call, evaluate, until, accounts: existing, origin: new URL(page.url).origin });
  else if (mode === "--drive-priority") await drivePriorityQa({ call, until, accounts: existing, origin: new URL(page.url).origin });
  else if (mode === "--upload-capacity") {
    for (const [index, entry] of existing.entries()) {
      const info = await call("account", { name: entry.name });
      console.log(JSON.stringify({ account: index + 1, freeBytes: info.quota?.free ?? null, unlimited: info.unlimited }));
    }
  }
  else if (["--upload-benchmark", "--upload-tune", "--upload-comparison"].includes(mode)) {
    await benchmarkUploads({ profile, engine, accounts: existing, call, evaluate, until,
      tune: mode === "--upload-tune", compare: mode === "--upload-comparison" });
  } else throw new Error("Use --connect, --verify, --transfer, --lifecycle, --drive-feature, --drive-priority, --upload-capacity, --upload-benchmark, --upload-tune or --upload-comparison.");
} finally {
  socket.close();
}
