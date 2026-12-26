import assert from "node:assert/strict";
import { test } from "node:test";
import { portalNameList, runCheck } from "../src/checks.ts";
import { loadPortal, selectObjectProperties } from "../src/hubspot/load.ts";
import { rule, snapshot } from "./helpers.ts";

test("a failed name lookup is not reported as a missing scope", () => {
  const portal = snapshot({ fetchGaps: [{ area: "contacts", path: "/crm/v3/objects/contacts", status: 0 }] });
  const finding = runCheck(rule("crm.duplicate-contacts", "crm"), portal);
  assert.equal(finding.status, "missing");
  assert.match(finding.evidence, /No HTTP response/);
  assert.equal(finding.recommendedFix.includes("scope"), false);
});

test("throttling is not described as a missing scope", () => {
  const portal = snapshot({ fetchGaps: [{ area: "contacts", path: "/crm/v3/objects/contacts", status: 429 }] });
  const finding = runCheck(rule("crm.duplicate-contacts", "crm"), portal);
  assert.match(finding.evidence, /HTTP 429/);
  assert.match(finding.recommendedFix, /throttling or a HubSpot outage/);
});

test("portal names in evidence are shortened and stripped", () => {
  const listed = portalNameList(["safe", "a".repeat(80), "<script>alert(1)</script>", "two", "three", "four", "five", "six"]);
  assert.equal(listed.includes("<"), false);
  assert.match(listed, /and \d+ more/);
  assert.ok(listed.length < 250);
});

test("a forbidden read still asks for the scope", () => {
  const portal = snapshot({ fetchGaps: [{ area: "contacts", path: "/crm/v3/objects/contacts", status: 403 }] });
  const finding = runCheck(rule("crm.duplicate-contacts", "crm"), portal);
  assert.match(finding.evidence, /HTTP 403/);
  assert.match(finding.recommendedFix, /scope/);
});

test("crm flags a shared email and a clean list", () => {
  const broken = runCheck(
    rule("crm.duplicate-contacts", "crm", { minGroupSize: 2 }),
    snapshot({
      contacts: [
        { id: "1", email: "ada@example.com", lifecycleStage: "lead", leadStatus: "NEW" },
        { id: "2", email: "ada@example.com", lifecycleStage: "lead", leadStatus: "NEW" },
      ],
    }),
  );
  assert.equal(broken.status, "broken");
  assert.equal(broken.evidence.includes("@"), false);

  const working = runCheck(
    rule("crm.duplicate-contacts", "crm"),
    snapshot({ contacts: [{ id: "1", email: "ada@example.com", lifecycleStage: "lead", leadStatus: "NEW" }] }),
  );
  assert.equal(working.status, "working");
});

test("crm flags duplicate company domains", () => {
  const finding = runCheck(
    rule("crm.duplicate-companies", "crm"),
    snapshot({
      companies: [
        { id: "1", domain: "northpier.example" },
        { id: "2", domain: "northpier.example" },
      ],
    }),
  );
  assert.equal(finding.status, "broken");
});

test("crm flags thin required properties and unused custom properties", () => {
  const portal = snapshot({
    properties: [
      { objectType: "contacts", name: "email", label: "Email", custom: false, required: true, filledCount: 1, totalCount: 5 },
      { objectType: "contacts", name: "favourite_glass", label: "Favourite glass", custom: true, required: false, filledCount: 0, totalCount: 5 },
    ],
  });
  assert.equal(runCheck(rule("crm.missing-required-properties", "crm", { names: ["email"], minFillRatio: 0.9 }), portal).status, "broken");
  assert.equal(runCheck(rule("crm.unused-custom-properties", "crm"), portal).status, "missing");
});

test("crm does not pass unused custom properties without sampled values", () => {
  for (const values of [
    { filledCount: null, totalCount: 5 },
    { filledCount: 0, totalCount: 0 },
  ]) {
    const portal = snapshot({
      properties: [
        { objectType: "contacts", name: "email", label: "Email", custom: false, required: true, filledCount: 5, totalCount: 5 },
        { objectType: "contacts", name: "custom_field", label: "Custom field", custom: true, required: false, ...values },
      ],
    });
    const finding = runCheck(rule("crm.unused-custom-properties", "crm"), portal);
    assert.equal(finding.status, "missing");
    assert.match(finding.evidence, /No custom properties had sampled values across contacts, companies, or deals/);
    assert.match(finding.recommendedFix, /Request custom properties on the contacts, companies, and deals reads/);
    assert.doesNotMatch(finding.recommendedFix, /archive/i);
  }
});

