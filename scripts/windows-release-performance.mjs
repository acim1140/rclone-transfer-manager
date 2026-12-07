import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { desktop, listen, median, openAssets, rows, waitFor } from "./windows-feature-performance.mjs";
import { probe } from "./windows-google-upload-benchmark.mjs";

const env = process.env;
const root = resolve(env.RTM_PAIRS_ROOT);
const profile = resolve(env.RTM_PAIRS_PROFILE);
const cliProfile = resolve(env.RTM_PAIRS_CLI);
const originProfile = resolve(env.RTM_PAIRS_ORIGIN);
const phase = env.RTM_PAIRS_PHASE;
const workloads = env.RTM_PAIRS_WORKLOAD === "all" ? ["video", "large", "small"] :
  env.RTM_PAIRS_WORKLOAD === "remaining" ? ["small", "large"] : [env.RTM_PAIRS_WORKLOAD];
const rounds = phase === "pilot" ? 1 : Number(env.RTM_PAIRS_ROUNDS);
const padding = Number(env.RTM_PAIRS_PADDING ?? 40);
const shareQaQuota = env.RTM_PAIRS_SHARE_QUOTA === "1";
const resume = env.RTM_PAIRS_RESUME;
const key = resume || "AlirDrive-UploadQA-" + randomBytes(6).toString("hex");
const resultDir = join(root, key);
const report = join(resultDir, "results.jsonl");
const ledger = join(resultDir, "attempts.jsonl");
const fixtureFolder = "AlirDrive-FeatureQA-b921c5384872";
const run = promisify(execFile);
const MiB = 1024 ** 2;
const live = new Set();

assert.match(key, /^AlirDrive-UploadQA-[a-f0-9]{12}$/);
assert.equal(profile.toLowerCase(), resolve(env.LOCALAPPDATA, "io.github.acim1140.rclonetransfermanager.featureqa").toLowerCase());
assert(workloads.every(workload => ["video", "large", "small"].includes(workload)));
const buildPath = build => join(root, build, "alirdrive.exe");
const bundled = build => join(root, build, "rclone", "rclone.exe");
const engine = bundled("baseline");
const local = path => ({ kind: "local", path });
const cloud = (remote, path) => ({ kind: "remote", location: { remote, path } });

async function checksum(path, algorithm = "sha256") {
  const sum = createHash(algorithm);
  let bytes = 0;
  for await (const part of createReadStream(path)) { bytes += part.length; sum.update(part); }
  return { name: basename(path), bytes, hash: sum.digest("hex") };
}

async function windowState(pid, action, handle) {
  const arguments_ = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    "scripts/windows-benchmark-window.ps1", "-AppPid", String(pid), "-Action", action];
  if (handle) arguments_.push("-WindowHandle", String(handle));
  const { stdout } = await run("powershell.exe", arguments_, { windowsHide: true });
  return action === "close" ? null : JSON.parse(stdout);
}

async function stop(app) {
  app.web?.socket.close();
  if (app.process.exitCode == null) await windowState(app.process.pid, "close", app.window?.handle);
  live.delete(app);
  await waitFor(async () => {
    try {
      await fetch("http://127.0.0.1:9247/json/list", { signal: AbortSignal.timeout(600) });
      return false;
    } catch { return true; }
  }, "The previous WebView is still listening.", 10000);
}

