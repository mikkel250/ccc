#!/usr/bin/env node
// Summarizes scanner output for scripts/security/scan.sh and fails closed.
//
//   scan-report.mjs export <paths-file>               NUL-separated paths
//   scan-report.mjs shellcheck <report.json> <files>  shellcheck -f json1
//   scan-report.mjs gitleaks <report.json> <log-file>
//   scan-report.mjs trivy <report.json>
//   scan-report.mjs semgrep <report.json>
//   scan-report.mjs zizmor <report.json> <workflows>
//
// Exits 1 on any finding, any scanner error, an unreadable report, a report
// with a field missing or of the wrong type, or a scan that covered less than
// the repo is known to contain (FLOORS).
//
// CI logs are public, so a finding is printed as rule id, severity, file and
// line only. Matched text, code lines, scanner messages and the raw JSON are
// never printed.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The least each scanner must cover. A scan below its floor fails even when it finds nothing. */
export const FLOORS = Object.freeze({
  // dev/up.sh and the four scripts under scripts/security/.
  shellcheckFiles: 5,
  trivyTargets: 1,
  semgrepFiles: 100,
  // ci.yml and security.yml.
  zizmorWorkflows: 2,
});

/** The lockfile Trivy must have read for the dependency scan to count. */
const TRIVY_REQUIRED_TARGET = "package-lock.json";
/** Semgrep's default ignores skip test directories; the scan must not. */
const SEMGREP_REQUIRED_DIR = "tests/";
const MAX_FIELD_LENGTH = 200;

/** @typedef {{ lines: string[], failed: boolean }} ScanReport */

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function record(value) {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return /** @type {Record<string, unknown>} */ (value);
  }
  return {};
}

/**
 * @param {unknown} value
 * @returns {unknown[]}
 */
function list(value) {
  return Array.isArray(value) ? value : [];
}

/**
 * The objects in a list the report must have. A list that is missing or
 * mistyped must not read as "nothing found", so its name is added to
 * `malformed`, as is a list holding something other than an object.
 * @param {unknown} value
 * @param {string} name
 * @param {Set<string>} malformed
 * @returns {Record<string, unknown>[]}
 */
function records(value, name, malformed) {
  if (!Array.isArray(value)) malformed.add(name);
  return list(value).map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) malformed.add(`${name}[]`);
    return record(item);
  });
}

/**
 * The same for a list the scanner leaves out when it is empty.
 * @param {unknown} value
 * @param {string} name
 * @param {Set<string>} malformed
 * @returns {Record<string, unknown>[]}
 */
function optionalRecords(value, name, malformed) {
  return value === undefined ? [] : records(value, name, malformed);
}

/**
 * Adds a line for each malformed field. Only field names are printed, never
 * their values.
 * @param {string} kind
 * @param {string[]} lines
 * @param {Set<string>} malformed
 * @param {boolean} failed whether findings or a floor already failed the scan
 * @returns {ScanReport}
 */
function verdict(kind, lines, malformed, failed) {
  for (const name of malformed) lines.push(`${kind}: malformed report: ${name}`);
  return { lines, failed: failed || malformed.size > 0 };
}

/**
 * One printable field: control characters and whitespace removed so a file
 * name cannot start a new log line, and capped in length.
 * @param {unknown} value
 * @returns {string}
 */
function field(value) {
  if (typeof value !== "string" && typeof value !== "number") return "?";
  const text = String(value).replace(/[^\x21-\x7e]+/g, "_");
  return text === "" ? "?" : text.slice(0, MAX_FIELD_LENGTH);
}

/**
 * @param {unknown} value
 * @returns {string} ":<line>" for a positive line number, otherwise ""
 */
function lineSuffix(value) {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? `:${value}` : "";
}

/**
 * Paths that must never be copied into the tree the scanners read.
 * @param {string[]} paths repo-relative paths
 * @returns {string[]}
 */
export function findPrivatePaths(paths) {
  return paths.filter((path) => {
    const parts = path.split("/");
    const base = parts[parts.length - 1] ?? "";
    const isEnvFile = base === ".env" || (base.startsWith(".env.") && base !== ".env.example");
    return isEnvFile || parts.slice(0, -1).includes("secrets");
  });
}

/**
 * @param {string[]} paths repo-relative paths in the exported tree
 * @returns {ScanReport}
 */
export function reportExport(paths) {
  const privatePaths = findPrivatePaths(paths);
  const lines = [`export: ${paths.length} files`];
  for (const path of privatePaths) lines.push(`export: refusing to scan private path: ${field(path)}`);
  if (paths.length === 0) lines.push("export: no files to scan");
  return { lines, failed: privatePaths.length > 0 || paths.length === 0 };
}

/**
 * @param {unknown} doc `shellcheck -f json1` output
 * @param {number} fileCount files passed to shellcheck
 * @returns {ScanReport}
 */