test("crm evaluates unused custom properties across contacts, companies, and deals and only reports missing when none has sampled values", () => {
  const companyOnlySampled = snapshot({
    properties: [
      { objectType: "contacts", name: "contact_custom", label: "Contact custom", custom: true, required: false, filledCount: null, totalCount: 0 },
      { objectType: "companies", name: "company_tier", label: "Company tier", custom: true, required: false, filledCount: 3, totalCount: 5 },
      { objectType: "deals", name: "deal_tag", label: "Deal tag", custom: true, required: false, filledCount: 0, totalCount: 0 },
    ],
  });
  const companyFinding = runCheck(rule("crm.unused-custom-properties", "crm"), companyOnlySampled);
  assert.equal(companyFinding.status, "working");

  const dealOnlySampled = snapshot({
    properties: [
      { objectType: "contacts", name: "contact_custom", label: "Contact custom", custom: true, required: false, filledCount: 0, totalCount: 0 },
      { objectType: "companies", name: "company_tier", label: "Company tier", custom: true, required: false, filledCount: null, totalCount: 5 },
      { objectType: "deals", name: "deal_tag", label: "Deal tag", custom: true, required: false, filledCount: 2, totalCount: 4 },
    ],
  });
  const dealFinding = runCheck(rule("crm.unused-custom-properties", "crm"), dealOnlySampled);
  assert.equal(dealFinding.status, "working");

  const noneSampled = snapshot({
    properties: [
      { objectType: "contacts", name: "contact_custom", label: "Contact custom", custom: true, required: false, filledCount: null, totalCount: 0 },
      { objectType: "companies", name: "company_tier", label: "Company tier", custom: true, required: false, filledCount: null, totalCount: 5 },
      { objectType: "deals", name: "deal_tag", label: "Deal tag", custom: true, required: false, filledCount: 0, totalCount: 0 },
    ],
  });
  const noneFinding = runCheck(rule("crm.unused-custom-properties", "crm"), noneSampled);
  assert.equal(noneFinding.status, "missing");
  assert.match(noneFinding.evidence, /contacts, companies, or deals/);
  assert.match(noneFinding.recommendedFix, /contacts, companies, and deals/);
});

test("crm judges unused custom properties only from sampled contacts", () => {
  const measured = {
    objectType: "contacts" as const, name: "measured", label: "Measured", custom: true,
    required: false, filledCount: 1, totalCount: 5,
  };
  const portal = snapshot({ properties: [
    measured,
    { ...measured, name: "unsampled", filledCount: null },
    { ...measured, name: "no_contacts", filledCount: 0, totalCount: 0 },
  ] });
  assert.equal(runCheck(rule("crm.unused-custom-properties", "crm"), portal).status, "working");
  const unused = runCheck(rule("crm.unused-custom-properties", "crm", { maxFilled: 1 }), portal);
  assert.equal(unused.status, "missing");
  assert.match(unused.evidence, /1 custom property name\(s\) have no values: measured/);
});

test("crm cannot pass required properties with absent or unsampled fields", () => {
  const email = { objectType: "contacts" as const, name: "email", label: "Email", custom: false, required: true, filledCount: 4, totalCount: 4 };
  for (const extra of [
    [],
    [{ ...email, name: "firstname", filledCount: null }],
    [{ ...email, name: "firstname", filledCount: 0, totalCount: 0 }],
  ]) {
    for (const operatorConfirmed of [false, true]) {
      const portal = snapshot({ properties: [email, ...extra] });
      const result = runCheck(
        rule("crm.missing-required-properties", "crm", { names: ["email", "firstname"], operatorConfirmed }),
        portal,
      );
      assert.equal(result.status, "missing");
      assert.match(result.evidence, /could not be assessed: firstname/);
      assert.match(result.recommendedFix, /contact read/);
      if (extra.length > 0) {
        const fallback = runCheck(rule("crm.missing-required-properties", "crm", { operatorConfirmed }), portal);
        assert.equal(fallback.status, "missing");
        assert.match(fallback.evidence, /could not be assessed: firstname/);
      }
    }
  }
});

