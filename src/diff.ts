import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { processRank, severityRank } from "./impact.ts";
import type { AuditReport } from "./report.ts";
import type { BusinessProcess, Finding, Severity, Status } from "./types.ts";

const VALID_STATUSES = new Set<Status>(["working", "broken", "missing", "needs_operator_confirmation"]);
const VALID_SEVERITIES = new Set<Severity>(["critical", "high", "medium", "low"]);
const MAX_BASELINE_BYTES = 10 * 1024 * 1024;

const statusHealthRank: Record<Status, number> = {
  working: 0,
  needs_operator_confirmation: 1,
  missing: 2,
  broken: 3,
};

export interface BaselineFinding {
  id: string;
  status: Status;
  severity: Severity;
  title?: string;
  process?: BusinessProcess;
}

export interface BaselineSnapshot {
  portalName?: string;
  generatedAt?: string;
  score: number;
  findings: BaselineFinding[];
}

export interface DiffEntry {
  id: string;
  title: string;
  process: BusinessProcess;
  severity: Severity;
  previousStatus: Status | null;
  currentStatus: Status;
  previousSeverity: Severity | null;
}

export interface BaselineDiff {
  baselinePortalName: string | null;
  baselineGeneratedAt: string | null;
  baselineScore: number;
  scoreDelta: number;
  counts: {
    newIssues: number;
    worsened: number;
    resolved: number;
    improved: number;
    unchanged: number;
    removed: number;
  };
  newIssues: DiffEntry[];
  worsened: DiffEntry[];
  resolved: DiffEntry[];
  improved: DiffEntry[];
  removedChecks: string[];
}

export interface GateFindingSummary {
  id: string;
  title: string;
  severity: Severity;
  status: Status;
  process: BusinessProcess;
}

export interface QualityGateResult {
  threshold: Severity;
  scope: "regressions" | "all";
  passed: boolean;
  matched: GateFindingSummary[];
}

function compareDiffEntries(left: DiffEntry, right: DiffEntry): number {
  return processRank[left.process] - processRank[right.process]
    || severityRank[left.severity] - severityRank[right.severity]
    || left.id.localeCompare(right.id);
}

export function parseSeverityThreshold(raw: string): Severity {
  const value = raw.trim().toLowerCase();
  if (VALID_SEVERITIES.has(value as Severity)) {
    return value as Severity;
  }
  throw new Error(`Invalid --fail-on value "${raw}". Use critical, high, medium, or low.`);
}

export function parseBaselineJson(raw: string, label = "baseline"): BaselineSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${label} JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: expected a JSON object exported by hubspot-auditor.`);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.score !== "number" || !Number.isFinite(obj.score) || obj.score < 0 || obj.score > 100) {
    throw new Error(`Invalid ${label}: missing or out-of-range numeric "score".`);
  }
  if (!Array.isArray(obj.findings)) {
    throw new Error(`Invalid ${label}: missing "findings" array.`);
  }

  const seen = new Set<string>();
  const findings: BaselineFinding[] = [];
  for (let i = 0; i < obj.findings.length; i += 1) {
    const item = obj.findings[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Invalid ${label}: findings[${i}] must be an object.`);
    }
    const row = item as Record<string, unknown>;
    if (typeof row.id !== "string" || row.id.trim().length === 0) {
      throw new Error(`Invalid ${label}: findings[${i}] is missing a string "id".`);
    }
    if (seen.has(row.id)) {
      throw new Error(`Invalid ${label}: duplicate check id "${row.id}".`);
    }
    seen.add(row.id);

    if (typeof row.status !== "string" || !VALID_STATUSES.has(row.status as Status)) {
      throw new Error(`Invalid ${label}: findings[${i}] ("${row.id}") has invalid status "${String(row.status)}".`);
    }
    if (typeof row.severity !== "string" || !VALID_SEVERITIES.has(row.severity as Severity)) {
      throw new Error(`Invalid ${label}: findings[${i}] ("${row.id}") has invalid severity "${String(row.severity)}".`);
    }

    findings.push({
      id: row.id,
      status: row.status as Status,
      severity: row.severity as Severity,
      title: typeof row.title === "string" ? row.title : undefined,
      process: typeof row.process === "string" ? (row.process as BusinessProcess) : undefined,
    });
  }

  return {
    portalName: typeof obj.portalName === "string" ? obj.portalName : undefined,
    generatedAt: typeof obj.generatedAt === "string" ? obj.generatedAt : undefined,
    score: obj.score,
    findings,
  };
}