export function reportShellcheck(doc, fileCount) {
  /** @type {Set<string>} */
  const malformed = new Set();
  const comments = records(record(doc).comments, "comments", malformed);
  const lines = [`shellcheck: ${fileCount} files, ${comments.length} findings`];
  for (const c of comments) {
    lines.push(`  ${field(c.level)} ${field(c.file)}${lineSuffix(c.line)} SC${field(c.code)}`);
  }
  const tooFew = fileCount < FLOORS.shellcheckFiles;
  if (tooFew) lines.push(`shellcheck: expected at least ${FLOORS.shellcheckFiles} files`);
  return verdict("shellcheck", lines, malformed, comments.length > 0 || tooFew);
}

/**
 * @param {string} log gitleaks log output
 * @returns {number} commits scanned, 0 when the log does not say
 */
export function parseGitleaksCommitCount(log) {
  const match = /(?:^|\s)(\d+) commits scanned/.exec(log);
  return match ? Number(match[1]) : 0;
}

/**
 * @param {unknown} doc gitleaks JSON report (an array of findings)
 * @param {number} commitsScanned
 * @returns {ScanReport}
 */
export function reportGitleaks(doc, commitsScanned) {
  /** @type {Set<string>} */
  const malformed = new Set();
  const findings = records(doc, "findings", malformed);
  const lines = [`gitleaks: ${commitsScanned} commits scanned, ${findings.length} findings`];
  for (const f of findings) {
    lines.push(`  ${field(f.RuleID)} ${field(f.File)}${lineSuffix(f.StartLine)} commit ${field(f.Commit)}`);
  }
  const noCommits = commitsScanned <= 0;
  if (noCommits) lines.push("gitleaks: scanned no commits");
  return verdict("gitleaks", lines, malformed, findings.length > 0 || noCommits);
}

/**
 * @param {unknown} doc `trivy fs --format json` output
 * @returns {ScanReport}
 */
export function reportTrivy(doc) {
  /** @type {Set<string>} */
  const malformed = new Set();
  const results = records(record(doc).Results, "Results", malformed);
  /** @type {string[]} */
  const findings = [];
  for (const r of results) {
    if (typeof r.Target !== "string") malformed.add("Results[].Target");
    const target = field(r.Target);
    for (const v of optionalRecords(r.Vulnerabilities, "Vulnerabilities", malformed)) {
      const fixed =
        typeof v.FixedVersion === "string" && v.FixedVersion !== ""
          ? v.FixedVersion.split(",").map((version) => field(version.trim())).join(", ")
          : "none";
      findings.push(
        `${field(v.Severity)} ${target} ${field(v.VulnerabilityID)} ${field(v.PkgName)} ${field(v.InstalledVersion)} (fixed in ${fixed})`
      );
    }
    for (const m of optionalRecords(r.Misconfigurations, "Misconfigurations", malformed)) {
      if (typeof m.Status !== "string") malformed.add("Misconfigurations[].Status");
      // Trivy reports passed checks too.
      if (m.Status !== "FAIL") continue;
      const line = lineSuffix(record(m.CauseMetadata).StartLine);
      findings.push(`${field(m.Severity)} ${target}${line} ${field(m.ID)}`);
    }
    for (const s of optionalRecords(r.Secrets, "Secrets", malformed)) {
      findings.push(`${field(s.Severity)} ${target}${lineSuffix(s.StartLine)} ${field(s.RuleID)}`);
    }
  }
  const lines = [`trivy: ${results.length} targets, ${findings.length} HIGH/CRITICAL findings`];
  for (const finding of findings) lines.push(`  ${finding}`);
  const tooFew = results.length < FLOORS.trivyTargets;
  if (tooFew) lines.push(`trivy: expected at least ${FLOORS.trivyTargets} targets`);
  const noLockfile = !results.some((r) => r.Target === TRIVY_REQUIRED_TARGET);
  if (noLockfile) lines.push(`trivy: ${TRIVY_REQUIRED_TARGET} was not scanned`);
  return verdict("trivy", lines, malformed, findings.length > 0 || tooFew || noLockfile);
}

/**
 * Type and location of a Semgrep error. Its message can quote source code.
 * @param {Record<string, unknown>} error
 * @returns {string}
 */
function semgrepErrorLine(error) {
  const type = Array.isArray(error.type) ? error.type[0] : error.type;
  const span = record(list(Array.isArray(error.type) ? error.type[1] : error.spans)[0]);
  const path = typeof error.path === "string" ? error.path : span.path;
  const where = typeof path === "string" ? ` ${field(path)}${lineSuffix(record(span.start).line)}` : "";
  return `error: ${field(type)}${where}`;
}

/**
 * @param {unknown} doc `semgrep scan --json` output
 * @returns {ScanReport}
 */