test("crm retains measured fill-rate failures while disclosing required coverage gaps", () => {
  const portal = snapshot({
    properties: [
      { objectType: "contacts", name: "email", label: "Email", custom: false, required: true, filledCount: 1, totalCount: 4 },
      { objectType: "contacts", name: "firstname", label: "First name", custom: false, required: true, filledCount: null, totalCount: 4 },
    ],
  });
  const result = runCheck(
    rule("crm.missing-required-properties", "crm", { names: ["email", "firstname"], operatorConfirmed: true }),
    portal,
  );
  assert.equal(result.status, "broken");
  assert.match(result.evidence, /below the fill ratio: email/);
  assert.match(result.evidence, /could not be assessed: firstname/);
  assert.match(result.recommendedFix, /backfill/);
  assert.match(result.recommendedFix, /contact read/);
});

test("crm requires operator confirmation only after all required properties are sampled", () => {
  const portal = snapshot({ properties: [
    { objectType: "contacts", name: "email", label: "Email", custom: false, required: true, filledCount: 4, totalCount: 4 },
    { objectType: "contacts", name: "firstname", label: "First name", custom: false, required: true, filledCount: 4, totalCount: 4 },
    { objectType: "contacts", name: "optional", label: "Optional", custom: true, required: false, filledCount: null, totalCount: 4 },
  ] });
  for (const names of [[], ["email", "firstname"]]) {
    const unconfirmed = runCheck(rule("crm.missing-required-properties", "crm", { names }), portal);
    assert.equal(unconfirmed.status, "needs_operator_confirmation");
    const confirmed = runCheck(rule("crm.missing-required-properties", "crm", { names, operatorConfirmed: true }), portal);
    assert.equal(confirmed.status, "working");
    assert.doesNotMatch(confirmed.evidence, /could not be assessed/);
  }
});

test("crm flags a conflicting lifecycle pair and does not pass a clean sample", () => {
  const finding = runCheck(
    rule("crm.lifecycle-lead-status", "crm", { conflicts: ["customer|NEW"] }),
    snapshot({ contacts: [{ id: "1", email: "a@example.com", lifecycleStage: "customer", leadStatus: "NEW" }] }),
  );
  assert.equal(finding.status, "broken");
  const clean = snapshot({ contacts: [{ id: "1", email: "a@example.com", lifecycleStage: "lead", leadStatus: "NEW" }] });
  const unconfirmed = runCheck(rule("crm.lifecycle-lead-status", "crm", { conflicts: ["customer|NEW"] }), clean);
  assert.equal(unconfirmed.status, "needs_operator_confirmation");
  const confirmed = runCheck(
    rule("crm.lifecycle-lead-status", "crm", { conflicts: ["customer|NEW"], operatorConfirmed: true }),
    clean,
  );
  assert.equal(confirmed.status, "working");
});

test("property severity follows the process and ignores how many names are listed", () => {
  const harmless = Array.from({ length: 10 }, (_, index) => ({
    objectType: "contacts" as const,
    name: `colour_${index}`,
    label: `Colour ${index}`,
    custom: true,
    required: false,
    filledCount: 0,
    totalCount: 5,
  }));
  const many = runCheck(rule("crm.unused-custom-properties", "crm"), snapshot({ properties: harmless }));
  assert.equal(many.severity, "high");
  assert.equal(many.process, "data hygiene");
  assert.match(many.evidence, /10 custom/);

  const country = {
    objectType: "contacts" as const,
    name: "billing_country",
    label: "Billing country",
    custom: true,
    required: false,
    filledCount: 0,
    totalCount: 5,
  };
  const one = runCheck(rule("crm.unused-custom-properties", "crm"), snapshot({ properties: [country] }));
  assert.equal(one.severity, "critical");
  assert.equal(one.process, "territory assignment");
  assert.match(one.evidence, /billing_country/);

  const mixed = runCheck(rule("crm.unused-custom-properties", "crm"), snapshot({ properties: [country, ...harmless] }));
  assert.equal(mixed.severity, "critical");
  assert.equal(mixed.process, "territory assignment");
  assert.match(mixed.evidence, /^11 custom property name\(s\) have no values: billing_country/);
});

test("selectObjectProperties skips archived properties and bounds custom count and query length", () => {
  const many = Array.from({ length: 70 }, (_, index) => ({
    name: `custom_prop_${index}`,
    label: `Custom ${index}`,
    hubspotDefined: false,
    archived: index === 0,
  }));
  const selected = selectObjectProperties(["email"], many);
  assert.equal(selected[0], "email");
  assert.equal(selected.includes("custom_prop_0"), false);
  assert.equal(selected.length, 51);

  const longNames = Array.from({ length: 40 }, (_, index) => ({
    name: `prop_${String(index).padStart(2, "0")}_${"x".repeat(80)}`,
    label: `Long ${index}`,
    hubspotDefined: false,
  }));
  const bounded = selectObjectProperties(["domain"], longNames);
  assert.ok(bounded.join(",").length <= 2_000);
  assert.ok(bounded.length > 1 && bounded.length < 41);
});

