import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { probe } from "./windows-google-upload-benchmark.mjs";

const MiB = 1024 ** 2;
const root = resolve("src-tauri/target/qa-preview-performance");
const baseline = resolve("src-tauri/target/qa-baseline-v032/dist");
const candidate = resolve("dist");

function serveAssets() {
  const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
    ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" };
  createServer(async (request, response) => {
    try {
      const app = request.headers["user-agent"]?.includes("AlirDrive-Baseline-QA") ? baseline : candidate;
      const url = new URL(request.url, "http://127.0.0.1:1420");
      const path = resolve(app, "." + (url.pathname === "/" ? "/index.html" : url.pathname));
      if (!path.startsWith(app + sep)) throw new Error("Not an application asset");
      const data = await readFile(path);
      response.writeHead(200, { "Content-Type": types[extname(path)] || "application/octet-stream" });
      response.end(data);
    } catch {
      response.writeHead(404);
      response.end();
    }
  }).listen(1420, "127.0.0.1", () => console.log("Serving isolated baseline and feature assets on loopback."));
}

async function waitFor(fn, label, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(160);
  } while (Date.now() < deadline);
  throw new Error(label);
}

async function desktop(port, profile, pid, packaged = false) {
  assert(Number.isInteger(pid) && pid > 0, "Set the QA process IDs.");
  if (packaged) {
    assert.equal(profile.toLowerCase(), resolve(process.env.LOCALAPPDATA,
      "io.github.acim1140.rclonetransfermanager.featureqa").toLowerCase());
  } else {
    assert.equal(dirname(profile).toLowerCase(), resolve(tmpdir()).toLowerCase());
    assert.match(basename(profile), /^AlirDrive-LiveQA-[a-z0-9]+$/);
  }
  const page = await waitFor(async () => {
    try {
      return (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json())
        .find(tab => tab.type === "page" && (packaged ? /^https?:\/\/tauri\.localhost\//.test(tab.url)
          : tab.url.startsWith("http://127.0.0.1:1420/")));
    } catch { return null; }
  }, "Isolated WebView did not open.");
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => { socket.onopen = resolveOpen; socket.onerror = reject; });
  let next = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const reply = JSON.parse(data);
    const request = pending.get(reply.id);
    if (!request) return;
    pending.delete(reply.id);
    clearTimeout(request.timer);
    if (reply.error || reply.result?.exceptionDetails) request.reject(new Error("A QA WebView expression failed during " + request.label + "."));
    else request.resolve(reply.result.result.value);
  };
  function evalJs(expression, label = "browser interaction") {
    return new Promise((resolveValue, reject) => {
      const id = ++next;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("The QA WebView did not respond.")); }, 40_000);
      pending.set(id, { resolve: resolveValue, reject, timer, label });
      socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: {
        expression, awaitPromise: true, returnByValue: true, userGesture: true,
      } }));
    });
  }
  await waitFor(() => evalJs("typeof window.__TAURI_INTERNALS__?.invoke === 'function'", "desktop readiness"),
    "The benchmark window did not initialize Tauri IPC.");
  const call = (command, args = {}) => evalJs(
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)},${JSON.stringify(args)})`, command);
  const engine = await call("engine_info");
  assert.equal(resolve(engine.configPath).toLowerCase(), join(profile, "rclone.conf").toLowerCase());
  assert.equal(engine.version, "rclone v1.76.0");
  return { socket, evalJs, call, pid, profile, engine, origin: new URL(page.url).origin };
}

const local = path => ({ kind: "local", path });
const cloud = (remote, path) => ({ kind: "remote", location: { remote, path } });
const active = status => ["queued", "preparing", "running"].includes(status);
const median = values => {
  const ordered = [...values].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[mid] : (ordered[mid - 1] + ordered[mid]) / 2;
};
const hex = (algorithm, value) => createHash(algorithm).update(value).digest("hex");

async function rows(web, filename, action = "read") {
  return web.evalJs(`(() => {
    const row = [...document.querySelectorAll(".file-row")].find(el => el.querySelector(".file-name")?.title === ${JSON.stringify(filename)});
    if (!row) return false;
    if (${JSON.stringify(action)} === "open") row.dispatchEvent(new MouseEvent("dblclick", {bubbles:true}));
    if (${JSON.stringify(action)} === "menu") row.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:215,clientY:120}));
    return true;
  })()`);
}

async function search(web, name) {
  await waitFor(() => web.evalJs("Boolean(document.querySelector('.search input'))"), "File browser not visible.");
  await web.evalJs(`(() => {
    const node=document.querySelector('.search input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(node,${JSON.stringify(name)});
    node.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
}

async function openAssets(web, remote, folder) {
  await web.evalJs(`localStorage.setItem("activeRemote",${JSON.stringify(remote)}); localStorage.setItem("fileLayout","list"); location.reload(); true`);
  await search(web, folder);
  await waitFor(() => rows(web, folder, "open"), "The approved QA folder was not visible.");
  await waitFor(() => rows(web, "assets", "open"), "The QA assets folder was not visible.");
  await waitFor(() => rows(web, "preview-video.mp4"), "The QA video was not visible.");
}

async function listen(web) {
  await web.evalJs(`(async () => {
    if (window.__adBenchListener != null) return;
    const runtime=window.__TAURI_INTERNALS__;
    const matches=job=>{
      const test=window.__adBench;
      if (!test) return false;
      return (job.request.destination.location?.path || job.request.destination.path)===test.destination;
    };
    const handler=runtime.transformCallback(({payload:job})=>{
      if (!matches(job)) return;
      const test=window.__adBench;
      if (job.status==="running" && test.running==null) test.running=performance.now();
      if(job.status==="running" && job.progress.bytes > 0) {
        const now=performance.now();
        test.firstData ??= now;
        if(job.progress.totalBytes > 0) {
          if(job.progress.bytes >= job.progress.totalBytes / 2) test.halfData ??= now;
          if(job.progress.bytes >= job.progress.totalBytes) test.payloadFinished ??= now;
        }
      }
      const video=document.querySelector(".preview-video");
      if (video && video.currentTime > (test.played || 0)) test.played=video.currentTime;
      test.thumbnails=Math.max(test.thumbnails || 0,document.querySelectorAll('.file-thumbnail img').length);
      if (!["queued","preparing","running"].includes(job.status)) {
        test.finished=performance.now();
        test.job={status:job.status,bytes:job.progress.bytes,errors:job.progress.errors,logs:job.logs.length,backend:job.elapsedSeconds};
      }
    });
    window.__adBenchListener=await runtime.invoke("plugin:event|listen",{event:"transfer-changed",target:{kind:"Any"},handler});
  })()`);
}

async function run() {
  const env = process.env;
  const folder = env.RTM_FEATURE_FIXTURE;
  const localRemote = env.RTM_PERFORMANCE_LOCAL_ROOT;
  const plainVideo = env.RTM_PERFORMANCE_PLAIN_VIDEO === "1";
  assert.match(folder ?? "", /^AlirDrive-FeatureQA-[a-f0-9]+$/);
  const before = await desktop(9248, resolve(env.RTM_BASELINE_PROFILE), Number(env.RTM_BASELINE_PID));
  const after = await desktop(9247, resolve(env.RTM_CANDIDATE_PROFILE), Number(env.RTM_CANDIDATE_PID));
  const profileSettings = new Map();
  const only = env.RTM_PERFORMANCE_TRIALS === "quick";
  let direct;
  try {
    const baselineBundle = await before.evalJs("[...document.scripts].some(s=>s.src.includes('index-Ck_A__5V.js'))");
    assert(baselineBundle, "The baseline WebView is not running the archived v0.3.2 frontend.");
    const [baselineAccounts, candidateAccounts] = await Promise.all([before.call("remotes"), after.call("remotes")]);
    const account = baselineAccounts[0]?.name;
    assert((localRemote ? account === "fixture-a" : account?.startsWith("gdrive-")) &&
      candidateAccounts.some(entry => entry.name === account));
    direct = { account, profile: after.profile, exe: after.engine.executable };
    assert.equal(resolve(before.engine.executable), resolve(after.engine.executable));
    if (!localRemote) {
      const info = await after.call("account", { name: account });
      const requiredMiB = plainVideo ? 420 : 1250;
      assert(info.unlimited || (info.quota?.free ?? 0) > requiredMiB * MiB, "The QA account lacks quota for repeated matched trials.");
    }
    for (const web of [before, after]) {
      assert(!(await web.call("transfer_jobs")).some(job => active(job.status)), "Finish prior QA transfers.");
      profileSettings.set(web, await web.call("get_settings"));
    }

    const previousKey = env.RTM_PERFORMANCE_RESUME;
    if (previousKey) assert.match(previousKey, /^AlirDrive-UploadQA-[a-f0-9]{12}$/);
    const key = previousKey || "AlirDrive-UploadQA-" + randomBytes(6).toString("hex");
    const out = join(root, key);
    const small = join(out, "small");
    await mkdir(small, { recursive: true });
    const video = resolve("src-tauri/target/qa-preview-sharing/preview-video.mp4");
    const smallPaths = [];
    for (let index = 0; index < 20; index++) {
      const path = join(small, "fixture-" + String(index).padStart(2, "0") + ".bin");
      if (!previousKey) await writeFile(path, randomBytes(64 * 1024), { flag: "wx" });
      smallPaths.push(path);
    }
    const inputs = { video: [video], small: smallPaths };
    const expected = {};
    for (const [workload, paths] of Object.entries(inputs)) {
      expected[workload] = await Promise.all(paths.map(async path => {
        const value = await readFile(path);
        return { name: basename(path), bytes: value.length, md5: hex("md5", value), sha256: hex("sha256", value) };
      }));
    }
    if (!previousKey) await after.call("new_folder", { location: { remote: account, path: "" }, name: key });
    console.log("Performance QA folder: " + key);
    const report = join(out, "results.jsonl");
    const outcomes = previousKey
      ? (await readFile(report, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
      : [];
    // The first successful baseline plain upload always uses the canonical path.
    const downloads = new Map(outcomes.filter(row => row.action === "upload" && row.build === "baseline" &&
      row.condition === "plain" && row.round === 1).map(row => [
      row.workload, row.cloudPath ?? (key + "/baseline-plain-" + row.workload + "-1" + (row.workload === "video" ? ".mp4" : "")),
    ]));
    async function setup(web, condition, bandwidthKib) {
      const settings = profileSettings.get(web);
      const common = { ...settings, concurrency: 2, filesPerJob: 4, bandwidthKib,
        driveChunkMib: 32, retries: 3, timeoutSeconds: 60, language: "en" };
      if (web === after) {
        const competing = condition === "stream" || condition === "thumbnails";
        Object.assign(common, { prioritizeTransfers: !competing, previewCacheMib: 0, previewThumbnails: competing });
      }
      await web.call("save_settings", { settings: common });
      if (condition === "plain") {
        await web.evalJs(`[...document.querySelectorAll('.side-nav button')].find(el=>/^Transfers?$/.test(el.textContent.trim()))?.click(); true`);
      } else {
        await openAssets(web, account, folder);
        if (condition === "sharing") {
          await rows(web, "preview-video.mp4", "menu");
          await waitFor(() => web.evalJs(`(() => {
            const button=[...document.querySelectorAll('[role=menuitem]')].find(el=>el.textContent.trim()==='Share');
            if(!button)return false;button.click();return true;
          })()`), "Could not open the sharing dialog.");
          await waitFor(() => web.evalJs("Boolean(document.querySelector('.sharing-dialog'))"), "Permissions did not load.");
        } else if (condition === "stream") {
          await rows(web, "preview-video.mp4", "open");
          await waitFor(() => web.evalJs("Boolean(document.querySelector('.preview-video'))"), "The video preview did not open.");
          await web.evalJs("document.querySelector('.preview-video').play().then(()=>true)");
          await waitFor(() => web.evalJs("document.querySelector('.preview-video')?.currentTime > 0"), "Video did not stream.");
        }
      }
      await listen(web);
    }

    async function trial(build, condition, workload, round, action = "upload") {
      if (outcomes.some(row => row.build === build && row.condition === condition && row.workload === workload
        && row.round === round && row.action === action)) return;
      const web = build === "baseline" ? before : after;
      const bandwidth = localRemote ? (workload === "video" ? 4096 : 128) : 0;
      await setup(web, condition, bandwidth);
      const directory = workload === "small";
      const sourcePath = directory ? small : video;
      const baseName = build + "-" + condition + "-" + workload + "-" + round;
      const folderName = previousKey ? baseName + "-" + randomBytes(3).toString("hex") : baseName;
      const cloudPath = key + "/" + folderName + (directory ? "" : ".mp4");
      const localPath = join(out, "download-" + folderName + (directory ? "" : ".mp4"));
      const source = action === "upload" ? local(sourcePath) : cloud(account, downloads.get(workload));
      const destination = action === "upload" ? cloud(account, cloudPath) : local(localPath);
      const target = action === "upload" ? cloudPath : localPath;
      const stop = join(out, folderName + "-" + action + ".probe-stop");
      const watcher = probe("app", ["-AppPid", String(web.pid), "-RunName", key + "/", "-StopFile", stop,
        "-ExpectedBandwidth", String(bandwidth), "-ActivateQaWindow"]);
      let payload;
      let usage;
      try {
        await Promise.race([watcher.ready, watcher.finished]);
        await web.evalJs(`(async () => {
          const runtime=window.__TAURI_INTERNALS__;
          window.__adBench={ destination:${JSON.stringify(target)}, started:performance.now() };
          if (${JSON.stringify(condition)}==="thumbnails") {
            document.querySelector('button[aria-label="Grid view"]')?.click();
          }
          if (${JSON.stringify(action)}==="upload") await runtime.invoke("inspect_local",{paths:[${JSON.stringify(sourcePath)}]});
          await runtime.invoke("enqueue_transfers",{requests:[${JSON.stringify({source,destination,directory,action:"copy",conflict:"fail"})}]});
          return true;
        })()`);
        payload = await waitFor(() => web.evalJs("window.__adBench?.finished ? window.__adBench : null"),
          "The benchmark transfer did not finish.", 600_000);
        assert.equal(payload.job.status, "completed");
        await writeFile(stop, "");
        usage = await watcher.finished;
      } finally {
        await writeFile(stop, "");
        await watcher.finished.catch(() => {});
        if (condition === "sharing" || condition === "stream") {
          await web.evalJs("document.querySelector('dialog .dialog-header button')?.click(); true").catch(() => {});
        }
      }
      const desired = expected[workload];
      if (action === "upload") {
        if (localRemote) {
          for (const file of desired) {
            const path = resolve(localRemote, cloudPath, ...(directory ? [file.name] : []));
            assert.equal(hex("sha256", await readFile(path)), file.sha256);
          }
        } else if (directory) {
          const values = await probe("inspect", ["-Profile", direct.profile, "-Executable", direct.exe,
            "-Remote", account, "-Destination", cloudPath]).finished;
          const actual = values.map(file => ({ name: file.Name, bytes: file.Size, md5: file.Hashes?.md5 }))
            .sort((a, b) => a.name.localeCompare(b.name));
          assert.deepEqual(actual, desired.map(({ name, bytes, md5 }) => ({ name, bytes, md5 })));
        } else {
          const file = await probe("inspect", ["-Profile", direct.profile, "-Executable", direct.exe,
            "-Remote", account, "-Destination", cloudPath, "-InspectFile"]).finished;
          assert.equal(file.Size, desired[0].bytes);
          assert.equal(file.Hashes?.md5, desired[0].md5);
        }
        if (!downloads.has(workload)) downloads.set(workload, cloudPath);
      } else {
        for (const file of desired) assert.equal(hex("sha256", await readFile(directory ? join(localPath, file.name) : localPath)), file.sha256);
      }
      const bytes = desired.reduce((sum, file) => sum + file.bytes, 0);
      const wall = (payload.finished - payload.started) / 1000;
      const result = { build, condition, workload, round, action, bytes, wall, cloudPath, bandwidth, throughputMiBs: bytes / MiB / wall,
        preparation: payload.running == null ? null : (payload.running - payload.started) / 1000,
        thumbnailCount: payload.thumbnails || 0, videoPlayedTo: payload.played || 0,
        errors: payload.job.errors, observedJobLogs: payload.job.logs, hashVerified: desired.length, ...usage };
      assert(usage.observedChunkMiB === 32, "Rclone was not observed using the pinned chunk size.");
      assert(usage.cpuSeconds >= 0 && usage.peakTreePrivateMiB > 0);
      if (condition === "thumbnails") assert(result.thumbnailCount > 0, "No real thumbnails appeared during the transfer.");
      if (condition === "stream") assert(result.videoPlayedTo > 0, "No media played during the transfer.");
      await appendFile(report, JSON.stringify(result) + "\n");
      outcomes.push(result);
      console.log([action, workload, build, condition, round, wall.toFixed(2) + " s",
        result.throughputMiBs.toFixed(3) + " MiB/s", "verified=" + result.hashVerified].join(" | "));
    }

    const cases = [["baseline", "plain"], ["feature", "plain"]];
    if (!localRemote && !plainVideo) cases.push(["feature", "sharing"], ["feature", "thumbnails"], ["feature", "stream"]);
    for (const workload of (plainVideo ? ["video"] : ["video", "small"])) {
      const rounds = only ? 1 : 3;
      for (let round = 0; round < rounds; round++) {
        const rotation = cases.slice(round).concat(cases.slice(0, round));
        for (const [build, condition] of rotation) await trial(build, condition, workload, round + 1);
      }
      if (!only) {
        const noisy = new Set(cases.filter(([build, condition]) => {
          const elapsed = outcomes.filter(row => row.build === build && row.condition === condition && row.workload === workload && row.action === "upload").map(row => row.wall);
          return (Math.max(...elapsed) - Math.min(...elapsed)) / median(elapsed) > 0.03;
        }).map(([build, condition]) => build + condition));
        if (noisy.size) {
          noisy.add("baselineplain");
          noisy.add("featureplain");
          for (let round = 4; round <= 5; round++) {
            const order = round === 4 ? [...cases].reverse() : cases;
            for (const [build, condition] of order) {
              if (noisy.has(build + condition)) await trial(build, condition, workload, round);
            }
          }
        }
        for (let round = 1; round <= (localRemote || plainVideo ? 0 : 3); round++) {
          for (const variant of round % 2 ? ["baseline", "feature"] : ["feature", "baseline"]) {
            await trial(variant, "plain", workload, round, "download");
          }
        }
      }
    }
    assert((await stat(report)).size > 0);
    console.log("Sanitized benchmark report: " + report);
  } finally {
    for (const [web, settings] of profileSettings) await web.call("save_settings", { settings }).catch(() => {});
    before.socket.close();
    after.socket.close();
  }
}

export { desktop, openAssets, listen, median, rows, waitFor };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "--serve") serveAssets();
  else await run();
}
