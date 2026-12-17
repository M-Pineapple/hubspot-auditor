import assert from "node:assert/strict";
import { existsSync, linkSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCliArgs } from "../src/cli-args.ts";
import { loadDemoPortal } from "../src/demo.ts";
import {
  diffReports,
  evaluateQualityGate,
  loadBaselineFile,
  parseBaselineJson,
  parseSeverityThreshold,
} from "../src/diff.ts";
import { reportToPdf } from "../src/pdf.ts";
import { audit, REPO_URL, reportToJson, reportToMarkdown } from "../src/report.ts";
import { readReportJsonFile } from "../src/report-file.ts";

const root = fileURLToPath(new URL("..", import.meta.url));

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["dist/main.js", ...args], {
    cwd: root,
    encoding: "utf8",
  });
}

test("diffReports classifies new issues, worsened, resolved, improved, unchanged, and removed checks", () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  const baselineFindings = current.findings.map((item) => ({ ...item }));

  // Locate all four distinct findings before mutating their baseline copies.
  const brokenItem = baselineFindings.find((item) => item.status === "broken");
  const workingItem = baselineFindings.find((item) => item.status === "working");
  const secondBroken = baselineFindings.find(
    (item) => item.status === "broken" && item.id !== brokenItem?.id,
  );
  const missingItem = baselineFindings.find((item) => item.status === "missing");
  assert.ok(brokenItem);
  assert.ok(workingItem);
  assert.ok(secondBroken);
  assert.ok(missingItem);

  // Currently broken -> was working in baseline => new issue
  brokenItem.status = "working";
  // Currently working -> was broken in baseline => resolved
  workingItem.status = "broken";
  // Currently broken -> was missing in baseline => worsened
  secondBroken.status = "missing";
  // Currently missing -> was broken in baseline => improved
  missingItem.status = "broken";

  // Add a check that is no longer in current -> removed
  baselineFindings.push({
    ...workingItem,
    id: "legacy.removed-check",
    status: "working",
  });

  const baseline = parseBaselineJson(
    JSON.stringify({
      portalName: current.portalName,
      generatedAt: "2026-12-01T00:00:00.000Z",
      score: 40,
      findings: baselineFindings,
    }),
  );

  const diff = diffReports(baseline, current);
  assert.equal(diff.scoreDelta, current.score - 40);
  assert.equal(diff.counts.newIssues, 1);
  assert.equal(diff.newIssues[0].id, brokenItem.id);
  assert.equal(diff.counts.resolved, 1);
  assert.equal(diff.resolved[0].id, workingItem.id);
  assert.equal(diff.counts.worsened, 1);
  assert.equal(diff.worsened[0].id, secondBroken.id);
  assert.equal(diff.counts.improved, 1);
  assert.equal(diff.improved[0].id, missingItem.id);
  assert.deepEqual(diff.removedChecks, ["legacy.removed-check"]);

  current.diff = diff;
  const md = reportToMarkdown(current);
  assert.match(md, /## Changes since baseline/);
  assert.match(md, new RegExp(brokenItem.id.replace(".", "\\.")));
  assert.match(md, new RegExp(REPO_URL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("diffReports detects severity escalation and improvement when status stays equal", () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  const baselineFindings = current.findings.map((item) => ({ ...item }));
  const criticalBroken = baselineFindings.find(
    (item) => item.status === "broken" && item.severity === "critical",
  );
  const lowOrMedBroken = baselineFindings.find(
    (item) => item.status === "broken" && (item.severity === "medium" || item.severity === "low"),
  );
  assert.ok(criticalBroken);
  assert.ok(lowOrMedBroken);

  // Was medium in baseline, now critical -> worsened
  criticalBroken.severity = "medium";
  // Was critical in baseline, now medium/low -> improved
  lowOrMedBroken.severity = "critical";

  const diff = diffReports(
    { score: current.score, findings: baselineFindings },
    current,
  );
  assert.equal(diff.worsened.some((item) => item.id === criticalBroken.id), true);
  assert.equal(diff.improved.some((item) => item.id === lowOrMedBroken.id), true);
});

test("evaluateQualityGate gates on all findings without baseline and on regressions with baseline", () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");

  const withoutBaseline = evaluateQualityGate(current, "critical");
  assert.equal(withoutBaseline.scope, "all");
  assert.equal(withoutBaseline.passed, false);
  assert.ok(withoutBaseline.matched.length > 0);
  assert.equal(withoutBaseline.matched.every((item) => item.severity === "critical"), true);

  // Identical baseline -> zero regressions -> gate passes even for low!
  const sameBaseline = parseBaselineJson(reportToJson(current));
  const withIdenticalBaseline = { ...current, diff: diffReports(sameBaseline, current) };
  const passGate = evaluateQualityGate(withIdenticalBaseline, "low");
  assert.equal(passGate.scope, "regressions");
  assert.equal(passGate.passed, true);
  assert.deepEqual(passGate.matched, []);
});

test("parseBaselineJson and parseSeverityThreshold reject malformed inputs", () => {
  assert.throws(() => parseSeverityThreshold("urgent"), /Invalid --fail-on/);
  assert.equal(parseSeverityThreshold("HIGH"), "high");
  assert.throws(() => parseBaselineJson("not json"), /Failed to parse/);
  assert.throws(() => parseBaselineJson("[]"), /expected a JSON object/);
  assert.throws(() => parseBaselineJson('{"score": 50}'), /findings/);
  assert.throws(
    () => parseBaselineJson('{"score": 50, "findings": [{"id": "a", "status": "bogus", "severity": "high"}]}'),
    /invalid status/,
  );
  assert.throws(
    () =>
      parseBaselineJson(
        '{"score": 50, "findings": [{"id": "a", "status": "working", "severity": "high"}, {"id": "a", "status": "broken", "severity": "high"}]}',
      ),
    /duplicate check id/,
  );
});

test("readReportJsonFile confines MCP baseline reads to the report directory and blocks symlinks", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsa-base-"));
  const outside = join(mkdtempSync(join(tmpdir(), "hsa-out-")), "outside.json");
  writeFileSync(outside, '{"score": 100, "findings": []}');
  writeFileSync(join(dir, "prior.json"), '{"score": 80, "findings": []}');
  symlinkSync(outside, join(dir, "link.json"));

  const prev = process.env.HUBSPOT_AUDITOR_REPORT_DIR;
  process.env.HUBSPOT_AUDITOR_REPORT_DIR = dir;
  try {
    assert.equal(readReportJsonFile("prior.json"), '{"score": 80, "findings": []}');
    assert.throws(() => readReportJsonFile("../outside.json"), /file name/);
    assert.throws(() => readReportJsonFile("/tmp/prior.json"), /file name/);
    assert.throws(() => readReportJsonFile("prior.md"), /file name/);
    assert.throws(() => readReportJsonFile("link.json"), /symlink/);
    assert.throws(() => readReportJsonFile("missing.json"), /not found/);
  } finally {
    if (prev === undefined) delete process.env.HUBSPOT_AUDITOR_REPORT_DIR;
    else process.env.HUBSPOT_AUDITOR_REPORT_DIR = prev;
  }
});

test("PDF output includes baseline diff summary and subtle repository footer link", async () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  const baseline = parseBaselineJson(reportToJson(current));
  const target = baseline.findings.find((item) => item.status === "broken");
  assert.ok(target);
  target.status = "working";
  current.diff = diffReports(baseline, current);

  const pdf = await reportToPdf(current);
  const raw = pdf.toString("latin1");
  const decoded = [...raw.matchAll(/<([0-9A-Fa-f]+)>/g)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("");
  assert.match(decoded, /Changes since baseline/);
  assert.match(decoded, /github\.com\/M-Pineapple\/hubspot-auditor/);
});

test("CLI --baseline and --fail-on return exit 0 on no regressions, exit 2 on gate failure, and exit 1 on bad inputs", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsa-cli-"));
  const baselineFile = join(dir, "baseline.json");
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  writeFileSync(baselineFile, reportToJson(current));

  // Identical baseline + --fail-on=low -> exit 0
  const clean = runCli(["--demo", "--summary", `--baseline=${baselineFile}`, "--fail-on=low"]);
  assert.equal(clean.status, 0, clean.stderr);
  const cleanJson = JSON.parse(clean.stdout);
  assert.equal(cleanJson.diff.scoreDelta, 0);
  assert.equal(cleanJson.gate.passed, true);
  assert.equal(cleanJson.gate.scope, "regressions");

  // Without baseline + --fail-on critical -> exit 2, stdout still emitted
  const failedAll = runCli(["--demo", "--summary", "--fail-on", "critical"]);
  assert.equal(failedAll.status, 2, failedAll.stderr);
  const failedAllJson = JSON.parse(failedAll.stdout);
  assert.equal(failedAllJson.gate.passed, false);
  assert.equal(failedAllJson.gate.scope, "all");
  assert.match(failedAll.stderr, /Quality gate failed/);

  // Baseline where a currently critical-broken check was working -> exit 2
  const regressedBaseline = JSON.parse(reportToJson(current));
  const crit = regressedBaseline.findings.find(
    (item: { status: string; severity: string }) => item.status === "broken" && item.severity === "critical",
  );
  assert.ok(crit);
  crit.status = "working";
  const regFile = join(dir, "regressed.json");
  writeFileSync(regFile, JSON.stringify(regressedBaseline));

  const failedReg = runCli(["--demo", "--summary", "--baseline", regFile, "--fail-on", "critical"]);
  assert.equal(failedReg.status, 2, failedReg.stderr);
  const failedRegJson = JSON.parse(failedReg.stdout);
  assert.equal(failedRegJson.diff.newIssues.includes(crit.id), true);
  assert.equal(failedRegJson.gate.passed, false);
  assert.equal(failedRegJson.gate.matchedIds.includes(crit.id), true);

  // Invalid threshold -> exit 1
  const badThreshold = runCli(["--demo", "--fail-on", "bogus"]);
  assert.equal(badThreshold.status, 1);
  assert.match(badThreshold.stderr, /Invalid --fail-on/);

  // Missing baseline file -> exit 1
  const missingBaseline = runCli(["--demo", "--baseline", join(dir, "nope.json")]);
  assert.equal(missingBaseline.status, 1);
  assert.match(missingBaseline.stderr, /Unable to read baseline file/);

  // Typoed / unknown / malformed CLI flags must fail with exit 1 instead of silently passing CI
  for (const badArgs of [
    ["--demo", "--failon", "critical"],
    ["--demo", "--basline", baselineFile],
    ["--demo=true"],
    ["--summary=true", "--demo"],
    ["--help=1"],
    ["--demo", "--fail-on", "critical", "--fail-on", "low"],
    ["--demo", "unexpected-positional"],
  ]) {
    const res = runCli(badArgs);
    assert.equal(res.status, 1, `Expected exit 1 for ${badArgs.join(" ")}, got ${res.status}`);
  }
});

