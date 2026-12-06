#!/usr/bin/env node

// Measures the packages a repository's manifest declares from their C++ module source, and fails when the
// architecture got worse than the baseline the repository records.
//
//   node check_package_metrics.mjs [repository] [--update]
//
//   repository  the repository to measure; the current directory when left out
//   --update    record the current numbers as the baseline, and add them to the history
//
// The repository's .agent-skills.json says where things are, its paths relative to that file:
//
//   "package_metrics": {
//     "manifest": "docs/architecture/packages.json",       // its packages, each with an id, a path and a ring
//     "baseline": "docs/architecture/metrics_baseline.json",
//     "history": ".private/architecture/metrics_history.jsonl",
//     "sources": ["src"],                                   // where its code is
//     "module_prefix": "my_project",                        // a module named so is its own, even one no package owns
//     "ring_from_path": "src"                               // a package with no ring takes the folder below this one
//   }
//
// A package's ring is its own, or else the folder of its path below `ring_from_path`. A ring named core is the
// stable one. A module of another project, such as one this repository plugs into, counts as an outgoing dependency.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  compareToBaseline,
  countClasses,
  countConcreteDependencies,
  describeTrend,
  findIdentities,
  findStabilityViolations,
  findValuePrimitives,
  findZonePackages,
  meanDistanceByRing,
  measurePackages,
  readModuleUnit,
  readQuotedIncludes,
  stabilityTolerance,
  summarize
} from "./package_metrics.mjs";

const repository = resolve(process.argv.slice(2).find((argument) => !argument.startsWith("--")) ?? ".");
const isUpdate = process.argv.includes("--update");
const settingsPath = join(repository, ".agent-skills.json");
const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")).package_metrics : undefined;
if (!settings?.manifest || !settings?.baseline) {
  console.error(`[architecture] ${settingsPath} has no package_metrics entry with a manifest and a baseline`);
  process.exit(2);
}
const at = (path) => join(repository, path);
const languageModules = new Set(["std", "std.compat"]);
const skippedDirectories = new Set(["build", "dependencies", "examples", "external", "tests", "third_party", "vendor"]);

function sourceFiles(directory, found = []) {
  if (!existsSync(directory)) return found;
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (!skippedDirectories.has(entry) && !entry.startsWith(".")) sourceFiles(path, found);
    } else if (/\.(cppm|cpp|hpp|h)$/.test(entry)) {
      found.push(path);
    }
  }
  return found;
}

/** The ring of `item`: its own, else the folder below `ring_from_path` in its path. */
function ringOf(item) {
  if (item.ring) return item.ring;
  const prefix = `${settings.ring_from_path ?? "src"}/`;
  return item.path.startsWith(prefix) ? item.path.slice(prefix.length).split("/")[0] : undefined;
}

const manifest = JSON.parse(readFileSync(at(settings.manifest), "utf8"));
const declared = (manifest.packages ?? [])
  .filter((item) => item.path)
  .map((item) => ({ id: item.id, ring: ringOf(item), awaitingUse: item.awaitingUse, path: at(item.path) }));

// A nested package owns its files, so the longest matching path wins.
function ownerOf(file) {
  return declared
    .filter((item) => file.startsWith(`${item.path.replace(/\/$/, "")}/`))
    .reduce((best, item) => (best === null || item.path.length > best.path.length ? item : best), null);
}

const owned = (settings.sources ?? ["src"])
  .flatMap((root) => sourceFiles(at(root)))
  .map((file) => ({ file, owner: ownerOf(file), source: readFileSync(file, "utf8") }))
  .filter((unit) => unit.owner !== null);
const { primitives, errors: primitiveErrors } = findValuePrimitives(owned.map((unit) => unit.source));
const notCounted = new Set([...findIdentities(owned.map((unit) => unit.source)), ...primitives]);
const units = owned.map((unit) => ({ ...unit, ...readModuleUnit(unit.source), ...countClasses(unit.source, notCounted) }));

const packageOfModule = new Map(
  units.filter((unit) => unit.file.endsWith(".cppm") && unit.module).map((unit) => [unit.module, unit.owner.id])
);
const isOwnModule = (name) => settings.module_prefix !== undefined && (name === settings.module_prefix || name.startsWith(`${settings.module_prefix}.`));