test("loadPortal samples active custom properties across contacts, companies, and deals", async () => {
  const seenUrls: string[] = [];
  const portal = await loadPortal("pat-na1-fixture", undefined, async (input) => {
    const url = new URL(String(input));
    seenUrls.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/oauth/v2/private-apps/get/access-token-info") {
      return Response.json({
        scopes: [
          "crm.objects.contacts.read",
          "crm.schemas.contacts.read",
          "crm.objects.companies.read",
          "crm.schemas.companies.read",
          "crm.objects.deals.read",
          "crm.schemas.deals.read",
        ],
      });
    }
    if (url.pathname === "/crm/v3/properties/contacts") {
      return Response.json({
        results: [
          { name: "email", label: "Email", hubspotDefined: true },
          { name: "favourite_glass", label: "Favourite glass", hubspotDefined: false },
          { name: "old_archived", label: "Archived", hubspotDefined: false, archived: true },
        ],
      });
    }
    if (url.pathname === "/crm/v3/properties/companies") {
      return Response.json({
        results: [
          { name: "domain", label: "Domain", hubspotDefined: true },
          { name: "billing_country", label: "Billing country", hubspotDefined: false },
          { name: "tier", label: "Tier", hubspotDefined: false },
        ],
      });
    }
    if (url.pathname === "/crm/v3/properties/deals") {
      return Response.json({
        results: [
          { name: "dealstage", label: "Stage", hubspotDefined: true },
          { name: "legacy_channel", label: "Legacy channel", hubspotDefined: false },
          { name: "active_tag", label: "Active tag", hubspotDefined: false },
        ],
      });
    }
    if (url.pathname === "/crm/v3/objects/contacts") {
      return Response.json({ results: [{ id: "c1", properties: { email: "a@example.com", favourite_glass: "" } }] });
    }
    if (url.pathname === "/crm/v3/objects/companies") {
      return Response.json({ results: [{ id: "co1", properties: { domain: "example.com", billing_country: "", tier: "gold" } }] });
    }
    if (url.pathname === "/crm/v3/objects/deals") {
      return Response.json({
        results: [{ id: "d1", properties: { pipeline: "sales", dealstage: "new", legacy_channel: "", active_tag: "inbound" } }],
      });
    }
    return Response.json({ results: [] });
  });

  const contactsReq = seenUrls.find((u) => u.startsWith("/crm/v3/objects/contacts?"));
  const companiesReq = seenUrls.find((u) => u.startsWith("/crm/v3/objects/companies?"));
  const dealsReq = seenUrls.find((u) => u.startsWith("/crm/v3/objects/deals?"));
  assert.match(contactsReq ?? "", /favourite_glass/);
  assert.equal((contactsReq ?? "").includes("old_archived"), false);
  assert.match(companiesReq ?? "", /billing_country/);
  assert.match(companiesReq ?? "", /tier/);
  assert.match(dealsReq ?? "", /legacy_channel/);
  assert.match(dealsReq ?? "", /active_tag/);

  const finding = runCheck(rule("crm.unused-custom-properties", "crm"), portal);
  assert.equal(finding.status, "missing");
  assert.equal(finding.severity, "critical");
  assert.equal(finding.process, "territory assignment");
  assert.match(finding.evidence, /3 custom property name\(s\) have no values: companies:billing_country/);
  assert.match(finding.evidence, /contacts:favourite_glass/);
  assert.match(finding.evidence, /deals:legacy_channel/);
  assert.equal(finding.evidence.includes("tier"), false);
  assert.equal(finding.evidence.includes("active_tag"), false);
});

