import assert from "node:assert/strict";
import { test } from "node:test";
import { runCheck } from "../src/checks.ts";
import { loadPortal } from "../src/hubspot/load.ts";
import { rule, snapshot } from "./helpers.ts";

test("email flags an errored workflow, a missing nurture, and a weak sender domain", () => {
  const portal = snapshot({
    workflows: [
      { id: "w1", name: "Notify", enabled: true, errored: true, enrolmentCount: 4, kind: "workflow" },
    ],
    senderDomains: [{ domain: "example.com", spf: "pass", dkim: "fail", dmarc: "missing" }],
  });
  assert.equal(runCheck(rule("email.workflows-health", "email"), portal).status, "broken");
  assert.equal(runCheck(rule("email.nurture-sequence", "email"), portal).status, "missing");
  assert.equal(runCheck(rule("email.unengaged-handling", "email"), portal).status, "missing");
  assert.equal(runCheck(rule("email.sender-authentication", "email"), portal).status, "broken");
});

test("email stays missing when enrolment counts were not returned", () => {
  const portal = snapshot({
    workflows: [{ id: "w1", name: "Notify", enabled: true, errored: null, enrolmentCount: null, kind: "workflow" }],
  });
  assert.equal(runCheck(rule("email.workflows-health", "email"), portal).status, "missing");
});

test("email.workflows-health flags known errors even when another flow lacks counts and flags all-disabled flows", () => {
  const mixed = snapshot({
    workflows: [
      { id: "w1", name: "Broken flow", enabled: true, errored: true, enrolmentCount: null, kind: "workflow" },
      { id: "w2", name: "Unknown flow", enabled: true, errored: null, enrolmentCount: null, kind: "workflow" },
    ],
  });
  const errored = runCheck(rule("email.workflows-health", "email"), mixed);
  assert.equal(errored.status, "broken");
  assert.match(errored.evidence, /1 workflow\(s\) are in error/);

  const allDisabled = snapshot({
    workflows: [
      { id: "w1", name: "Off flow", enabled: false, errored: false, enrolmentCount: 0, kind: "workflow" },
    ],
  });
  const disabled = runCheck(rule("email.workflows-health", "email"), allDisabled);
  assert.equal(disabled.status, "broken");
  assert.match(disabled.evidence, /No workflow is enabled/);
});

test("email.stale-workflows flags turned-off and stale active workflows, requires timestamps to pass, and respects automation scope", () => {
  const scopeBlocked = snapshot({
    fetchGaps: [{ area: "workflows", path: "/automation/v4/flows?limit=100", status: 403 }],
  });
  const missingScope = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), scopeBlocked);
  assert.equal(missingScope.status, "missing");
  assert.match(missingScope.evidence, /HTTP 403/);
  assert.match(missingScope.recommendedFix, /automation read scope/i);

  const partialGap = snapshot({
    workflows: [{ id: "w1", name: "Recent", enabled: true, errored: null, enrolmentCount: null, daysSinceUpdate: 10, kind: "workflow" }],
    fetchGaps: [{ area: "workflows-partial", path: "/automation/v4/flows?limit=100&after=p2", status: 429 }],
  });
  const partialResult = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), partialGap);
  assert.equal(partialResult.status, "missing");
  assert.match(partialResult.evidence, /incomplete sample/i);

  const flagged = snapshot({
    workflows: [
      { id: "w1", name: "Fresh active", enabled: true, errored: null, enrolmentCount: null, daysSinceUpdate: 12, kind: "workflow" },
      { id: "w2", name: "Legacy <script>flow", enabled: false, errored: null, enrolmentCount: null, daysSinceUpdate: 400, kind: "workflow" },
      { id: "w3", name: "Dusty router", enabled: true, errored: null, enrolmentCount: null, daysSinceUpdate: 200, kind: "workflow" },
    ],
  });
  const broken = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), flagged);
  assert.equal(broken.status, "broken");
  assert.match(broken.evidence, /1 workflow\(s\) are turned off: Legacy scriptflow/);
  assert.match(broken.evidence, /1 active workflow\(s\) have not been updated for 180 days or more: Dusty router/);
  assert.equal(broken.evidence.includes("<"), false);

  const missingTimestamps = snapshot({
    workflows: [{ id: "w1", name: "Active no date", enabled: true, errored: null, enrolmentCount: null, daysSinceUpdate: null, kind: "workflow" }],
  });
  const noDates = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), missingTimestamps);
  assert.equal(noDates.status, "missing");
  assert.match(noDates.evidence, /updated timestamps were not returned/);

  const healthy = snapshot({
    workflows: [{ id: "w1", name: "Fresh active", enabled: true, errored: null, enrolmentCount: null, daysSinceUpdate: 30, kind: "workflow" }],
  });
  assert.equal(runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), healthy).status, "working");
});