export function reportSemgrep(doc) {
  /** @type {Set<string>} */
  const malformed = new Set();
  const root = record(doc);
  const paths = record(root.paths).scanned;
  if (!Array.isArray(paths)) malformed.add("paths.scanned");
  const scanned = list(paths).filter((p) => typeof p === "string");
  if (scanned.length !== list(paths).length) malformed.add("paths.scanned[]");
  const results = records(root.results, "results", malformed);
  const errors = records(root.errors, "errors", malformed);
  const underTests = scanned.filter((p) => p.startsWith(SEMGREP_REQUIRED_DIR)).length;
  const lines = [
    `semgrep: ${scanned.length} files (${underTests} under ${SEMGREP_REQUIRED_DIR}), ${results.length} findings, ${errors.length} errors`,
  ];
  for (const r of results) {
    lines.push(
      `  ${field(record(r.extra).severity)} ${field(r.path)}${lineSuffix(record(r.start).line)} ${field(r.check_id)}`
    );
  }
  for (const e of errors) lines.push(`  ${semgrepErrorLine(e)}`);
  const tooFew = scanned.length < FLOORS.semgrepFiles;
  if (tooFew) lines.push(`semgrep: expected at least ${FLOORS.semgrepFiles} files`);
  const noTests = underTests === 0;
  if (noTests) lines.push(`semgrep: ${SEMGREP_REQUIRED_DIR} was not scanned`);
  return verdict("semgrep", lines, malformed, results.length > 0 || errors.length > 0 || tooFew || noTests);
}

/**
 * @param {unknown} doc `zizmor --format json` output (an array of findings)
 * @param {number} workflowCount workflow files in the scanned tree
 * @returns {ScanReport}
 */
export function reportZizmor(doc, workflowCount) {
  /** @type {Set<string>} */
  const malformed = new Set();
  const all = records(doc, "findings", malformed);
  if (all.some((f) => typeof f.ignored !== "boolean")) malformed.add("findings[].ignored");
  const findings = all.filter((f) => f.ignored !== true);
  const ignored = all.length - findings.length;
  const lines = [
    `zizmor: ${workflowCount} workflow files, ${findings.length} findings${ignored > 0 ? `, ${ignored} ignored` : ""}`,
  ];
  for (const f of findings) {
    const locations = list(f.locations).map(record);
    const primary = locations.find((l) => record(l.symbolic).kind === "Primary") ?? locations[0] ?? {};
    const path = record(record(record(primary.symbolic).key).Local).verbatim_path;
    const row = record(record(record(primary.concrete).location).start_point).row;
    const line = typeof row === "number" ? lineSuffix(row + 1) : "";
    lines.push(`  ${field(record(f.determinations).severity)} ${field(path)}${line} ${field(f.ident)}`);
  }
  const tooFew = workflowCount < FLOORS.zizmorWorkflows;
  if (tooFew) lines.push(`zizmor: expected at least ${FLOORS.zizmorWorkflows} workflow files`);
  return verdict("zizmor", lines, malformed, findings.length > 0 || tooFew);
}

const USAGE = `usage: scan-report.mjs export <paths-file>
       scan-report.mjs shellcheck <report.json> <file-count>
       scan-report.mjs gitleaks <report.json> <log-file>
       scan-report.mjs trivy|semgrep <report.json>
       scan-report.mjs zizmor <report.json> <workflow-count>`;

/**
 * @param {string | undefined} text
 * @returns {number | undefined} a non-negative integer, or undefined
 */
function parseCount(text) {
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
}

/**
 * @param {string[]} args
 * @returns {ScanReport | undefined} undefined for a usage error
 */
function run(args) {
  const [kind, reportPath, extra] = args;
  if (kind === undefined || reportPath === undefined) return undefined;
  if (kind === "export") {
    const paths = readFileSync(reportPath, "utf8").split("\0").filter((p) => p !== "");
    return reportExport(paths);
  }
  if (!["shellcheck", "gitleaks", "trivy", "semgrep", "zizmor"].includes(kind)) return undefined;
  const count = parseCount(extra);
  if ((kind === "shellcheck" || kind === "zizmor") && count === undefined) return undefined;
  if (kind === "gitleaks" && extra === undefined) return undefined;

  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch {
    // The parse error quotes the input, so it is not printed.
    return { lines: [`${kind}: no valid JSON report`], failed: true };
  }
  if (kind === "shellcheck") return reportShellcheck(doc, count ?? 0);
  if (kind === "zizmor") return reportZizmor(doc, count ?? 0);
  if (kind === "trivy") return reportTrivy(doc);
  if (kind === "semgrep") return reportSemgrep(doc);
  let log = "";
  try {
    log = readFileSync(extra ?? "", "utf8");
  } catch {
    // No log means no commit count, which fails the floor below.
  }
  return reportGitleaks(doc, parseGitleaksCommitCount(log));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = run(process.argv.slice(2));
  if (report === undefined) {
    console.error(USAGE);
    process.exit(2);
  }
  for (const line of report.lines) console.log(line);
  process.exit(report.failed ? 1 : 0);
}
