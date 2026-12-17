#!/usr/bin/env node
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadDemoPortal } from "./demo.ts";
import { diffReports, evaluateQualityGate, loadBaselineFile, parseSeverityThreshold } from "./diff.ts";
import { usage } from "./help.ts";
import { loadPortal } from "./hubspot/load.ts";
import { reportToPdf } from "./pdf.ts";
import { audit, reportToJson, reportToMarkdown } from "./report.ts";
import { version } from "./version.ts";

const KNOWN_FLAGS = new Set([
  "--demo",
  "--summary",
  "--out",
  "--site",
  "--at",
  "--baseline",
  "--fail-on",
  "--help",
  "-h",
  "--version",
  "-v",
]);

function arg(name: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === name) {
      const next = args[i + 1];
      if (!next || KNOWN_FLAGS.has(next.split("=")[0] ?? next)) {
        throw new Error(`Missing value for ${name}.`);
      }
      return next;
    }
    if (token.startsWith(`${name}=`)) {
      const value = token.slice(name.length + 1);
      if (!value) throw new Error(`Missing value for ${name}.`);
      return value;
    }
  }
  return undefined;
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    process.stdout.write(usage);
    return;
  }
  if (process.argv.includes("--version") || process.argv.includes("-v")) {
    process.stdout.write(`${version}\n`);
    return;
  }
  const demo = process.argv.includes("--demo");
  const summary = process.argv.includes("--summary");
  const out = arg("--out");
  const site = arg("--site");
  const at = arg("--at");
  const baselinePath = arg("--baseline");
  const failOnRaw = arg("--fail-on");
  const failOn = failOnRaw !== undefined ? parseSeverityThreshold(failOnRaw) : undefined;
  const baseline = baselinePath !== undefined ? loadBaselineFile(baselinePath) : undefined;

  if (!demo && !process.env.HUBSPOT_ACCESS_TOKEN) {
    throw new Error("Set HUBSPOT_ACCESS_TOKEN or pass --demo.");
  }
  const snapshot = demo ? loadDemoPortal() : await loadPortal(process.env.HUBSPOT_ACCESS_TOKEN ?? "", site);
  if (out && !snapshot.fictional && out.split("/").includes("examples")) {
    throw new Error("Refusing to write a live report into examples/.");
  }
  const report = audit(snapshot, at);
  if (baseline) {
    report.diff = diffReports(baseline, report);
  }
  const gate = failOn ? evaluateQualityGate(report, failOn) : undefined;
  const markdown = reportToMarkdown(report);
  const json = reportToJson(report);
  if (out) {
    mkdirSync(out, { recursive: true });
    const stem = snapshot.fictional ? "example-report" : "report";
    writeFileSync(join(out, `${stem}.md`), markdown);
    writeFileSync(join(out, `${stem}.json`), json);
    writeFileSync(join(out, `${stem}.pdf`), await reportToPdf(report));
  }
  if (summary) {
    const payload: Record<string, unknown> = {
      fictional: report.fictional,
      score: report.score,
      counts: report.counts,
      checks: report.findings.map((item) => ({ id: item.id, status: item.status, severity: item.severity, process: item.process })),
    };
    if (report.diff) {
      payload.diff = {
        baselineGeneratedAt: report.diff.baselineGeneratedAt,
        baselineScore: report.diff.baselineScore,
        scoreDelta: report.diff.scoreDelta,
        counts: report.diff.counts,
        newIssues: report.diff.newIssues.map((item) => item.id),
        worsened: report.diff.worsened.map((item) => item.id),
        resolved: report.diff.resolved.map((item) => item.id),
        improved: report.diff.improved.map((item) => item.id),
      };
    }
    if (gate) {
      payload.gate = {
        threshold: gate.threshold,
        scope: gate.scope,
        passed: gate.passed,
        matchedIds: gate.matched.map((item) => item.id),
      };
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(markdown);
  }

  if (gate && !gate.passed) {
    const ids = gate.matched.map((item) => item.id).join(", ");
    const noun = gate.scope === "regressions" ? "regression" : "finding";
    const plural = gate.matched.length === 1 ? noun : `${noun}s`;
    process.stderr.write(
      `Quality gate failed (--fail-on ${gate.threshold}, scope: ${gate.scope}): ${gate.matched.length} ${plural} at or above ${gate.threshold} (${ids}).\n`,
    );
    process.exitCode = 2;
  }
}

main().catch((error: Error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