// A quoted include names a file beside the includer, or the project file whose path ends with it.
function packageOfInclude(unit, included) {
  const beside = join(dirname(unit.file), included);
  const target =
    units.find((candidate) => candidate.file === beside) ??
    units.find((candidate) => candidate.file.endsWith(`/${included}`));
  return target?.owner.id;
}

const packages = new Map();
for (const unit of units) {
  const item = packages.get(unit.owner.id) ?? { id: unit.owner.id, uses: new Set(), external: new Set(), classes: 0, abstract: 0 };
  item.classes += unit.classes;
  item.abstract += unit.abstract;
  for (const imported of unit.imports) {
    const used = packageOfModule.get(imported);
    if (used && used !== item.id) item.uses.add(used);
    if (!used && !isOwnModule(imported) && !languageModules.has(imported)) item.external.add(imported);
  }
  for (const included of readQuotedIncludes(unit.source)) {
    const used = packageOfInclude(unit, included);
    if (used && used !== item.id) item.uses.add(used);
  }
  packages.set(item.id, item);
}

// A package the plan will use, but nothing uses yet, is not measured until something does.
const awaitingUse = new Set(declared.filter((item) => item.awaitingUse).map((item) => item.id));
const usedTooEarly = [...packages.values()]
  .filter((item) => !awaitingUse.has(item.id))
  .flatMap((item) => [...item.uses].filter((id) => awaitingUse.has(id)).map((id) => `${item.id} uses ${id}`));
const ringOfId = new Map(declared.map((item) => [item.id, item.ring]));
const measured = measurePackages(
  [...packages.values()]
    .filter((item) => !awaitingUse.has(item.id))
    .map(({ uses, external, ...item }) => ({
      ...item,
      external: external.size,
      dependsOn: [...uses].filter((id) => packages.has(id) && !awaitingUse.has(id))
    }))
);
const current = {
  meanDistanceByRing: meanDistanceByRing(measured, (id) => ringOfId.get(id)),
  stabilityViolations: findStabilityViolations(measured),
  concreteDependencies: countConcreteDependencies(measured, (id) => ringOfId.get(id) === "core"),
  ...findZonePackages(measured)
};
const baselinePath = at(settings.baseline);
const baseline = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : null;

console.log(`${relative(process.cwd(), repository) || "."}: ${manifest.title ?? ""}`);
console.log("package".padEnd(46), "in  out     I     A     D  abstract/classes");
for (const item of [...measured].sort((left, right) => (right.distance ?? -1) - (left.distance ?? -1))) {
  console.log(
    item.id.padEnd(46),
    String(item.fanIn).padStart(2),
    String(item.fanOut).padStart(4),
    item.instability.toFixed(2).padStart(5),
    (item.abstractness?.toFixed(2) ?? "-").padStart(5),
    (item.distance?.toFixed(2) ?? "-").padStart(5),
    ` ${item.abstract}/${item.classes}`
  );
}
console.log("\nmean distance by ring:", current.meanDistanceByRing);
console.log(`dependencies on a package more than ${stabilityTolerance} less stable:`, current.stabilityViolations);
console.log("zone of pain, near (0,0):", current.zoneOfPain);
console.log("zone of uselessness, near (1,1):", current.zoneOfUselessness);
for (const line of baseline ? describeTrend(summarize(baseline), summarize(current)) : []) {
  console.log(`[architecture] ${line}`);
}

if (isUpdate) {
  writeFileSync(baselinePath, `${JSON.stringify(current, null, 2)}\n`);
  if (settings.history) {
    const historyPath = at(settings.history);
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repository, encoding: "utf8" }).trim();
    mkdirSync(dirname(historyPath), { recursive: true });
    appendFileSync(historyPath, `${JSON.stringify({ date: new Date().toISOString().slice(0, 10), afterCommit: commit, ...summarize(current) })}\n`);
  }
  console.log(`[architecture] recorded metrics of ${measured.length} packages`);
} else {
  const failures = [
    ...(baseline ? compareToBaseline(current, baseline) : ["no baseline yet: record one with --update"]),
    ...primitiveErrors,
    ...usedTooEarly.map((use) => `${use}, so remove awaitingUse from the manifest and its provisional comment`)
  ];
  for (const failure of failures) console.error(`[architecture] ${failure}`);
  if (failures.length > 0) {
    console.error("[architecture] Fix the design; record a deliberate change with --update.");
    process.exit(1);
  }
  console.log(`[architecture] metrics of ${measured.length} packages are no worse than the baseline; ${awaitingUse.size} await use`);
}