test("crm unused custom properties stays working on contacts when optional company/deal schema scopes are missing", () => {
  const portal = snapshot({
    properties: [
      { objectType: "contacts", name: "custom_contact", label: "Custom", custom: true, required: false, filledCount: 2, totalCount: 5 },
    ],
    fetchGaps: [
      { area: "properties-companies", path: "/crm/v3/properties/companies", status: 403 },
      { area: "properties-deals", path: "/crm/v3/properties/deals", status: 403 },
    ],
  });
  const finding = runCheck(rule("crm.unused-custom-properties", "crm"), portal);
  assert.equal(finding.status, "working");
  assert.match(finding.evidence, /Company properties:.*HTTP 403/);
  assert.match(finding.evidence, /Deal properties:.*HTTP 403/);
  assert.match(finding.recommendedFix, /crm\.schemas\.companies\.read/);
  assert.match(finding.recommendedFix, /crm\.schemas\.deals\.read/);
});

test("crm unused custom properties does not pass falsely when company or deal sample is partial", () => {
  const portal = snapshot({
    properties: [
      { objectType: "contacts", name: "custom_contact", label: "Custom", custom: true, required: false, filledCount: 2, totalCount: 5 },
      { objectType: "companies", name: "company_tag", label: "Tag", custom: true, required: false, filledCount: 0, totalCount: 1 },
    ],
    fetchGaps: [{ area: "companies-partial", path: "/crm/v3/objects/companies?after=next", status: 429 }],
  });
  const finding = runCheck(rule("crm.unused-custom-properties", "crm"), portal);
  assert.equal(finding.status, "missing");
  assert.match(finding.evidence, /incomplete sample/i);

  const networkPartial = snapshot({
    properties: [
      { objectType: "contacts", name: "empty_contact", label: "Empty", custom: true, required: false, filledCount: 0, totalCount: 5 },
      { objectType: "companies", name: "company_tag", label: "Tag", custom: true, required: false, filledCount: 0, totalCount: 1 },
    ],
    fetchGaps: [{ area: "companies-partial", path: "/crm/v3/objects/companies?after=next", status: 0 }],
  });
  const networkFinding = runCheck(rule("crm.unused-custom-properties", "crm"), networkPartial);
  assert.equal(networkFinding.status, "missing");
  assert.match(networkFinding.evidence, /no HTTP response/);
  assert.equal(networkFinding.evidence.includes("HTTP 0"), false);
  assert.match(networkFinding.recommendedFix, /Run the audit again/);
});

test("loadPortal tolerates 403 on optional company schema while still reading companies and contact custom properties", async () => {
  const portal = await loadPortal("pat-na1-fixture", undefined, async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/oauth/v2/private-apps/get/access-token-info") {
      return Response.json({ scopes: ["crm.objects.contacts.read", "crm.schemas.contacts.read", "crm.objects.companies.read"] });
    }
    if (url.pathname === "/crm/v3/properties/contacts") {
      return Response.json({ results: [{ name: "custom_ok", label: "Custom OK", hubspotDefined: false }] });
    }
    if (url.pathname === "/crm/v3/properties/companies") return new Response("{}", { status: 403 });
    if (url.pathname === "/crm/v3/objects/contacts") {
      return Response.json({ results: [{ id: "c1", properties: { email: "a@example.com", custom_ok: "yes" } }] });
    }
    if (url.pathname === "/crm/v3/objects/companies") {
      return Response.json({ results: [{ id: "co1", properties: { domain: "example.com" } }] });
    }
    return Response.json({ results: [] });
  });
  assert.equal(portal.companies.length, 1);
  const finding = runCheck(rule("crm.unused-custom-properties", "crm"), portal);
  assert.equal(finding.status, "working");
  assert.match(finding.evidence, /Company properties:.*HTTP 403/);
  assert.match(finding.recommendedFix, /crm\.schemas\.companies\.read/);
});

test("contact-only property checks ignore company and deal properties with colliding names", () => {
  const portal = snapshot({
    properties: [
      { objectType: "contacts", name: "email", label: "Email", custom: false, required: true, filledCount: 5, totalCount: 5 },
      { objectType: "companies", name: "email", label: "Company email", custom: true, required: false, filledCount: 0, totalCount: 5 },
      { objectType: "contacts", name: "hubspotscore", label: "Score", custom: false, required: false, filledCount: 5, totalCount: 5 },
      { objectType: "deals", name: "hubspotscore", label: "Deal score", custom: true, required: false, filledCount: 0, totalCount: 5 },
    ],
  });
  const requiredFinding = runCheck(
    rule("crm.missing-required-properties", "crm", { names: ["email"], operatorConfirmed: true }),
    portal,
  );
  assert.equal(requiredFinding.status, "working");
  const scoreFinding = runCheck(rule("program.lead-score", "program", { names: ["hubspotscore"] }), portal);
  assert.equal(scoreFinding.status, "working");
});