test("parseCliArgs rejects unknown flags, duplicates, and values on boolean flags", () => {
  assert.throws(() => parseCliArgs(["--failon", "high"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["--demo=true"]), /does not accept a value/);
  assert.throws(() => parseCliArgs(["--fail-on", "high", "--fail-on", "low"]), /Duplicate flag/);
  assert.throws(() => parseCliArgs(["--baseline", "--demo"]), /Missing value/);
  assert.throws(() => parseCliArgs(["extra"]), /Unexpected argument/);
  assert.deepEqual(parseCliArgs(["--demo", "--baseline=prior.json", "--fail-on", "high"]), {
    help: false,
    version: false,
    demo: true,
    summary: false,
    baseline: "prior.json",
    failOn: "high",
  });
});

test("severity escalation across a lower status rank is classified as worsened, never improved", () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  const missingCrit = current.findings.find(
    (item) => item.status === "missing" && item.severity === "critical",
  );
  assert.ok(missingCrit);

  const baselineFindings = current.findings.map((item) => ({ ...item }));
  const prev = baselineFindings.find((item) => item.id === missingCrit.id);
  assert.ok(prev);
  // Was broken/low in baseline, now missing/critical -> severity escalated to critical!
  prev.status = "broken";
  prev.severity = "low";

  const diff = diffReports({ score: current.score, findings: baselineFindings }, current);
  assert.equal(diff.worsened.some((item) => item.id === missingCrit.id), true);
  assert.equal(diff.improved.some((item) => item.id === missingCrit.id), false);

  const gate = evaluateQualityGate({ ...current, diff }, "critical");
  assert.equal(gate.passed, false);
  assert.equal(gate.matched.some((item) => item.id === missingCrit.id), true);
});

