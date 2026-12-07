import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";

const local = path => ({ kind: "local", path });
const remote = (name, path) => ({ kind: "remote", location: { remote: name, path } });
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export async function driveFeatureQa({ call, evaluate, until, accounts, origin }) {
  assert(accounts.length >= 2, "Connect two authorized Google Drive QA accounts.");
  const [owner, guest] = accounts;
  const input = resolve("src-tauri/target/qa-preview-sharing");
  const existing = process.env.RTM_FEATURE_QA_EXISTING;
  if (existing) assert.match(existing, /^AlirDrive-FeatureQA-[a-f0-9]{12}$/);
  const name = existing || "AlirDrive-FeatureQA-" + randomBytes(6).toString("hex");
  const files = ["preview-video.mp4", "preview-image.png", "preview-audio.wav", "preview-document.pdf", "preview-text.txt"];
  for (const file of files) await readFile(join(input, file));
  if (!existing) await call("new_folder", { location: { remote: owner.name, path: "" }, name });
  const path = name + "/assets";
  async function start(source, destination, directory = false) {
    await call("enqueue_transfers", { requests: [{ source, destination, directory, action: "copy", conflict: "fail" }] });
  }
  async function transfer(destinationPath) {
    const job = await until(async () => (await call("transfer_jobs")).find(entry =>
      (entry.request.destination.location?.path ?? entry.request.destination.path) === destinationPath &&
      !["queued", "preparing", "running"].includes(entry.status)),
    "The QA transfer did not finish.", 360_000);
    assert.equal(job.status, "completed");
    return job;
  }
  if (!existing) {
    await start(local(input), remote(owner.name, path), true);
    await transfer(path);
  }
  // The folder permission test uses a sibling to keep inherited access off the file under test.
  const sharingFolder = "sharing-folder-" + randomBytes(3).toString("hex");
  await call("new_folder", { location: { remote: owner.name, path: name }, name: sharingFolder });
  async function itemByName(location, file) {
    const list = await call("browse", { location: { remote: owner.name, path: location } });
    const entry = list.find(entry => entry.Name === file);
    assert(entry?.ID, "Google did not report the QA file's Drive ID.");
    return { remote: owner.name, id: entry.ID };
  }
  const folder = await itemByName(name, sharingFolder);
  const items = Object.fromEntries(await Promise.all(files.map(async file => [file, await itemByName(path, file)])));
  const guestAccount = await call("account", { name: guest.name });
  const email = guestAccount.identity?.email;
  assert(email?.includes("@"), "The second QA account has no identity.");
  const permissions = (item, change) => call("share_change", { item, change });
  const text = items["preview-text.txt"];
  const folderDetails = await call("share_details", { item: folder });
  assert(folderDetails.canShare && folderDetails.link.startsWith("https://drive.google.com/"));
  const initial = await call("share_details", { item: text });
  assert(initial.canShare && initial.permissions.every(permission => permission.kind !== "anyone"));
  let grant;
  let folderGrant;
  let publicLink = false;
  try {
    const sharedFolder = await permissions(folder, { action: "invite", email, role: "viewer", notify: false });
    folderGrant = sharedFolder.permissions.find(permission => permission.email?.toLowerCase() === email.toLowerCase())?.id;
    assert(folderGrant && sharedFolder.permissions.some(permission => permission.id === folderGrant && permission.role === "reader"));
    const restrictedFolder = await permissions(folder, { action: "revoke", permission: folderGrant });
    assert(!restrictedFolder.permissions.some(permission => permission.id === folderGrant));
    folderGrant = undefined;

    let after = await permissions(text, { action: "invite", email, role: "viewer", notify: false });
    grant = after.permissions.find(permission => permission.email?.toLowerCase() === email.toLowerCase())?.id;
    assert(grant && after.permissions.some(permission => permission.id === grant && permission.role === "reader"));
    after = await permissions(text, { action: "edit", permission: grant, role: "commenter" });
    assert(after.permissions.some(permission => permission.id === grant && permission.role === "commenter"));
    after = await permissions(text, { action: "edit", permission: grant, role: "editor" });
    assert(after.permissions.some(permission => permission.id === grant && permission.role === "writer"));
    after = await permissions(text, { action: "revoke", permission: grant });
    assert(!after.permissions.some(permission => permission.id === grant));
    grant = undefined;
    await assert.rejects(permissions(text, { action: "public", role: "viewer", confirmed: false }));
    publicLink = true;
    after = await permissions(text, { action: "public", role: "viewer", confirmed: true });
    assert(after.permissions.some(permission => permission.kind === "anyone" && permission.role === "reader" && !permission.discoverable));
    after = await permissions(text, { action: "restricted" });
    assert(!after.permissions.some(permission => permission.kind === "anyone"));
    publicLink = false;
    console.log("PASS Drive sharing on a QA folder and file: email grant without notice, three roles, revoke, link confirmation, and Restricted.");
  } finally {
    if (folderGrant) await permissions(folder, { action: "revoke", permission: folderGrant });
    if (grant) await permissions(text, { action: "revoke", permission: grant });
    if (publicLink) await permissions(text, { action: "restricted" });
  }

  const range = (url, Range, Origin = origin) => fetch(url, { headers: { Origin, Range } });
  for (const file of files) {
    const requestId = randomUUID();
    try {
      const preview = await until(() => call("drive_preview", { item: items[file], requestId }).catch(() => null),
        "The QA preview was unavailable: " + file, 90_000);
      if (file.endsWith(".txt")) {
        const source = await readFile(join(input, file));
        assert.equal(preview.kind, "text");
        assert(preview.truncated && preview.text === source.subarray(0, 65536).toString("utf8"));
      } else if (file.endsWith(".png")) {
        assert.equal(preview.kind, "image");
        assert(Buffer.from(preview.picture.data, "base64").length > 0);
        const thumbId = randomUUID();
        try {
          const thumb = await call("drive_thumbnail", { item: items[file], modified: "", requestId: thumbId });
          assert(Buffer.from(thumb.data, "base64").length > 0);
        } finally { await call("close_preview", { requestId: thumbId }); }
      } else {
        assert.equal(preview.kind, "stream");
        const source = await readFile(join(input, file));
        const start = Math.max(0, source.length - 256);
        const reply = await range(preview.url, `bytes=${start}-${source.length - 1}`);
        assert.equal(reply.status, 206);
        assert.equal(reply.headers.get("content-range"), `bytes ${start}-${source.length - 1}/${source.length}`);
        assert.deepEqual(Buffer.from(await reply.arrayBuffer()), source.subarray(start));
        assert.equal((await range(preview.url, "bytes=1-5,10-20")).status, 416);
        assert.equal((await range(preview.url, "bytes=1-5", "https://example.invalid")).status, 403);
        await call("close_preview", { requestId });
        assert.equal((await range(preview.url, "bytes=1-5")).status, 404);
      }
      console.log("PASS Drive backend preview: " + file + ".");
    } finally { await call("close_preview", { requestId }); }
  }
  const out = resolve("src-tauri/target/qa-preview-results", name + "-" + randomBytes(3).toString("hex"));
  await mkdir(out, { recursive: true });
  const download = join(out, "preview-video.mp4");
  await start(remote(owner.name, path + "/preview-video.mp4"), local(download));
  await transfer(download);
  assert.equal(hash(await readFile(download)), hash(await readFile(join(input, "preview-video.mp4"))));
  console.log(existing ? "PASS Drive video download SHA-256 matches the existing QA fixture." :
    "PASS SHA-256 of uploaded and downloaded Drive video.");

  async function clickRow(filename) {
    const encoded = JSON.stringify(filename);
    await until(() => evaluate(`(() => {
      const row = [...document.querySelectorAll('.file-row')].find(el => el.querySelector('.file-name span:last-of-type')?.textContent === ${encoded}
        || [...el.querySelectorAll('.file-name > span')].some(part => part.textContent === ${encoded}));
      if (!row) return false;
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`), "The QA item was not visible in AlirDrive: " + filename, 25_000);
  }
  await evaluate(`(() => {
    const nav = [...document.querySelectorAll('.side-nav button')].find(el => /^(My Drive|Drive Saya|Remote files|File penyimpanan|File Google Drive)$/.test(el.textContent.trim()));
    nav?.click();
  })()`);
  const activeAccount = await evaluate("document.querySelector('.account-trigger small')?.textContent");
  const ownerInfo = await call("account", { name: owner.name });
  if (activeAccount !== ownerInfo.identity.email) {
    await evaluate('document.querySelector(".account-trigger").click()');
    await until(() => evaluate(`(() => {
      const option=[...document.querySelectorAll(".account-options [data-account]")].find(el=>el.dataset.account===${JSON.stringify(owner.name)});
      if (!option) return false;
      option.click();
      return true;
    })()`), "Could not select the authorized QA account.");
  }
  await until(() => evaluate("Boolean(document.querySelector('.search input'))"), "QA file browser did not open.");
  await evaluate(`(() => {
    const search = document.querySelector(".search input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(search,${JSON.stringify(name)});
    search.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await clickRow(name);
  await clickRow("assets");
  await until(() => evaluate(`(() => {
    const row = [...document.querySelectorAll('.file-row')].find(el => el.textContent.includes('preview-text.txt'));
    if (!row) return false;
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 450, clientY: 170 }));
    return true;
  })()`), "The QA sharing file was not visible.");
  await until(() => evaluate(`(() => {
    const menu = [...document.querySelectorAll('[role=menuitem]')].find(el => /^(Share|Bagikan)$/.test(el.textContent.trim()));
    if (!menu) return false;
    menu.click();
    return true;
  })()`), "The Share context-menu action was not available.");
  await until(() => evaluate(`document.querySelector('.sharing-dialog input[readonly]')?.value.startsWith('https://drive.google.com/')`),
    "The sharing dialog did not show the QA item's Drive link.");
  await evaluate("document.querySelector('dialog .dialog-header button')?.click()");
  console.log("PASS WebView opened the Share dialog and displayed the QA item's Drive link.");

  for (const [file, selector, condition] of [
    ["preview-image.png", "dialog .preview-image", "el.naturalWidth > 0"],
    ["preview-text.txt", "dialog .preview-text", "el.textContent.startsWith('AlirDrive QA')"],
    ["preview-document.pdf", "dialog canvas", "!el.hidden && el.width > 0"],
    ["preview-video.mp4", "dialog video", "el.currentTime > 0"],
    ["preview-audio.wav", "dialog audio", "el.currentTime > 0"],
  ]) {
    await clickRow(file);
    if (selector.endsWith("video") || selector.endsWith("audio")) {
      await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), "The media control did not open.");
      await evaluate(`document.querySelector(${JSON.stringify(selector)}).play().then(() => true)`);
    }
    await until(() => evaluate(`(() => {const el=document.querySelector(${JSON.stringify(selector)});return !!el && (${condition});})()`),
      "WebView could not render " + file, 40_000);
    await evaluate("document.querySelector('dialog .dialog-header button')?.click()");
    console.log("PASS WebView rendered " + file + ".");
  }
  console.log("The verified synthetic Google Drive folder remains available: " + name);
}

export async function drivePriorityQa({ call, until, accounts, origin }) {
  const fixture = process.env.RTM_FEATURE_FIXTURE;
  assert.match(fixture ?? "", /^AlirDrive-FeatureQA-[a-f0-9]+$/);
  const remoteName = accounts[0].name;
  const assets = await call("browse", { location: { remote: remoteName, path: fixture + "/assets" } });
  const video = assets.find(entry => entry.Name === "preview-video.mp4");
  const image = assets.find(entry => entry.Name === "preview-image.png");
  const pdf = assets.find(entry => entry.Name === "preview-document.pdf");
  assert(video?.ID && image?.ID && pdf?.ID);
  const requestId = randomUUID();
  const original = await call("get_settings");
  const path = fixture + "/priority-" + randomBytes(4).toString("hex") + ".wav";
  let job;
  try {
    await call("save_settings", { settings: { ...original, prioritizeTransfers: true, previewCacheMib: 8, bandwidthKib: 32 } });
    const thumb = (entry, cacheOnly) => call("drive_thumbnail", { item: { remote: remoteName, id: entry.ID },
      modified: entry.ModTime, requestId: randomUUID(), cacheOnly });
    const warm = await thumb(image, false);
    assert(warm?.data);
    const item = { remote: remoteName, id: video.ID };
    const preview = await call("drive_preview", { item, requestId });
    const headers = { Origin: origin, Range: "bytes=0-63" };
    const before = await fetch(preview.url, { headers });
    assert.equal(before.status, 206);
    await before.arrayBuffer();
    const stream = await fetch(preview.url, { headers: { Origin: origin, Range: "bytes=0-1048575" } });
    assert.equal(stream.status, 206);
    await call("enqueue_transfers", { requests: [{
      source: local(resolve("src-tauri/target/qa-preview-sharing/preview-audio.wav")), destination: remote(remoteName, path),
      directory: false, action: "copy", conflict: "fail",
    }] });
    job = await until(async () => (await call("transfer_jobs")).find(entry =>
      entry.request.destination.location?.path === path && entry.status === "running"), "The priority QA upload did not start.");
    assert.equal((await fetch(preview.url, { headers })).status, 503);
    await assert.rejects(call("drive_preview", { item, requestId: randomUUID() }));
    assert.deepEqual(await thumb(image, true), warm);
    assert.equal(await thumb(pdf, false), null);
    try {
      if (origin !== "http://127.0.0.1:1420") {
        const first = await until(async () => {
          const metrics = await call("preview_qa_metrics");
          return metrics.activeRanges === 0 ? metrics : null;
        }, "Transfer First did not release every active range.");
        await new Promise(resolve => setTimeout(resolve, 500));
        const later = await call("preview_qa_metrics");
        assert.equal(later.range, first.range);
        assert.equal(later.streamBytes, first.streamBytes);
      }
    } finally { await stream.body.cancel().catch(() => {}); }
    console.log("PASS: Transfer First stops ranges, retains cached thumbnails, and defers cache misses during a Google upload.");
  } finally {
    if (job) {
      await call("cancel_transfer", { id: job.id });
      await until(async () => (await call("transfer_jobs")).some(entry => entry.id === job.id && entry.status === "cancelled"),
        "The disposable priority QA upload did not cancel.");
    }
    await call("close_preview", { requestId });
    await call("save_settings", { settings: original });
  }
}
