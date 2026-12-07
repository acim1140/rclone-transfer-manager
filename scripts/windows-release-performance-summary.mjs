import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { median } from "./windows-feature-performance.mjs";

const sorted = values => [...values].sort((a, b) => a - b);
function describe(values) {
  if (!values.length) return null;
  const center = median(values);
  return { n: values.length, median: center, min: Math.min(...values), max: Math.max(...values),
    mad: median(values.map(value => Math.abs(value - center))) };
}

// Two-sided distribution-free interval for a population median, assuming independent pairs.
function medianInterval(values) {
  const order = sorted(values);
  const n = order.length;
  let term = 2 ** -n;
  let tail = 0;
  let interval = null;
  for (let index = 0; index < Math.floor(n / 2); index++) {
    tail += term;
    const confidence = 1 - 2 * tail;
    if (confidence < 0.95) break;
    interval = { lower: order[index], upper: order[n - 1 - index], confidence };
    term *= (n - index) / (index + 1);
  }
  return interval;
}

for (const file of process.argv.slice(2)) {
  const data = (await readFile(file, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const valid = data.filter(row => !row.protocolIssue);
  const plan = JSON.parse(await readFile(join(dirname(file), "conditions.json"), "utf8"));
  const out = { file, phase: plan.phase, plannedRounds: plan.rounds, fileChecks: data.reduce((sum,row) => sum + row.verified, 0),
    protocolIssues: data.filter(row => row.protocolIssue).map(({ workload, build, round, protocolIssue }) => ({ workload, build, round, protocolIssue })),
    workloads: {} };
  for (const workload of plan.workloads) {
    const rows = valid.filter(row => row.workload === workload);
    const groups = {};
    for (const name of new Set(rows.map(row => row.build + "/" + row.condition))) {
      const entries = rows.filter(row => row.build + "/" + row.condition === name);
      const fields = ["wall", "startup", "actual", "firstData", "halfData", "payloadFinished", "mibPerSec", "cpu", "privateMiB", "enginePrivateMiB"];
      groups[name] = Object.fromEntries(fields.map(field => [field, describe(entries.map(row => row[field]).filter(Number.isFinite))]));
    }
    const pairs = rows.filter(row => row.build === "candidate" && row.condition === "plain").flatMap(candidate => {
      const base = rows.find(row => row.build === "baseline" && row.round === candidate.round);
      return base ? [{ round: candidate.round, change: 100 * (candidate.wall / base.wall - 1) }] : [];
    });
    const paired = pairs.map(row => row.change);
    const interval = medianInterval(paired);
    const gate = pairs.length < 10 || !interval ? "incomplete" : interval.upper <= 3 ? "within target" :
      interval.lower > 3 ? "above target" : "inconclusive";
    out.workloads[workload] = { groups, pairs, paired: describe(paired), interval, gate, appOptions: [...new Set(rows.map(row=>row.args).filter(Boolean))],
      candidatePreview: rows.filter(row=>row.preview).map(({ condition, round, preview, idlePreview, serverStarted }) =>
        ({ condition, round, preview, idlePreview, serverStarted })) };
  }
  console.log(JSON.stringify(out, null, 2));
}