export function loadBaselineFile(filePath: string): BaselineSnapshot {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(`Unable to read baseline file "${filePath}": ${(error as Error).message}`);
  }
  let raw: string;
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) {
      throw new Error(`Baseline path "${filePath}" is not a regular file.`);
    }
    if (stats.size > MAX_BASELINE_BYTES) {
      throw new Error(`Baseline file "${filePath}" exceeds the ${MAX_BASELINE_BYTES} byte safety limit.`);
    }
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(65536);
    let total = 0;
    while (true) {
      let n: number;
      try {
        n = readSync(fd, buf, 0, buf.length, null);
      } catch (error) {
        throw new Error(`Unable to read baseline file "${filePath}": ${(error as Error).message}`);
      }
      if (n === 0) break;
      total += n;
      if (total > MAX_BASELINE_BYTES) {
        throw new Error(`Baseline file "${filePath}" exceeds the ${MAX_BASELINE_BYTES} byte safety limit.`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    raw = Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
  return parseBaselineJson(raw, `baseline file "${filePath}"`);
}

function toDiffEntry(current: Finding, previous: BaselineFinding | undefined): DiffEntry {
  return {
    id: current.id,
    title: current.title,
    process: current.process,
    severity: current.severity,
    previousStatus: previous ? previous.status : null,
    currentStatus: current.status,
    previousSeverity: previous ? previous.severity : null,
  };
}

export function diffReports(baseline: BaselineSnapshot, current: AuditReport): BaselineDiff {
  const baselineById = new Map<string, BaselineFinding>();
  for (const item of baseline.findings) {
    baselineById.set(item.id, item);
  }
  const currentIds = new Set<string>();

  const newIssues: DiffEntry[] = [];
  const worsened: DiffEntry[] = [];
  const resolved: DiffEntry[] = [];
  const improved: DiffEntry[] = [];
  let unchanged = 0;

  for (const finding of current.findings) {
    currentIds.add(finding.id);
    const previous = baselineById.get(finding.id);
    if (!previous) {
      if (finding.status !== "working") {
        newIssues.push(toDiffEntry(finding, undefined));
      } else {
        unchanged += 1;
      }
      continue;
    }

    if (previous.status === "working" && finding.status !== "working") {
      newIssues.push(toDiffEntry(finding, previous));
      continue;
    }
    if (previous.status !== "working" && finding.status === "working") {
      resolved.push(toDiffEntry(finding, previous));
      continue;
    }
    if (previous.status === "working" && finding.status === "working") {
      unchanged += 1;
      continue;
    }

    // Both baseline and current are non-working.
    // Never mask a severity escalation (e.g. broken/low -> missing/critical) as improved.
    const prevRank = statusHealthRank[previous.status];
    const currRank = statusHealthRank[finding.status];
    const prevSev = severityRank[previous.severity];
    const currSev = severityRank[finding.severity];
    if (currRank > prevRank || currSev < prevSev) {
      worsened.push(toDiffEntry(finding, previous));
    } else if (currRank < prevRank || currSev > prevSev) {
      improved.push(toDiffEntry(finding, previous));
    } else {
      unchanged += 1;
    }
  }

  const removedChecks = [...baselineById.keys()]
    .filter((id) => !currentIds.has(id))
    .sort((a, b) => a.localeCompare(b));

  newIssues.sort(compareDiffEntries);
  worsened.sort(compareDiffEntries);
  resolved.sort(compareDiffEntries);
  improved.sort(compareDiffEntries);

  return {
    baselinePortalName: baseline.portalName ?? null,
    baselineGeneratedAt: baseline.generatedAt ?? null,
    baselineScore: baseline.score,
    scoreDelta: current.score - baseline.score,
    counts: {
      newIssues: newIssues.length,
      worsened: worsened.length,
      resolved: resolved.length,
      improved: improved.length,
      unchanged,
      removed: removedChecks.length,
    },
    newIssues,
    worsened,
    resolved,
    improved,
    removedChecks,
  };
}

export function evaluateQualityGate(report: AuditReport, threshold: Severity): QualityGateResult {
  const cutoff = severityRank[threshold];
  if (report.diff) {
    const regressions = [...report.diff.newIssues, ...report.diff.worsened].sort(compareDiffEntries);
    const matched = regressions
      .filter((entry) => severityRank[entry.severity] <= cutoff)
      .map((entry) => ({
        id: entry.id,
        title: entry.title,
        severity: entry.severity,
        status: entry.currentStatus,
        process: entry.process,
      }));
    return {
      threshold,
      scope: "regressions",
      passed: matched.length === 0,
      matched,
    };
  }

  const matched = report.findings
    .filter((finding) => finding.status !== "working" && severityRank[finding.severity] <= cutoff)
    .map((finding) => ({
      id: finding.id,
      title: finding.title,
      severity: finding.severity,
      status: finding.status,
      process: finding.process,
    }));
  return {
    threshold,
    scope: "all",
    passed: matched.length === 0,
    matched,
  };
}

export function formatScoreDelta(delta: number): string {
  if (delta > 0) return `+${delta}`;
  return String(delta);
}
