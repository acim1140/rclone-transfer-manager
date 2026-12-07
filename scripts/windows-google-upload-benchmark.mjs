import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { firefoxQa } from "./windows-firefox-upload-qa.mjs";

const MiB = 1024 ** 2;
const chunks = [32, 8, 64, 16, 128, 256];
const largeMiB = chunk => chunk <= 32 ? 33 : chunk + 1;
const probeScript = join(dirname(fileURLToPath(import.meta.url)), "windows-upload-probe.ps1");
const firefoxScript = join(dirname(probeScript), "windows-firefox-upload-qa.ps1");

export function probe(mode, args) {
  const script = mode === "firefox" ? [firefoxScript] : [probeScript, "-Mode", mode];
  const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ...script,
    ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", data => { diagnostic += data; });
  let readySignal;
  const ready = new Promise(resolveReady => { readySignal = resolveReady; });
  child.stdout.setEncoding("utf8").on("data", data => {
    output += data;
    if (output.startsWith("READY")) readySignal();
  });
  const finished = new Promise((resolveResult, reject) => {
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) reject(new Error("The " + mode + " upload probe failed (code " + code + "). " +
        (diagnostic.match(/Probe error at line \d+ \(\w+\)\./)?.[0] ?? "") + " " +
        (diagnostic.match(/Win32 status \d+\./)?.[0] ?? "") + " " +
        (diagnostic.match(/Firefox QA: [^\r\n]+/)?.[0] ?? "")));
      else {
        try { resolveResult(JSON.parse(output.replace(/^READY\r?\n/, "").trim())); }
        catch { reject(new Error("The upload probe did not return a valid measurement.")); }
      }
    });
  });
  return { ready, finished };
}

async function makeFixtures(root, sizes) {
  const large = new Map();
  const small = join(root, "small");
  await mkdir(small, { recursive: true });
  for (const size of new Set(sizes)) {
    const path = join(root, "large-" + size + ".bin");
    large.set(size, path);
    const big = await open(path, "wx");
    try {
      for (let i = 0; i < size; i++) await big.write(randomBytes(MiB));
    } finally { await big.close(); }
  }
  const paths = Array.from({ length: 40 }, (_, i) => join(small, "sample-" + (i + 1) + ".bin"));
  await Promise.all(paths.map(path => writeFile(path, randomBytes(64 * 1024), { flag: "wx" })));
  return { large, small, paths };
}

const remote = (name, path) => ({ kind: "remote", location: { remote: name, path } });
const local = path => ({ kind: "local", path });