test("PDF diff renders severity transitions and removed checks", async () => {
  const current = audit(loadDemoPortal(), "2026-12-17T00:00:00.000Z");
  const baseline = parseBaselineJson(reportToJson(current));
  const critBroken = baseline.findings.find(
    (item) => item.status === "broken" && item.severity === "critical",
  );
  assert.ok(critBroken);
  critBroken.severity = "medium";
  baseline.findings.push({
    id: "legacy.removed-pdf-check",
    status: "working",
    severity: "low",
  });
  current.diff = diffReports(baseline, current);

  const pdf = await reportToPdf(current);
  const raw = pdf.toString("latin1");
  const decoded = [...raw.matchAll(/<([0-9A-Fa-f]+)>/g)]
    .map((match) => Buffer.from(match[1], "hex").toString("latin1"))
    .join("");
  assert.match(decoded, /medium -> critical/);
  assert.match(decoded, /Removed checks/);
  assert.match(decoded, /legacy\.removed-pdf-check/);
});

test("loadBaselineFile rejects directories and readReportJsonFile rejects hard links and avoids creating missing dirs", () => {
  const dir = mkdtempSync(join(tmpdir(), "hsa-hard-"));
  assert.throws(() => loadBaselineFile(dir), /not a regular file/);

  const missingDir = join(dir, "never-created-reports");
  const prev = process.env.HUBSPOT_AUDITOR_REPORT_DIR;
  process.env.HUBSPOT_AUDITOR_REPORT_DIR = missingDir;
  try {
    assert.throws(() => readReportJsonFile("prior.json"), /not found/);
    assert.equal(existsSync(missingDir), false);
  } finally {
    if (prev === undefined) delete process.env.HUBSPOT_AUDITOR_REPORT_DIR;
    else process.env.HUBSPOT_AUDITOR_REPORT_DIR = prev;
  }

  const reportDir = mkdtempSync(join(tmpdir(), "hsa-hlink-"));
  const outside = join(dir, "hard-target.json");
  writeFileSync(outside, '{"score": 50, "findings": []}');
  linkSync(outside, join(reportDir, "linked.json"));
  process.env.HUBSPOT_AUDITOR_REPORT_DIR = reportDir;
  try {
    assert.throws(() => readReportJsonFile("linked.json"), /hard link/);
  } finally {
    if (prev === undefined) delete process.env.HUBSPOT_AUDITOR_REPORT_DIR;
    else process.env.HUBSPOT_AUDITOR_REPORT_DIR = prev;
  }
});
