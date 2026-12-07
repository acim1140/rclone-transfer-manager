import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const architecture = process.env.TAURI_ENV_ARCH === "aarch64" ? "aarch64" : "x86_64";
const cargo = spawnSync("cargo", [
  "metadata", "--locked", "--format-version", "1", "--manifest-path", "src-tauri/Cargo.toml",
  "--filter-platform", architecture + "-pc-windows-msvc",
], { cwd: root, encoding: "utf8", maxBuffer: 24 * 1024 * 1024 });
if (cargo.error) throw cargo.error;
if (cargo.status !== 0) throw new Error(cargo.stderr);

const metadata = JSON.parse(cargo.stdout);
const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
const linked = new Set();
function follow(id) {
  if (linked.has(id)) return;
  linked.add(id);
  for (const dependency of nodes.get(id)?.deps ?? []) {
    if (dependency.dep_kinds.some(kind => kind.kind !== "dev")) follow(dependency.pkg);
  }
}
follow(metadata.resolve.root);

const notices = new Map();
const components = [];
function collect(name, version, license, directory, additionalFiles = []) {
  const listed = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^(license|licence|notice|copying|copyright)([._ -]|$)/i.test(entry.name))
    .map(entry => entry.name);
  const references = [];
  for (const path of new Set([...listed, ...additionalFiles])) {
    const content = readFileSync(join(directory, path), "utf8").trim();
    if (!content) continue;
    const identifier = createHash("sha256").update(content).digest("hex").slice(0, 16);
    notices.set(identifier, content);
    references.push(path + " [" + identifier + "]");
  }
  components.push(name + " " + version + " | " + (license ?? "See license file") +
    (references.length ? " | " + references.join(", ") : ""));
}

for (const pkg of metadata.packages.filter(pkg => pkg.source && linked.has(pkg.id))) {
  collect(pkg.name, pkg.version, pkg.license, dirname(pkg.manifest_path), pkg.license_file ? [pkg.license_file] : []);
}
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
for (const [directory, pkg] of Object.entries(lock.packages)) {
  if (!directory || pkg.dev) continue;
  const path = join(root, directory);
  if (pkg.optional && !existsSync(join(path, "package.json"))) continue;
  const manifest = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
  collect(manifest.name, pkg.version, manifest.license, path);
}

const text = [
  "AlirDrive — third-party attributions",
  "Rclone v1.76.0 is distributed under the MIT license in COPYING.",
  "Package versions and source locations are recorded in the repository lockfiles.",
  "",
  ...components.sort(),
  "",
  ...[...notices.entries()].flatMap(([id, content]) => ["[" + id + "]", content, ""]),
];
const destination = join(root, "src-tauri/resources/rclone/THIRD-PARTY.txt");
const content = text.join("\n");
if (!existsSync(destination) || readFileSync(destination, "utf8") !== content) {
  writeFileSync(destination, content);
}