async function start(build, condition, background) {
  assert.equal(live.size, 0, "Run one benchmark app at a time.");
  // Reuse byte-identical encrypted inputs, settings and executable path for every round.
  await copyFile(join(originProfile, "rclone.conf"), join(profile, "rclone.conf"));
  const settings = { executable: engine, language: "en", concurrency: 2, filesPerJob: 4, driveChunkMib: 32,
    bandwidthKib: 0, retries: 3, timeoutSeconds: 60, previewCacheMib: 8,
    previewThumbnails: condition === "thumbnail" || condition === "idle-all",
    prioritizeTransfers: condition !== "preview-active" && condition !== "thumbnail" };
  await writeFile(join(profile, "settings.json"), JSON.stringify(settings));
  const webview = join(resultDir, "webview");
  const executable = buildPath(build);
  const process = spawn(executable, { cwd: root, stdio: "ignore", env: { ...env,
    WEBVIEW2_USER_DATA_FOLDER: webview,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9247 --remote-debugging-address=127.0.0.1" } });
  const app = { process };
  live.add(app);
  try {
    const web = await desktop(9247, profile, process.pid, true);
    app.web = web;
    assert.equal(resolve(web.engine.executable.replace(/^\\\\\?\\/, "")).toLowerCase(), engine.toLowerCase());
    const applied = await web.call("get_settings");
    for (const field of ["concurrency", "filesPerJob", "driveChunkMib", "bandwidthKib", "timeoutSeconds", "retries"]) {
      assert.equal(applied[field], settings[field], "A transfer setting differs between builds.");
    }
    if (background) {
      await waitFor(() => web.evalJs(`(() => {
        const nav=[...document.querySelectorAll('.side-nav button')].find(button=>/^Transfers?$/.test(button.textContent.trim()));
        if(!nav || !document.querySelector('.account-trigger')) return false;
        nav.click(); return true;
      })()`), "The Transfers view was unavailable.");
      app.window = await windowState(web.pid, "background");
      assert(app.window.hidden && !app.window.foreground, "The benchmark requires a hidden background window.");
      await waitFor(async () => (await windowState(web.pid, "sample", app.window.handle)).rcloneChildren === 0,
        "Rclone startup work did not finish before measurement.", 90000);
    }
    await listen(web);
    return app;
  } catch (error) {
    await stop(app).catch(() => {});
    throw error;
  }
}

const largeBoxSize = padding * MiB;
async function inputFiles() {
  const video = resolve("src-tauri/target/qa-preview-sharing/preview-video.mp4");
  const large = join(resultDir, "large-video.mp4");
  const small = join(resultDir, "small");
  await mkdir(small, { recursive: true });
  const files = Array.from({ length: 20 }, (_, n) => join(small, `fixture-${String(n).padStart(2, "0")}.bin`));
  if (!resume) {
    if (workloads.includes("large")) {
      // A legal MP4 free atom increases the upload payload without changing the encoded tracks.
      const box = randomBytes(largeBoxSize);
      box.writeUInt32BE(box.length, 0);
      box.write("free", 4, "ascii");
      await copyFile(video, large);
      await appendFile(large, box);
    }
    for (const path of files) await writeFile(path, randomBytes(64 * 1024), { flag: "wx" });
  }
  return { video: { source: video, files: [video] }, large: { source: large, files: [large] }, small: { source: small, files, directory: true } };
}

async function featureSetup(web, remote, condition) {
  const qa = args => web.call("preview_qa_metrics", args);
  if (condition === "disabled") await qa({ disableFeatures: true });
  if (condition === "idle-server") await qa({ startIdleServer: true });
  if (!["sharing", "thumbnail", "preview-active", "transfer-first", "idle-all"].includes(condition)) return;
  await openAssets(web, remote, fixtureFolder);
  if (condition === "thumbnail") return { qa, grid: true };
  if (condition === "idle-all") {
    await web.evalJs(`document.querySelector('button[aria-label="Grid view"]')?.click(); true`);
    await waitFor(() => web.evalJs("document.querySelectorAll('.file-thumbnail img').length > 0"), "Drive thumbnails did not load.");
    const content = await web.call("browse", { location: { remote, path: fixtureFolder + "/assets" } });
    return { thumbnail: content.find(entry => entry.Name === "preview-image.png"), qa };
  }
  if (condition === "sharing") {
    const content = await web.call("browse", { location: { remote, path: fixtureFolder + "/assets" } });
    return { sharing: content.find(entry => entry.Name === "preview-video.mp4"), qa };
  }
  await rows(web, "preview-video.mp4", "open");
  await waitFor(() => web.evalJs("Boolean(document.querySelector('.preview-video'))"), "The video preview did not open.");
  await web.evalJs("document.querySelector('.preview-video').play().then(()=>true)");
  await waitFor(() => web.evalJs("document.querySelector('.preview-video')?.currentTime > 0"), "Video did not play.");
  return { qa };
}

async function verify(remote, target, source, expected) {
  const args = ["-Profile", cliProfile, "-Executable", engine, "-Remote", remote, "-Destination", target];
  if (!source.directory) args.push("-InspectFile");
  const response = await probe("inspect", args).finished;
  const found = (Array.isArray(response) ? response : [response]).map(item => ({ bytes: item.Size, hash: item.Hashes?.md5 }));
  assert.deepEqual(found.sort((a,b) => String(a.hash).localeCompare(b.hash)),
    expected.map(({bytes,hash}) => ({bytes,hash})).sort((a,b) => a.hash.localeCompare(b.hash)));
}

const results = resume ? (await readFile(report, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse) : [];
await mkdir(resultDir, { recursive: true });
const input = await inputFiles();
const engineHash = (await checksum(engine)).hash;
assert.equal((await checksum(bundled("candidate"))).hash, engineHash, "The two bundled Rclone binaries differ.");
const binaries = { baseline: (await checksum(buildPath("baseline"))).hash, candidate: (await checksum(buildPath("candidate"))).hash };
const metadata = { phase, workloads, rounds, padding, shareQaQuota, engineHash, binaries,
  environmentNames: Object.keys(env).filter(name => /^(RCLONE_|(?:HTTP|HTTPS|ALL|NO)_PROXY$|GOMAXPROCS$|GOMEMLIMIT$)/i.test(name)).sort(),
  baselineWindow: "one hidden window per measured arm for paired runs" };
if (!resume) await writeFile(join(resultDir, "conditions.json"), JSON.stringify(metadata, null, 2));
else {
  const prior = JSON.parse(await readFile(join(resultDir, "conditions.json"), "utf8"));
  assert.deepEqual(metadata, prior, "The resume conditions differ from the saved plan.");
}

let remote;
let accountSlot;
async function record(values) {
  await appendFile(report, JSON.stringify({ ...values, accountSlot }) + "\n");
  results.push(values);
  console.log([values.workload, values.build, values.condition, values.round, values.wall.toFixed(2) + "s", "hashes=" + values.verified].join(" | "));
}

async function trial(build, condition, workload, round, expected) {
  if (results.some(row => row.build === build && row.condition === condition && row.workload === workload && row.round === round && !row.protocolIssue)) return;
  const source = input[workload];
  const tag = [build, condition, workload, round, randomBytes(3).toString("hex")].join("-");
  const target = key + "/" + tag + (source.directory ? "" : ".mp4");
  await appendFile(ledger, JSON.stringify({ build, condition, workload, round, target, event: "started" }) + "\n");
  try {
    await measure(build, condition, workload, round, expected, source, tag, target);
    await appendFile(ledger, JSON.stringify({ target, event: "completed" }) + "\n");
  } catch (error) {
    await appendFile(ledger, JSON.stringify({ target, event: "failed" }) + "\n");
    throw error;
  }
}

async function measure(build, condition, workload, round, expected, source, tag, target) {
  const bytes = expected.reduce((sum, file) => sum + file.bytes, 0);
  if (build === "cli") {
    const args = ["-Profile", cliProfile, "-Executable", engine, "-Remote", remote, "-Destination", target, "-Source", source.source];
    if (source.directory) args.push("-Directory");
    const usage = await probe("cli", args).finished;
    await verify(remote, target, source, expected);
    await record({ build, condition, workload, round, wall: usage.elapsedSeconds, cpu: usage.cpuSeconds,
      privateMiB: usage.peakTreePrivateMiB, mibPerSec: bytes / MiB / usage.elapsedSeconds, verified: expected.length, target });
    return;
  }
  const background = phase !== "isolation";
  const app = await start(build, condition, background);
  const web = app.web;
  try {
    const feature = build === "candidate" ? await featureSetup(web, remote, condition) : undefined;
    await listen(web);
    let idlePreview;
    if (condition === "idle-all") {
      await web.call("share_details", { item: { remote, id: feature.thumbnail.ID } });
      await web.call("preview_qa_metrics", { startIdleServer: true });
      const idleStart = await web.call("preview_qa_metrics");
      await delay(5000);
      const idleEnd = await web.call("preview_qa_metrics");
      idlePreview = Object.fromEntries(["metadata", "sharing", "thumbnail", "range", "streamBytes", "refresh"]
        .map(metric => [metric, idleEnd[metric] - idleStart[metric]]));
    }
    const before = build === "candidate" ? await web.call("preview_qa_metrics") : null;
    const stopFile = join(resultDir, tag + ".probe-stop");
    const watcher = probe("app", ["-AppPid", String(web.pid), "-RunName", key + "/", "-StopFile", stopFile, "-AuditWorker"]);
    let result;
    let usage;
    let prioritySample;
    try {
      await Promise.race([watcher.ready, watcher.finished]);
      const request = { source: local(source.source), destination: cloud(remote, target), directory: Boolean(source.directory),
        action: "copy", conflict: "fail" };
      await web.evalJs(`(async () => {
        const runtime=window.__TAURI_INTERNALS__; window.__adBench={destination:${JSON.stringify(target)},started:performance.now()};
        await runtime.invoke("inspect_local",{paths:[${JSON.stringify(source.source)}]});
        await runtime.invoke("enqueue_transfers",{requests:[${JSON.stringify(request)}]}); return true;
      })()`, "enqueue release benchmark");
      if (feature?.sharing || feature?.grid) {
        await waitFor(() => web.evalJs("window.__adBench.running != null"), "Upload did not start before the secondary operation.");
        if (feature.sharing) await web.call("share_details", { item: { remote, id: feature.sharing.ID } });
        if (feature.grid) {
          await web.evalJs(`document.querySelector('button[aria-label="Grid view"]')?.click(); true`);
          await waitFor(() => web.evalJs("document.querySelectorAll('.file-thumbnail img').length > 0"), "Thumbnails did not appear during upload.");
        }
      }
      if (condition === "transfer-first") {
        await waitFor(() => web.evalJs("window.__adBench.running != null"), "The priority transfer did not start.");
        prioritySample = await waitFor(async () => {
          const sample = await web.call("preview_qa_metrics");
          return sample.activeRanges === 0 ? sample : null;
        }, "Transfer First did not release the active range.", 5000);
      }
      result = await waitFor(() => web.evalJs("window.__adBench?.finished ? window.__adBench : null"), "Release upload did not finish.", 600000);
      assert.equal(result.job.status, "completed");
      await writeFile(stopFile, "");
      usage = await watcher.finished;
    } finally {
      await writeFile(stopFile, "");
      await watcher.finished.catch(() => {});
    }
    const endWindow = await windowState(web.pid, "sample", app.window?.handle);
    const protocolIssue = background && (!endWindow.hidden || endWindow.foreground) ? "changed window state" : undefined;
    const after = build === "candidate" ? await web.call("preview_qa_metrics") : null;
    const preview = after && Object.fromEntries(["metadata", "sharing", "thumbnail", "range", "streamBytes", "refresh"]
      .map(metric => [metric, after[metric] - before[metric]]));
    if (prioritySample) {
      assert.equal(after.range, prioritySample.range, "A new media range started during Transfer First.");
      assert.equal(after.streamBytes, prioritySample.streamBytes, "Media streaming continued during Transfer First.");
    }
    assert.equal(usage.observedChunkMiB, 32);
    assert.equal(usage.workerPriority, "Normal");
    const wall = (result.finished - result.started) / 1000;
    await verify(remote, target, source, expected);
    const timing = timestamp => timestamp == null ? null : (timestamp - result.running) / 1000;
    await record({ build, condition, workload, round, wall, startup: (result.running - result.started) / 1000,
      actual: (result.finished - result.running) / 1000, backend: result.job.backend, mibPerSec: bytes / MiB / wall,
      firstData: timing(result.firstData), halfData: timing(result.halfData), payloadFinished: timing(result.payloadFinished),
      rclonePayloadBytes: result.job.bytes,
      privateMiB: usage.peakTreePrivateMiB, cpu: usage.cpuSeconds, engineCpu: usage.engineCpuSeconds,
      enginePrivateMiB: usage.peakEnginePrivateMiB, args: usage.workerOptions, priority: usage.workerPriority,
      peersAtSample: usage.peerConnections, verified: expected.length, errors: result.job.errors, target,
      windowBefore: app.window, windowAfter: endWindow, protocolIssue, preview, idlePreview, serverStarted: after?.serverStarted, prioritySample });
    if (protocolIssue) throw new Error("A benchmark window left the matched background state. The measured result was preserved.");
  } finally { await stop(app); }
}

try {
  const initial = await start("baseline", "plain", false);
  const assignments = new Map();
  try {
    const accounts = await initial.web.call("remotes");
    assert(accounts.length && accounts.every(entry => entry.type === "drive" && /^gdrive-[a-z0-9_-]+$/i.test(entry.name)),
      "The packaged profile has no authorized QA Drive accounts.");
    const slots = await Promise.all(accounts.map(async (entry, index) => {
      const account = await initial.web.call("account", { name: entry.name });
      const free = account.unlimited ? Infinity : Math.floor((account.quota?.free ?? 0) / MiB);
      console.log(`QA account ${index + 1} has ${Number.isFinite(free) ? free + " MiB free" : "unlimited quota"}.`);
      return { remote: entry.name, slot: index + 1, free };
    }));
    const priorAssignments = resume ? JSON.parse(await readFile(join(resultDir, "assignments.json"), "utf8")) : null;
    const created = new Set();
    const units = { video: 37, large: 37 + padding, small: 2 };
    for (const workload of [...workloads].sort((a,b) => units[b] - units[a])) {
      const required = units[workload] * (phase === "isolation" ? 7 : rounds * 2 + Math.ceil(rounds / 3));
      let selected = [];
      if (priorAssignments) {
        const prior = priorAssignments[workload];
        selected = (Array.isArray(prior) ? prior : Array(rounds).fill(prior)).map(id => slots.find(entry => entry.slot === id));
      } else if (shareQaQuota && phase === "paired") {
        const available = slots.map(slot => ({ ...slot }));
        const pairSizes = Array.from({ length: rounds }, (_, i) => ({ index: i, cost: units[workload] * (i % 3 === 0 ? 3 : 2) }));
        pairSizes.sort((a,b) => b.cost - a.cost);
        function assignPair(index) {
          if (index === pairSizes.length) return true;
          const pair = pairSizes[index];
          const seen = new Set();
          for (const slot of [...available].sort((a,b) => (b.free - a.free) || (a.slot - b.slot))) {
            if (slot.free < pair.cost + 40 || seen.has(slot.free)) continue;
            seen.add(slot.free);
            slot.free -= pair.cost;
            selected[pair.index] = slots.find(entry => entry.slot === slot.slot);
            if (assignPair(index + 1)) return true;
            slot.free += pair.cost;
          }
          return false;
        }
        if (available.reduce((sum, slot) => sum + Math.max(0, slot.free - 40), 0) >= required && assignPair(0)) {
          for (const slot of slots) slot.free = available.find(entry => entry.slot === slot.slot).free;
        } else selected = [];
      } else {
        const slot = phase === "isolation" ? slots[0] : [...slots].sort((a,b) => (b.free - a.free) || (a.slot - b.slot))
          .find(entry => entry.free >= required + 60);
        if (slot && slot.free >= required + 60) {
          selected = Array(rounds).fill(slot);
          slot.free -= required;
        }
      }
      if (!selected.length || selected.some(entry => !entry)) {
        console.log(`${workload}: quota blocked. This workload needs about ${required + 60} MiB on one QA account.`);
        continue;
      }
      assignments.set(workload, selected);
      for (const slot of selected) {
        if (!resume && !created.has(slot.slot)) {
          await initial.web.call("new_folder", { location: { remote: slot.remote, path: "" }, name: key });
          created.add(slot.slot);
        }
      }
    }
    if (!resume) await writeFile(join(resultDir, "assignments.json"), JSON.stringify(Object.fromEntries(
      [...assignments].map(([workload, entries]) => [workload, entries.map(entry => entry.slot)])), null, 2));
  } finally { await stop(initial); }
  console.log("Release benchmark folder: " + key);
  for (const workload of workloads) {
    const accounts = assignments.get(workload);
    if (!accounts) continue;
    console.log(`${workload}: QA account slots ${accounts.map(account => account.slot).join(",")}.`);
    const expected = await Promise.all(input[workload].files.map(path => checksum(path, "md5")));
    if (phase === "isolation") {
      ({ remote, slot: accountSlot } = accounts[0]);
      for (const condition of ["disabled", "sharing", "thumbnail", "idle-server", "preview-active", "transfer-first", "idle-all"]) {
        await trial("candidate", condition, workload, 1, expected);
      }
    } else {
      for (let round = 1; round <= rounds; round++) {
        ({ remote, slot: accountSlot } = accounts[round - 1]);
        const order = round % 2 ? ["baseline", "candidate"] : ["candidate", "baseline"];
        if (round % 3 === 1) await trial("cli", "control", workload, round, expected);
        for (const build of order) await trial(build, "plain", workload, round, expected);
      }
      const appVersions = results.filter(row => row.workload === workload && row.build !== "cli" && !row.protocolIssue);
      assert.equal(new Set(appVersions.map(row => row.args)).size, 1, "The observed Rclone options were not identical.");
      const ratios = appVersions.filter(row => row.build === "candidate").map(row =>
        row.wall / appVersions.find(base => base.build === "baseline" && base.round === row.round).wall);
      console.log(workload + " paired median duration change " + ((median(ratios) - 1) * 100).toFixed(2) + "%");
    }
  }
  if (assignments.size !== workloads.length) process.exitCode = 2;
  console.log("Release benchmark results: " + report);
} finally {
  for (const app of live) await stop(app).catch(() => {});
}