export async function benchmarkUploads({ profile, engine, accounts, call, evaluate, until, tune = false, compare = false }) {
  const appPid = Number(process.env.RTM_UPLOAD_APP_PID);
  assert(Number.isInteger(appPid) && appPid > 0, "Set RTM_UPLOAD_APP_PID to the isolated QA process.");
  const original = await call("get_settings");
  assert.equal(original.configPath, "", "Use the app-managed encrypted QA configuration.");
  assert(!(await call("transfer_jobs")).some(job => ["queued", "preparing", "running"].includes(job.status)),
    "The QA queue must be idle before benchmarking.");
  const available = [];
  for (const [index, account] of accounts.entries()) {
    assert(/^gdrive-[A-Za-z0-9_-]+$/.test(account.name), "A QA account has an unexpected identifier format.");
    const info = await call("account", { name: account.name });
    console.log("QA upload capacity: " + (info.unlimited ? "unlimited" : info.quota?.free != null
      ? Math.floor(info.quota.free / MiB) + " MiB free" : "unknown") +
      "; identity error=" + Boolean(info.identityError) + "; quota error=" + Boolean(info.quotaError));
    available.push({ name: account.name, slot: index + 1,
      remaining: info.unlimited ? Infinity : (info.quota?.free ?? 0) - 64 * MiB });
  }
  const compareRoot = resolve("src-tauri/target/upload-comparison-v032");
  const video = join(compareRoot, "upload-qa-video.mp4");
  const videoBytes = compare ? (await stat(video)).size : 0;
  const plan = (tune || compare ? [32] : chunks).map(chunk => {
    const pairBytes = compare ? 12 * (videoBytes + 40 * 64 * 1024) : (tune ? 30 : 2 * largeMiB(chunk) + 5) * MiB;
    const account = compare ? available.find(entry => entry.slot === 1 && entry.remaining >= pairBytes)
      : available.find(entry => entry.remaining >= pairBytes);
    assert(account, "The approved QA drives lack capacity for every matched CLI/app pair.");
    account.remaining -= pairBytes;
    return { chunk, account };
  });
  const savedTag = compare ? process.env.RTM_UPLOAD_COMPARISON_TAG : undefined;
  if (savedTag) assert.match(savedTag, /^AlirDrive-UploadQA-[a-f0-9]{12}$/);
  const tag = savedTag || "AlirDrive-UploadQA-" + randomBytes(6).toString("hex");
  const out = compare ? join(compareRoot, tag) : resolve("src-tauri/target/upload-benchmark", tag);
  for (const { chunk, account } of plan) {
    const verify = await probe("verify", ["-Profile", profile, "-Executable", engine.executable,
      "-Remote", account.name, "-Chunk", String(chunk)]).finished;
    assert.equal(verify.effectiveChunkMiB, chunk);
  }
  const fixtures = savedTag ? {
    small: join(out, "small"),
    paths: Array.from({ length: 40 }, (_, index) => join(out, "small", "sample-" + (index + 1) + ".bin")),
  } : await makeFixtures(out, tune || compare ? [] : plan.map(entry => largeMiB(entry.chunk)));
  const resultPath = join(out, "results.jsonl");
  if (!savedTag) {
    for (const account of new Set(plan.map(entry => entry.account))) {
      await call("new_folder", { location: { remote: account.name, path: "" }, name: tag });
    }
  }
  console.log("Google QA benchmark folder: " + tag);
  console.log("Results: " + resultPath);
  await evaluate(`[...document.querySelectorAll('.side-nav button')].find(b => /^(Transfers|Transfer)$/.test(b.textContent.trim()))?.click()`);
  await evaluate(`(async () => {
    const runtime = window.__TAURI_INTERNALS__;
    const event = "transfer-changed";
    const handler = runtime.transformCallback(({payload: job}) => {
      const run = window.__uploadBenchmark;
      const path = job.request.destination.location?.path;
      if (!run || !(path === run.path || path?.startsWith(run.path + "/"))) return;
      const now = performance.now();
      if (job.status === "running" && run.running == null) run.running = now;
      const final = !["queued", "preparing", "running"].includes(job.status);
      run.jobs[job.id] = { status: job.status, p: job.progress, retries: job.logs.filter(line => line.includes("retrying") || (line.includes("Attempt ") && line.includes("failed"))).length };
      if (job.status === "running" && job.progress.speed > 0 && run.count === 1) {
        run.samples.push({ t: (now - run.running) / 1000, bytes: job.progress.bytes, speed: job.progress.speed });
      }
      if (final && Object.values(run.jobs).filter(j => !["queued", "preparing", "running"].includes(j.status)).length === run.count) run.ended = now;
    });
    window.__uploadBenchmarkListener = await runtime.invoke("plugin:event|listen", {event, target:{kind:"Any"}, handler});
  })()`);

  async function runApp(path, paths, requests) {
    const stopFile = join(out, "app-" + randomBytes(4).toString("hex") + ".probe-stop");
    const observed = probe("app", ["-AppPid", String(appPid), "-RunName", path, "-StopFile", stopFile]);
    try {
      await Promise.race([observed.ready, observed.finished, delay(15_000).then(() => { throw new Error("The app sampler did not start."); })]);
      await evaluate(`(async () => {
        const runtime = window.__TAURI_INTERNALS__;
        window.__uploadBenchmark = { path: ${JSON.stringify(path)}, count: ${requests.length}, jobs:{},
          samples:[], started:performance.now(), startedAt:Date.now() };
        await runtime.invoke("inspect_local", {paths:${JSON.stringify(paths)}});
        await runtime.invoke("enqueue_transfers", { requests:${JSON.stringify(requests)} });
      })()`);
      const result = await until(() => evaluate("window.__uploadBenchmark?.ended ? window.__uploadBenchmark : null"),
        "The upload benchmark did not finish in AlirDrive.", 1_080_000);
      const jobs = Object.values(result.jobs);
      assert(jobs.every(job => job.status === "completed"), "An AlirDrive benchmark upload failed.");
      await writeFile(stopFile, "");
      const metrics = await observed.finished;
      return {
        ...metrics,
        startedAt: result.startedAt,
        elapsedSeconds: (result.ended - result.started) / 1000,
        prepareSeconds: (result.running - result.started) / 1000,
        bytes: jobs.reduce((sum, job) => sum + job.p.bytes, 0),
        transfers: jobs.reduce((sum, job) => sum + job.p.transfers, 0),
        errors: jobs.reduce((sum, job) => sum + job.p.errors, 0),
        retries: jobs.reduce((sum, job) => sum + job.retries, 0),
        samples: result.samples,
      };
    } finally {
      await writeFile(stopFile, "");
      await observed.finished.catch(() => {});
    }
  }

  async function record(label, workload, chunk, account, expectedBytes, data) {
    const stats = data.samples ?? [];
    const last = stats.at(-1);
    const row = {
      mode: label, workload, chunkMiB: chunk, qaAccount: account.slot, expectedBytes, ...data,
      bytes: data.bytes ?? last?.bytes, transfers: data.transfers ?? last?.transfers, errors: data.errors ?? last?.errors,
      throughputMiBs: expectedBytes / MiB / data.elapsedSeconds,
    };
    assert.equal(row.bytes, expectedBytes, "Rclone final byte count did not match the fixture.");
    await appendFile(resultPath, JSON.stringify(row) + "\n");
    console.log([label, workload, chunk + " MiB", "QA " + account.slot, row.elapsedSeconds.toFixed(2) + " s",
      row.throughputMiBs.toFixed(2) + " MiB/s", (row.peakEnginePrivateMiB ?? row.peakTreePrivateMiB).toFixed(1) + " MiB private commit",
      "retries=" + (row.retries ?? "unavailable")].join(" | "));
  }

  async function runComparison(browser) {
    const firefoxPid = Number(process.env.RTM_UPLOAD_FIREFOX_PID);
    assert(Number.isInteger(firefoxPid) && firefoxPid > 0, "Set RTM_UPLOAD_FIREFOX_PID to the signed-in Firefox QA process.");
    const { account } = plan[0];
    const cliBase = ["-Profile", profile, "-Executable", engine.executable, "-Remote", account.name];
    const root = { remote: account.name, path: tag };
    const methods = ["firefox", "cli", "app"];
    const manifests = new Map();
    for (const [workload, sources] of [["large", [video]], ["small", fixtures.paths]]) {
      const records = await Promise.all(sources.map(async source => {
        const data = await readFile(source);
        return { name: basename(source), bytes: data.length, md5: createHash("md5").update(data).digest("hex") };
      }));
      manifests.set(workload, records.sort((a, b) => a.name.localeCompare(b.name)));
    }
    const runs = [];
    const partialPath = join(out, "pending-verification.jsonl");
    const readRows = async path => (await readFile(path, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
      return "";
    })).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const pending = await readRows(partialPath);
    const done = await readRows(resultPath);
    const measured = run => done.some(row => row.round === run.round && row.workload === run.workload && row.mode === run.method);
    const inspect = name => probe("inspect", [...cliBase, "-Destination", tag + "/" + name]).finished;
    const existingFolders = await call("browse", { location: root });
    for (const workload of ["large", "small"]) {
      for (let round = 0; round < 4; round++) {
        const order = methods.slice(round % methods.length).concat(methods.slice(0, round % methods.length));
        for (const method of order) {
          const trial = { round: round + 1, workload, method };
          const base = "upload-qa-" + tag.split("-").at(-1) + "-" + trial.round + "-" + workload + "-" + method;
          const recovered = pending.find(row => row.name === base || row.name.startsWith(base + "-"));
          let name = recovered?.name ?? base;
          if (!measured(trial)) {
            const exists = existingFolders.some(entry => entry.Name === name && entry.IsDir);
            if (!recovered && exists && (await inspect(name)).length) name += "-retry-" + randomBytes(3).toString("hex");
            if (!exists || name !== (recovered?.name ?? base)) await call("new_folder", { location: root, name });
          }
          runs.push({ ...trial, name });
        }
      }
    }
    const folders = await call("browse", { location: root });
    await call("save_settings", { settings: {
      ...original, driveChunkMib: 32, bandwidthKib: 0, concurrency: 2, filesPerJob: 4, retries: 3, timeoutSeconds: 60,
    } });
    async function prepareFirefox(run) {
      const folder = folders.find(entry => entry.Name === run.name && entry.IsDir);
      assert.match(folder?.ID ?? "", /^[A-Za-z0-9_-]{8,128}$/);
      const upload = await browser.prepare(folder.ID, run.name, run.workload === "small" ? fixtures.paths : [video]);
      const stopFile = join(out, run.name + "-" + randomBytes(3).toString("hex") + ".probe-stop");
      const sampler = probe("firefox", ["-ProcessId", String(firefoxPid), "-StopFile", stopFile]);
      await Promise.race([sampler.ready, sampler.finished]);
      return async () => {
        try {
          const result = await upload();
          await writeFile(stopFile, "");
          return { ...result, ...await sampler.finished, firefoxVersion: browser.version };
        } finally {
          await writeFile(stopFile, "");
          await sampler.finished.catch(() => {});
        }
      };
    }
    function start(run) {
      const path = tag + "/" + run.name;
      const directory = run.workload === "small";
      const source = directory ? fixtures.small : video;
      const destination = path + "/" + basename(source);
      if (run.method === "cli") {
        const args = [...cliBase, "-Chunk", "32", "-Source", source, "-Destination", destination];
        if (directory) args.push("-Directory");
        return probe("cli", args);
      }
      return { finished: runApp(destination, [source], [{
        source: local(source), destination: remote(account.name, destination), directory, action: "copy", conflict: "fail",
      }]) };
    }
    async function verifyAndRecord(run, result) {
      const listing = await inspect(run.name);
      const files = listing.map(file => ({ name: file.Name, bytes: file.Size, md5: file.Hashes?.md5 }));
      files.sort((a, b) => a.name.localeCompare(b.name));
      const expected = manifests.get(run.workload);
      assert.deepEqual(files, expected, "Drive's byte counts or MD5 hashes did not match the fixture manifest.");
      const total = expected.reduce((sum, entry) => sum + entry.bytes, 0);
      await record(run.method, run.workload, 32, account, total, {
        ...result, bytes: total, round: run.round, simultaneous: run.round === 4, md5Verified: files.length, destination: run.name,
      });
    }
    for (const run of runs.filter(run => run.round < 4 && !measured(run))) {
      let result = pending.find(row => row.name === run.name)?.result;
      if (!result) {
        result = run.method === "firefox" ? await (await prepareFirefox(run))() : await start(run).finished;
        await appendFile(partialPath, JSON.stringify({ name: run.name, result }) + "\n");
      }
      await verifyAndRecord(run, result);
    }
    for (const workload of ["large", "small"]) {
      const concurrent = runs.filter(run => run.round === 4 && run.workload === workload);
      if (concurrent.every(measured)) continue;
      const unfinished = concurrent.filter(run => !measured(run));
      const recovered = unfinished.map(run => pending.find(row => row.name === run.name));
      if (recovered.every(Boolean)) {
        for (const [index, run] of unfinished.entries()) await verifyAndRecord(run, recovered[index].result);
        continue;
      }
      assert(concurrent.every(run => !measured(run)), "A partial competitive run needs fresh destinations.");
      const web = concurrent.find(run => run.method === "firefox");
      const upload = await prepareFirefox(web);
      const others = concurrent.filter(run => run !== web);
      const results = await Promise.all([upload(), ...others.map(run => start(run).finished)]);
      await appendFile(partialPath, [web, ...others].map((run, index) =>
        JSON.stringify({ name: run.name, result: results[index] })).join("\n") + "\n");
      for (const [index, run] of [web, ...others].entries()) await verifyAndRecord(run, results[index]);
    }
    console.log("Comparison complete. Verified test files remain in the isolated Google QA folder.");
  }

  try {
    if (compare) {
      const browser = await firefoxQa();
      try { return await runComparison(browser); }
      finally { await browser.close(); }
    }
    if (tune) {
      const { account } = plan[0];
      const bytes = 40 * 64 * 1024;
      for (const [index, files] of [4, 8, 8, 4].entries()) {
        const path = tag + "/small-parallel-" + (index + 1);
        await call("save_settings", { settings: {
          ...original, driveChunkMib: 32, bandwidthKib: 0, concurrency: 2, filesPerJob: files, retries: 3, timeoutSeconds: 60,
        } });
        const result = await runApp(path, [fixtures.small], [{
          source: local(fixtures.small), destination: remote(account.name, path), directory: true, action: "copy", conflict: "fail",
        }]);
        await record("app", "small-folder-" + files, 32, account, bytes, result);
      }
      const selection = fixtures.paths.slice(0, 16);
      for (const [index, jobs] of [2, 4, 4, 2].entries()) {
        const folder = "selection-parallel-" + (index + 1);
        const path = tag + "/" + folder;
        await call("new_folder", { location: { remote: account.name, path: tag }, name: folder });
        await call("save_settings", { settings: {
          ...original, driveChunkMib: 32, bandwidthKib: 0, concurrency: jobs, filesPerJob: 4, retries: 3, timeoutSeconds: 60,
        } });
        const result = await runApp(path, selection, selection.map((file, position) => ({
          source: local(file), destination: remote(account.name, path + "/sample-" + (position + 1) + ".bin"),
          directory: false, action: "copy", conflict: "fail",
        })));
        await record("app", "small-selection-" + jobs, 32, account, selection.length * 64 * 1024, result);
      }
      console.log("Parallelism repetitions complete.");
      return;
    }
    for (const [index, { chunk, account }] of plan.entries()) {
      const cliBase = ["-Profile", profile, "-Executable", engine.executable, "-Remote", account.name];
      await call("save_settings", { settings: {
        ...original, driveChunkMib: chunk, bandwidthKib: 0, concurrency: 2, filesPerJob: 4, retries: 3, timeoutSeconds: 60,
      } });
      for (const workload of ["small", "large"]) {
        const directory = workload === "small";
        const source = directory ? fixtures.small : fixtures.large.get(largeMiB(chunk));
        const bytes = directory ? 40 * 64 * 1024 : largeMiB(chunk) * MiB;
        for (const mode of index % 2 ? ["app", "cli"] : ["cli", "app"]) {
          const path = tag + "/" + workload + "-" + chunk + "-" + mode + (directory ? "" : ".bin");
          if (mode === "cli") {
            const args = [...cliBase, "-Chunk", String(chunk), "-Source", source, "-Destination", path];
            if (directory) args.push("-Directory");
            await record(mode, workload, chunk, account, bytes, await probe("cli", args).finished);
          } else {
            const stats = await runApp(path, [source], [{
              source: local(source), destination: remote(account.name, path), directory, action: "copy", conflict: "fail",
            }]);
            assert.equal(stats.observedChunkMiB, chunk, "The app spawned with an unexpected Drive chunk size.");
            await record(mode, workload, chunk, account, bytes, stats);
          }
        }
      }
    }
    const account = plan[0].account;
    const selected = account.name;
    const path = tag + "/small-32-selection";
    await call("new_folder", { location: { remote: selected, path: tag }, name: "small-32-selection" });
    await call("save_settings", { settings: {
      ...original, driveChunkMib: 32, bandwidthKib: 0, concurrency: 2, filesPerJob: 4, retries: 3, timeoutSeconds: 60,
    } });
    await record("app", "small-selection", 32, account, 40 * 64 * 1024, await runApp(path, fixtures.paths,
      fixtures.paths.map((file, index) => ({
        source: local(file), destination: remote(selected, path + "/sample-" + (index + 1) + ".bin"),
        directory: false, action: "copy", conflict: "fail",
      }))));
    console.log("Benchmark complete. The disposable files remain in the isolated Google QA folder.");
  } finally {
    await call("save_settings", { settings: original });
    await evaluate(`(async () => {
      const event = "transfer-changed";
      const eventId = window.__uploadBenchmarkListener;
      window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener(event,eventId);
      await window.__TAURI_INTERNALS__.invoke("plugin:event|unlisten", {event,eventId});
      delete window.__uploadBenchmark;
    })()`);
  }
}