test("loadPortal paginates workflows, maps updatedAt staleness, and gracefully marks missing automation scope", async () => {
  const recentIso = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const staleIso = new Date(Date.now() - 250 * 86_400_000).toISOString();
  const portal = await loadPortal("pat-na1-fixture", undefined, async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth/v2/private-apps/get/access-token-info") return Response.json({ scopes: ["automation"] });
    if (url.pathname === "/automation/v4/flows") {
      if (!url.searchParams.has("after")) {
        return Response.json({
          results: [{ id: "f1", name: "Fresh", isEnabled: true, updatedAt: recentIso }],
          paging: { next: { after: "page-2" } },
        });
      }
      return Response.json({
        results: [
          { id: "f2", name: "Old disabled", isEnabled: false, updatedAt: "", createdAt: staleIso },
          { id: "f3", name: "Old active", isEnabled: true, updatedAt: staleIso },
        ],
      });
    }
    return Response.json({ results: [] });
  });
  assert.equal(portal.workflows.length, 3);
  assert.equal(portal.workflows[0]?.enabled, true);
  assert.ok((portal.workflows[0]?.daysSinceUpdate ?? 999) <= 11);
  assert.equal(portal.workflows[1]?.enabled, false);
  assert.ok((portal.workflows[1]?.daysSinceUpdate ?? 0) >= 249);
  assert.equal(portal.workflows[2]?.enabled, true);
  assert.ok((portal.workflows[2]?.daysSinceUpdate ?? 0) >= 249);

  const staleFinding = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), portal);
  assert.equal(staleFinding.status, "broken");
  assert.match(staleFinding.evidence, /1 workflow\(s\) are turned off: Old disabled/);
  assert.match(staleFinding.evidence, /1 active workflow\(s\) have not been updated for 180 days or more: Old active/);

  const noScopePortal = await loadPortal("pat-na1-fixture", undefined, async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth/v2/private-apps/get/access-token-info") return Response.json({ scopes: [] });
    if (url.pathname === "/automation/v4/flows") return new Response("{}", { status: 403 });
    return Response.json({ results: [] });
  });
  const skipped = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), noScopePortal);
  assert.equal(skipped.status, "missing");
  assert.match(skipped.evidence, /HTTP 403/);
  assert.match(skipped.recommendedFix, /automation read scope/i);
});

test("email.stale-workflows shows full workflow names with IDs instead of truncating at 40 characters", () => {
  const portal = snapshot({
    workflows: [
      {
        id: "101",
        name: "Send a follow-up email after form submission - Newsletter signup",
        enabled: true,
        errored: null,
        enrolmentCount: null,
        daysSinceUpdate: 220,
        kind: "workflow",
      },
      {
        id: "102",
        name: "Send a follow-up email after form submission - Demo request",
        enabled: true,
        errored: null,
        enrolmentCount: null,
        daysSinceUpdate: 240,
        kind: "workflow",
      },
      {
        id: "201",
        name: "Send a follow-up email after form submission",
        enabled: false,
        errored: null,
        enrolmentCount: null,
        daysSinceUpdate: 300,
        kind: "workflow",
      },
      {
        id: "202",
        name: "Send a follow-up email after form submission",
        enabled: false,
        errored: null,
        enrolmentCount: null,
        daysSinceUpdate: 310,
        kind: "workflow",
      },
    ],
  });
  const finding = runCheck(rule("email.stale-workflows", "email", { staleDays: 180 }), portal);
  assert.equal(finding.status, "broken");
  assert.match(finding.evidence, /Send a follow-up email after form submission - Newsletter signup \(ID 101\)/);
  assert.match(finding.evidence, /Send a follow-up email after form submission - Demo request \(ID 102\)/);
  assert.match(finding.evidence, /Send a follow-up email after form submission \(ID 201\)/);
  assert.match(finding.evidence, /Send a follow-up email after form submission \(ID 202\)/);
});
