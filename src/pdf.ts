import { createRequire } from "node:module";
import type PDFKit from "pdfkit";
import type { AuditReport, PlanItem } from "./report.ts";
import { REPO_URL, statusLabel } from "./report.ts";
import { formatScoreDelta } from "./diff.ts";
import type { Finding, Status } from "./types.ts";

const require = createRequire(import.meta.url);
const PDFDocument = require("pdfkit") as typeof PDFKit;

const ink = "#0f172a";
const muted = "#475569";
const line = "#e2e8f0";
const colours: Record<Status, string> = {
  working: "#15803d",
  broken: "#b91c1c",
  missing: "#b45309",
  needs_operator_confirmation: "#1d4ed8",
};

const barOrder: Status[] = ["working", "broken", "missing", "needs_operator_confirmation"];
const sectionOrder: Status[] = ["broken", "missing", "needs_operator_confirmation", "working"];

export function reportToPdf(report: AuditReport): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 48,
      compress: false,
      info: {
        Title: `HubSpot audit: ${report.portalName}`,
        Author: "HubSpot Auditor",
        Creator: "HubSpot Auditor",
      },
    });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    draw(doc, report);
    doc.end();
  });
}

function draw(doc: PDFKit.PDFDocument, report: AuditReport): void {
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  doc.rect(0, 0, doc.page.width, 92).fill(ink);
  doc.fillColor("#f8fafc").font("Helvetica-Bold").fontSize(22).text("HubSpot Auditor", left, 28, { width });
  doc.font("Helvetica").fontSize(11).fillColor("#99f6e4").text(report.portalName, left, 56, { width });
  doc.fillColor(ink);
  doc.y = 112;
  doc.font("Helvetica").fontSize(10).fillColor(muted);
  doc.text(
    report.fictional
      ? "This report uses a fictional sample portal. It is not a customer account."
      : "Read-only audit. No portal data was changed.",
    left,
    doc.y,
    { width },
  );
  doc.moveDown(0.4);
  doc.fillColor(muted).text(`Generated ${report.generatedAt}`, { width });
  doc.moveDown(1);
  doc.fillColor(ink).font("Helvetica-Bold").fontSize(28).text(String(report.score), { continued: false });
  doc.font("Helvetica").fontSize(11).fillColor(muted).text("Score. Share of checks that are working. Confirmation is not a pass.", { width });
  doc.moveDown(0.8);
  drawBars(doc, report, left, width);
  doc.moveDown(1.2);
  if (report.diff) {
    const diff = report.diff;
    sectionTitle(
      doc,
      "baseline",
      diff.counts.newIssues + diff.counts.worsened + diff.counts.resolved + diff.counts.improved + diff.counts.removed,
      left,
      width,
    );
    const when = diff.baselineGeneratedAt ? ` (${diff.baselineGeneratedAt})` : "";
    const removedPart = diff.counts.removed > 0 ? ` Removed: ${diff.counts.removed}.` : "";
    doc
      .font("Helvetica")
      .fontSize(10)
      .fillColor(ink)
      .text(
        `Baseline score${when}: ${diff.baselineScore} (delta ${formatScoreDelta(diff.scoreDelta)}). ` +
          `New issues: ${diff.counts.newIssues}. Worsened: ${diff.counts.worsened}. ` +
          `Resolved: ${diff.counts.resolved}. Improved: ${diff.counts.improved}. Unchanged: ${diff.counts.unchanged}.${removedPart}`,
        left,
        doc.y,
        { width },
      );
    doc.moveDown(0.5);
    for (const [label, entries] of [
      ["New issues", diff.newIssues],
      ["Worsened", diff.worsened],
      ["Resolved", diff.resolved],
      ["Improved", diff.improved],
    ] as const) {
      if (entries.length === 0) continue;
      ensure(doc, 32);
      doc.font("Helvetica-Bold").fontSize(10).fillColor(ink).text(label, left, doc.y, { width });
      for (const item of entries) {
        ensure(doc, 22);
        const prev = item.previousStatus ? statusLabel[item.previousStatus] : "Not in baseline";
        const sev = item.previousSeverity && item.previousSeverity !== item.severity
          ? `${item.previousSeverity} -> ${item.severity}`
          : item.severity;
        doc
          .font("Helvetica")
          .fontSize(9)
          .fillColor(muted)
          .text(`- ${sev} · ${item.title} (${item.id}): ${prev} -> ${statusLabel[item.currentStatus]}`, left, doc.y, { width });
      }
      doc.moveDown(0.35);
    }
    if (diff.removedChecks.length > 0) {
      ensure(doc, 32);
      doc.font("Helvetica-Bold").fontSize(10).fillColor(ink).text("Removed checks", left, doc.y, { width });
      for (const id of diff.removedChecks) {
        ensure(doc, 18);
        doc.font("Helvetica").fontSize(9).fillColor(muted).text(`- ${id}`, left, doc.y, { width });
      }
      doc.moveDown(0.35);
    }
    doc.moveDown(0.4);
  }
  for (const status of sectionOrder) {
    const group = report.findings.filter((item) => item.status === status);
    sectionTitle(doc, status, group.length, left, width);
    if (group.length === 0) {
      doc.font("Helvetica").fontSize(11).fillColor(muted).text("None.", left, doc.y, { width });
      doc.moveDown(0.8);
      continue;
    }
    for (const item of group) drawFinding(doc, item, left, width);
  }
  sectionTitle(doc, "plan", report.plan.reduce((sum, bucket) => sum + bucket.items.length, 0), left, width);
  for (const bucket of report.plan) {
    ensure(doc, 48);
    doc.font("Helvetica-Bold").fontSize(12).fillColor(ink).text(`${bucket.days} days`, left, doc.y, { width });
    doc.moveDown(0.3);
    if (bucket.items.length === 0) {
      doc.font("Helvetica").fontSize(11).fillColor(muted).text("Nothing queued.", { width });
    } else {
      for (const item of bucket.items) {
        ensure(doc, 48);
        doc.font("Helvetica").fontSize(10).fillColor(ink).text(planLine(item), left, doc.y, { width });
        doc.moveDown(0.15);
        doc.fillColor(muted).text(`Owner: ${item.ownerRole}. Retest: ${item.retest}`, left, doc.y, { width });
        doc.moveDown(0.25);
      }
    }
    doc.moveDown(0.5);
  }
  ensure(doc, 28);
  const footerY = doc.y + 4;
  doc.moveTo(left, footerY).lineTo(left + width, footerY).strokeColor(line).stroke();
  doc.y = footerY + 8;
  doc
    .font("Helvetica")
    .fontSize(9)
    .fillColor(muted)
    .text(`Generated by HubSpot Auditor · ${REPO_URL}`, left, doc.y, { width, link: REPO_URL });
}

function drawBars(doc: PDFKit.PDFDocument, report: AuditReport, left: number, width: number): void {
  const total = Math.max(1, barOrder.reduce((sum, status) => sum + report.counts[status], 0));
  const y = doc.y;
  let x = left;
  for (const status of barOrder) {
    const share = report.counts[status] / total;
    const bar = Math.max(share > 0 ? 4 : 0, width * share);
    doc.rect(x, y, bar, 14).fill(colours[status]);
    x += bar;
  }
  doc.y = y + 22;
  doc.font("Helvetica").fontSize(10);
  const labels = barOrder.map((status) => `${statusLabel[status]} ${report.counts[status]}`).join("    ");
  doc.fillColor(ink).text(labels, left, doc.y, { width });
}

function sectionTitle(doc: PDFKit.PDFDocument, name: string, count: number, left: number, width: number): void {
  ensure(doc, 36);
  const title = name === "plan"
    ? "30/60/90-day plan"
    : name === "baseline"
      ? "Changes since baseline"
      : statusLabel[name as Status] ?? capital(name);
  doc.moveDown(0.4);
  doc.font("Helvetica-Bold").fontSize(16).fillColor(ink).text(`${title}  ${count}`, left, doc.y, { width });
  const y = doc.y + 2;
  doc.moveTo(left, y).lineTo(left + width, y).strokeColor(line).stroke();
  doc.y = y + 10;
}

function drawFinding(doc: PDFKit.PDFDocument, item: Finding, left: number, width: number): void {
  ensure(doc, 78);
  doc.font("Helvetica-Bold").fontSize(12).fillColor(ink).text(item.title, left, doc.y, { width });
  doc.font("Helvetica").fontSize(9).fillColor(colours[item.status]).text(`${item.severity}  ${item.process}  ${item.id}`, left, doc.y, { width });
  doc.moveDown(0.2);
  doc.font("Helvetica").fontSize(10).fillColor(ink).text(item.evidence, left, doc.y, { width });
  doc.moveDown(0.15);
  doc.fillColor(muted).text(`Fix: ${item.recommendedFix}`, left, doc.y, { width });
  if (item.status !== "working") {
    doc.moveDown(0.1);
    doc.fillColor(muted).text(`Owner: ${item.ownerRole}. Retest: ${item.retest}`, left, doc.y, { width });
  }
  doc.moveDown(0.7);
}

function ensure(doc: PDFKit.PDFDocument, needed: number): void {
  if (doc.y + needed > doc.page.height - doc.page.margins.bottom) doc.addPage();
}

function planLine(item: PlanItem): string {
  return `- ${item.severity} · ${item.process} · ${item.title}. ${item.action}`;
}

function capital(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}
