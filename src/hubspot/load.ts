import type { CampaignRecord, FetchGap, FormDef, LandingPage, MarketingEmail, PortalSnapshot, PropertyDef, Workflow } from "../types.ts";
import { countRecentSubmissions, formProtection } from "./form-protection.ts";
import { loadRules } from "../rules.ts";
import { writeScopeNames } from "../checks.ts";
import { HubSpotReadClient } from "./client.ts";
import { classifyMailAuth, lookupTxt, resilientFetch } from "./net.ts";
import { fetchPublicPage } from "./public-url.ts";

interface Page<T> {
  results?: T[];
  paging?: { next?: { after?: string } };
}

interface RawObject {
  id: string;
  properties?: Record<string, string | null>;
}

interface RawCampaign {
  id: string;
  name?: string;
  properties?: { hs_name?: string | null };
}

interface RawProperty {
  name: string;
  label: string;
  hubspotDefined?: boolean;
  archived?: boolean;
}

interface RawWorkflow {
  id: string;
  name?: string;
  isEnabled?: boolean;
  flowType?: string;
  updatedAt?: string;
  createdAt?: string;
}

interface RawStage {
  id: string;
  label: string;
  metadata?: { probability?: string; isClosed?: string | boolean };
  requiredProperties?: string[];
}

interface RawPipeline {
  id: string;
  label: string;
  stages?: RawStage[];
}

interface RawLandingPage {
  id: string;
  name?: string;
  state?: string;
  htmlTitle?: string;
  metaDescription?: string;
  url?: string;
  campaign?: string;
  campaignName?: string;
}

interface RawEmail {
  id: string;
  name?: string;
  subject?: string;
  subjectLine?: string;
  state?: string;
  currentState?: string;
  isPublished?: boolean;
  campaign?: string;
  campaignName?: string;
  primaryEmailCampaignId?: string | null;
  allEmailCampaignIds?: string[];
  subscriptionDetails?: { subscriptionId?: string | null };
}

interface RawList {
  listId?: string;
  id?: string;
  name?: string;
  processingType?: string;
  dynamic?: boolean;
}

interface RawForm {
  id: string;
  name: string;
  archived?: boolean;
  fieldGroups?: { fields?: { name?: string; label?: string; hidden?: boolean; fieldType?: string }[] }[];
  configuration?: {
    recaptchaEnabled?: boolean;
    honeypotEnabled?: boolean;
    postSubmitAction?: { type?: string } | string;
  };
  legalConsentOptions?: unknown;
  recentSubmissions?: number | null;
  submissionsCapped?: boolean;
}

interface RawDomain {
  domain?: string;
  isPrimarySitePage?: boolean;
  isPrimaryLandingPage?: boolean;
  isPrimaryEmail?: boolean;
  isUsedForEmail?: boolean;
}

function sampledContactProperties(): string[] {
  const names = new Set([
    "email",
    "firstname",
    "lifecyclestage",
    "hs_lead_status",
    "hs_analytics_source",
    "hs_predictivecontactscore",
    "hubspotscore",
    "utm_source",
    "utm_medium",
    "utm_campaign",
  ]);
  for (const rule of loadRules()) {
    if (rule.id !== "crm.missing-required-properties" && rule.id !== "program.lead-score") continue;
    const extra = rule.params.names;
    if (Array.isArray(extra)) for (const name of extra) names.add(String(name));
  }
  return [...names];
}

function emailPublished(raw: { isPublished?: boolean; state?: string; currentState?: string }): boolean {
  if (typeof raw.isPublished === "boolean") return raw.isPublished;
  const state = String(raw.state ?? raw.currentState ?? "");
  if (/DRAFT|ARCHIVED/i.test(state)) return false;
  return /PUBLISH|AUTOMATED|SCHEDULED/i.test(state);
}

function optionalText(value: string | null | undefined): string | null {
  const text = value?.trim() ?? "";
  return text.length > 0 ? text : null;
}

function closedWonFlag(value: string | null | undefined): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

const CAMPAIGN_LIST = "/marketing/v3/campaigns?limit=100&properties=hs_name";
const CAMPAIGN_ID = /^[A-Za-z0-9-]+$/;
const DEAL_PROPERTIES = [
  "pipeline",
  "dealstage",
  "hs_lastmodifieddate",
  "hs_is_closed_won",
  "hs_analytics_source",
  "hs_campaign",
];
const SAFE_PROPERTY_NAME = /^[A-Za-z0-9_-]+$/;
const MAX_CUSTOM_PROPERTIES_PER_OBJECT = 50;
const MAX_PROPERTIES_QUERY_CHARS = 2_000;

export function selectObjectProperties(baseNames: string[], rawProps: RawProperty[]): string[] {
  const selected: string[] = [];
  const seen = new Set<string>();
  let queryLength = 0;
  for (const name of baseNames) {
    if (seen.has(name)) continue;
    seen.add(name);
    selected.push(name);
    queryLength += (selected.length > 1 ? 1 : 0) + name.length;
  }
  let addedCustom = 0;
  for (const property of rawProps) {
    if (addedCustom >= MAX_CUSTOM_PROPERTIES_PER_OBJECT) break;
    if (property.hubspotDefined !== false || property.archived === true) continue;
    const name = property.name?.trim() ?? "";
    if (!name || seen.has(name) || !SAFE_PROPERTY_NAME.test(name)) continue;
    const nextLength = queryLength + (selected.length > 0 ? 1 : 0) + name.length;
    if (nextLength > MAX_PROPERTIES_QUERY_CHARS) continue;
    seen.add(name);
    selected.push(name);
    queryLength = nextLength;
    addedCustom += 1;
  }
  return selected;
}

async function loadCampaigns(client: HubSpotReadClient, gaps: FetchGap[]): Promise<CampaignRecord[] | undefined> {
  const page = await tryGet<Page<RawCampaign>>(client, CAMPAIGN_LIST, "campaigns", gaps);
  if (!page) return undefined;
  const rows: CampaignRecord[] = [];
  let assetsBlocked = false;
  for (const campaign of (page.results ?? []).slice(0, 20)) {
    if (!campaign.id || !CAMPAIGN_ID.test(campaign.id)) continue;
    const name = optionalText(campaign.properties?.hs_name) ?? optionalText(campaign.name) ?? "unnamed campaign";
    if (assetsBlocked) {
      rows.push({ id: campaign.id, name, adAssetCount: 0 });
      continue;
    }
    try {
      const assets = await client.get<Page<{ id?: string }>>(
        `/marketing/v3/campaigns/${campaign.id}/assets/AD_CAMPAIGN?limit=100`,
      );
      rows.push({ id: campaign.id, name, adAssetCount: assets.results?.length ?? 0 });
    } catch (error) {
      assetsBlocked = true;
      rows.push({ id: campaign.id, name, adAssetCount: 0 });
      if (!gaps.some((gap) => gap.area === "campaign-assets")) {
        gaps.push({
          area: "campaign-assets",
          path: `/marketing/v3/campaigns/${campaign.id}/assets/AD_CAMPAIGN`,
          status: (error as { status?: number }).status ?? 0,
        });
      }
    }
  }
  return rows;
}

function daysSince(value: string | null | undefined): number {
  if (!value) return 0;
  const then = Date.parse(value);
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.floor((Date.now() - then) / 86_400_000));
}

function optionalDaysSince(value: string | null | undefined): number | null {
  if (!value) return null;
  const then = Date.parse(value);
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / 86_400_000));
}

async function noteUnmapped(
  client: HubSpotReadClient,
  path: string,
  area: string,
  gaps: FetchGap[],
): Promise<void> {
  try {
    await client.get(path);
    gaps.push({ area, path, status: 200 });
  } catch (error) {
    gaps.push({ area, path, status: (error as { status?: number }).status ?? 0 });
  }
}

async function tryGet<T>(
  client: HubSpotReadClient,
  path: string,
  area: string,
  gaps: FetchGap[],
): Promise<T | null> {
  try {
    return await client.get<T>(path);
  } catch (error) {
    const status = (error as { status?: number }).status ?? 0;
    gaps.push({ area, path, status });
    return null;
  }
}

async function listAll<T>(
  client: HubSpotReadClient,
  path: string,
  area: string,
  gaps: FetchGap[],
  limit = 500,
): Promise<T[] | null> {
  const rows: T[] = [];
  let after: string | undefined;
  let page = 0;
  while (rows.length < limit && page < 10) {
    const joiner = path.includes("?") ? "&" : "?";
    const url = `${path}${joiner}limit=100${after ? `&after=${encodeURIComponent(after)}` : ""}`;
    let body: Page<T> | null;
    if (page === 0) {
      body = await tryGet<Page<T>>(client, url, area, gaps);
    } else {
      try {
        body = await client.get<Page<T>>(url);
      } catch (error) {
        gaps.push({ area: `${area}-partial`, path: url, status: (error as { status?: number }).status ?? 0 });
        return rows;
      }
    }
    if (!body) return rows.length > 0 ? rows : null;
    rows.push(...(body.results ?? []));
    after = body.paging?.next?.after;
    if (!after) break;
    page += 1;
  }
  return rows;
}

function mapForm(form: RawForm, html: string | null): FormDef {
  const fields = (form.fieldGroups ?? []).flatMap((group) => group.fields ?? []);
  const unmapped = fields.filter((field) => !field.name).length;
  return {
    id: form.id,
    name: form.name,
    archived: Boolean(form.archived),
    embedded: html ? html.includes(form.id) : null,
    unmappedFields: fields.length === 0 ? null : unmapped,
    gdprConsent: form.legalConsentOptions == null ? false : true,
    spamProtection: formProtection(form),
    recentSubmissions: form.recentSubmissions ?? null,
    submissionsCapped: form.submissionsCapped === true,
    followUpEmail: followUpFrom(form),
  };
}

function followUpFrom(form: RawForm): boolean | null {
  if (!form.configuration) return null;
  const action = form.configuration.postSubmitAction;
  const type = typeof action === "string" ? action : action?.type ?? "";
  return /email|follow/i.test(type);
}

export async function loadPortal(
  token: string,
  publicSiteUrl?: string,
  fetchImpl: typeof fetch = resilientFetch,
  write: (chunk: string) => void = (chunk) => {
    process.stderr.write(chunk);
  },
): Promise<PortalSnapshot> {
  const client = new HubSpotReadClient(token, fetchImpl);
  const gaps: FetchGap[] = [];
  const info = await client.tokenInfo();
  const tokenScopes = "scopes" in info
    ? { scopes: info.scopes, status: 200 }
    : { scopes: null, status: info.error };
  const scopeRule = loadRules().find((item) => item.id === "integrations.token-scopes");
  const writes = tokenScopes.scopes && scopeRule ? writeScopeNames(tokenScopes.scopes, scopeRule.params) : [];
  if (writes.length > 0) {
    write(`Warning: the HubSpot token has write scopes (${writes.join(", ")}). The auditor will not use them. Remove them from the private app.\n`);
  }
  const account = await tryGet<{ portalId?: number }>(client, "/account-info/v3/details", "account", gaps);
  const contactPropertiesResult = await tryGet<{ results?: RawProperty[] }>(client, "/crm/v3/properties/contacts", "properties", gaps);
  const companyPropertiesResult = await tryGet<{ results?: RawProperty[] }>(client, "/crm/v3/properties/companies", "properties-companies", gaps);
  const dealPropertiesResult = await tryGet<{ results?: RawProperty[] }>(client, "/crm/v3/properties/deals", "properties-deals", gaps);
  const contactProps = (contactPropertiesResult?.results ?? []).filter((property) => property.archived !== true);
  const companyProps = (companyPropertiesResult?.results ?? []).filter((property) => property.archived !== true);
  const dealProps = (dealPropertiesResult?.results ?? []).filter((property) => property.archived !== true);
  const contactQueryProps = selectObjectProperties(sampledContactProperties(), contactProps);
  const companyQueryProps = selectObjectProperties(["domain"], companyProps);
  const dealQueryProps = selectObjectProperties(DEAL_PROPERTIES, dealProps);
  const contacts = await listAll<RawObject>(
    client,
    `/crm/v3/objects/contacts?properties=${contactQueryProps.join(",")}`,
    "contacts",
    gaps,
  );
  const companies = await listAll<RawObject>(
    client,
    `/crm/v3/objects/companies?properties=${companyQueryProps.join(",")}`,
    "companies",
    gaps,
  );
  const dealPipelines = await tryGet<{ results?: RawPipeline[] }>(client, "/crm/v3/pipelines/deals", "pipelines-deals", gaps);
  const ticketPipelines = await tryGet<{ results?: RawPipeline[] }>(client, "/crm/v3/pipelines/tickets", "pipelines-tickets", gaps);
  const deals = await listAll<RawObject>(
    client,
    `/crm/v3/objects/deals?properties=${dealQueryProps.join(",")}`,
    "deals",
    gaps,
  );
  const campaigns = await loadCampaigns(client, gaps);
  const formList = await tryGet<{ results?: RawForm[] }>(client, "/marketing/v3/forms", "forms", gaps);
  const forms: RawForm[] = [];
  for (const form of (formList?.results ?? []).slice(0, 30)) {
    let detail = form;
    try {
      detail = await client.get<RawForm>(`/marketing/v3/forms/${form.id}`);
    } catch (error) {
      if (!gaps.some((gap) => gap.area === "forms-detail")) {
        gaps.push({
          area: "forms-detail",
          path: `/marketing/v3/forms/${form.id}`,
          status: (error as { status?: number }).status ?? 0,
        });
      }
    }
    if (!detail.archived) {
      try {
        const body = await client.get<{ results?: { submittedAt?: number }[] }>(
          `/form-integrations/v1/submissions/forms/${encodeURIComponent(detail.id)}?limit=50`,
        );
        const counted = countRecentSubmissions(body.results ?? [], Date.now());
        detail = { ...detail, recentSubmissions: counted.count, submissionsCapped: counted.capped };
      } catch {
        detail = { ...detail, recentSubmissions: null, submissionsCapped: false };
      }
    }
    forms.push(detail);
  }
  const flows = await listAll<RawWorkflow>(client, "/automation/v4/flows", "workflows", gaps);

  const landingResult = await tryGet<{ results?: RawLandingPage[] }>(client, "/cms/v3/pages/landing-pages", "landing-pages", gaps);
  const sitePages = await client.get<{ results?: RawLandingPage[] }>("/cms/v3/pages/site-pages").catch(() => null);
  if (landingResult && sitePages?.results?.length) {
    landingResult.results = [...(landingResult.results ?? []), ...sitePages.results];
  }
  const pageList = landingResult ?? (sitePages?.results?.length ? { results: sitePages.results } : null);
  if (!landingResult && pageList) {
    const index = gaps.findIndex((gap) => gap.area === "landing-pages");
    if (index >= 0) gaps.splice(index, 1);
  }
  const emailList = await tryGet<{ results?: RawEmail[] }>(client, "/marketing/v3/emails?limit=100", "emails", gaps);
  const legacyLists = await tryGet<{ lists?: RawList[] }>(client, "/contacts/v1/lists?count=100", "lists", gaps);
  const subscriptionPage = await tryGet<{ subscriptionDefinitions?: { id: string; name: string }[]; results?: { id: string; name: string }[] }>(
    client,
    "/communication-preferences/v3/definitions",
    "subscriptions",
    gaps,
  );
  const domainPage = await tryGet<{ results?: RawDomain[] }>(client, "/cms/v3/domains", "senders", gaps);
  const ownerPage = await tryGet<{ results?: { id: string }[] }>(client, "/crm/v3/owners?limit=100", "owners", gaps);
  await noteUnmapped(client, "/integrations/v1/me", "integrations", gaps);
  await noteUnmapped(client, "/webhooks/v3/subscriptions", "webhooks", gaps);
  await noteUnmapped(client, "/analytics/v2/reports", "reports", gaps);
  let siteUrl = publicSiteUrl;
  const primary = (domainPage?.results ?? []).find((item) => item.isPrimarySitePage || item.isPrimaryLandingPage);
  if (!siteUrl && primary?.domain) siteUrl = `https://${primary.domain}`;
  const senderDomains = [];
  for (const item of domainPage?.results ?? []) {
    if (!item.domain || (!item.isUsedForEmail && !item.isPrimaryEmail)) continue;
    const names = [item.domain, `_dmarc.${item.domain}`, `hs1._domainkey.${item.domain}`, `hs2._domainkey.${item.domain}`];
    const records = [];
    for (const name of names) {
      const values = await lookupTxt(name).catch(() => []);
      for (const value of values) records.push({ name, value });
    }
    const auth = classifyMailAuth(records, item.domain);
    senderDomains.push({ domain: item.domain, ...auth });
  }

  const contactRows = contacts ?? [];
  const companyRows = companies ?? [];
  const dealRows = deals ?? [];
  const sampledContacts = new Set(contactQueryProps);
  const sampledCompanies = new Set(companyQueryProps);
  const sampledDeals = new Set(dealQueryProps);
  const filled = (rows: RawObject[], name: string) => rows.filter((row) => (row.properties?.[name] ?? "").trim() !== "").length;
  const utmNames = ["utm_source", "utm_medium", "utm_campaign"].filter((name) => contactProps.some((property) => property.name === name));
  const mapProperties = (
    objectType: "contacts" | "companies" | "deals",
    defs: RawProperty[],
    rows: RawObject[],
    sampledSet: Set<string>,
    requiredNames: Set<string>,
  ): PropertyDef[] => defs.map((property) => ({
    objectType,
    name: property.name,
    label: property.label,
    custom: property.hubspotDefined === false,
    required: requiredNames.has(property.name),
    filledCount: sampledSet.has(property.name) ? filled(rows, property.name) : null,
    totalCount: rows.length,
  }));
  const landingPages: LandingPage[] = [];
  for (const page of (pageList?.results ?? []).slice(0, 20)) {
    let html: string | null = null;
    if (page.url) {
      try {
        html = await fetchPublicPage(page.url);
      } catch {
        html = null;
      }
    }
    landingPages.push({
      id: page.id,
      name: page.name ?? page.id,
      published: String(page.state ?? "").toUpperCase().includes("PUBLISH"),
      metaTitle: page.htmlTitle ?? null,
      metaDescription: page.metaDescription ?? null,
      html,
      hasCampaign: null,
    });
  }
  const emails: MarketingEmail[] = (emailList?.results ?? []).map((email) => ({
    id: email.id,
    name: email.name ?? email.id,
    subject: email.subject ?? email.subjectLine ?? null,
    published: emailPublished(email),
    hasCampaign: Boolean(email.primaryEmailCampaignId || email.campaign || email.campaignName || email.allEmailCampaignIds?.length),
    hasSubscription: Boolean(email.subscriptionDetails?.subscriptionId),
  }));
  const listRows = legacyLists?.lists ?? [];

  let html: string | null = null;
  let fetchError: string | null = null;
  if (siteUrl) {
    try {
      html = await fetchPublicPage(siteUrl);
    } catch (error) {
      fetchError = `Could not fetch the public site: ${(error as Error).message}`;
    }
  }

  const mapPipeline = (pipeline: RawPipeline, objectType: "deals" | "tickets") => ({
    objectType,
    id: pipeline.id,
    label: pipeline.label,
    stages: (pipeline.stages ?? []).map((stage) => ({
      id: stage.id,
      label: stage.label,
      probability: stage.metadata?.probability ? Number(stage.metadata.probability) * 100 : null,
      isClosed: stage.metadata?.isClosed === true || stage.metadata?.isClosed === "true" ? true
        : stage.metadata?.isClosed === false || stage.metadata?.isClosed === "false" ? false
        : undefined,
      requiredProperties: stage.requiredProperties ?? [],
    })),
    automatedStageIds: [] as string[],
    automationKnown: false,
    requirementsKnown: false,
  });

  const workflows: Workflow[] = (flows ?? []).map((flow) => ({
    id: flow.id,
    name: optionalText(flow.name) ?? flow.id,
    enabled: Boolean(flow.isEnabled),
    errored: null,
    enrolmentCount: null,
    daysSinceUpdate: optionalDaysSince(flow.updatedAt) ?? optionalDaysSince(flow.createdAt),
    kind: "workflow" as const,
  }));

  return {
    portalName: account?.portalId ? `Portal ${account.portalId}` : "HubSpot portal",
    fictional: false,
    contacts: contactRows.map((contact) => ({
      id: contact.id,
      email: contact.properties?.email ?? null,
      lifecycleStage: contact.properties?.lifecyclestage ?? null,
      leadStatus: contact.properties?.hs_lead_status ?? null,
    })),
    companies: companyRows.map((company) => ({
      id: company.id,
      domain: company.properties?.domain ?? null,
    })),
    properties: [
      ...mapProperties("contacts", contactProps, contactRows, sampledContacts, new Set(["email"])),
      ...mapProperties("companies", companyProps, companyRows, sampledCompanies, new Set(["domain"])),
      ...mapProperties("deals", dealProps, dealRows, sampledDeals, new Set(["dealname", "amount"])),
    ],
    pipelines: [
      ...(dealPipelines?.results ?? []).map((pipeline) => mapPipeline(pipeline, "deals")),
      ...(ticketPipelines?.results ?? []).map((pipeline) => mapPipeline(pipeline, "tickets")),
    ],
    deals: dealRows.map((deal) => ({
      id: deal.id,
      pipelineId: deal.properties?.pipeline ?? "",
      stageId: deal.properties?.dealstage ?? "",
      daysSinceUpdate: daysSince(deal.properties?.hs_lastmodifieddate),
      isClosedWon: closedWonFlag(deal.properties?.hs_is_closed_won),
      originalSource: optionalText(deal.properties?.hs_analytics_source),
      campaignId: optionalText(deal.properties?.hs_campaign),
    })),
    campaigns,
    forms: forms.map((form) => mapForm(form, [html, ...landingPages.map((page) => page.html)].filter(Boolean).join("\n") || null)),
    tracking: {
      publicSiteUrl: siteUrl ?? null,
      html,
      fetchError,
      cookieBanner: html ? /cookie|consent|onetrust|cookiebot/i.test(html) : false,
      utmFilled: utmNames.reduce((sum, name) => sum + filled(contactRows, name), 0),
      utmTotal: utmNames.length === 0 ? 0 : utmNames.length * contactRows.length,
      originalSourceFilled: contactRows.filter((contact) => (contact.properties?.hs_analytics_source ?? "").trim() !== "")
        .length,
      contactCount: contactRows.length,
    },
    workflows,
    senderDomains,
    integrations: [],
    webhooks: [],
    reports: [],
    landingPages,
    emails,
    lists: listRows.map((list) => ({
      id: String(list.listId ?? list.id ?? ""),
      name: list.name ?? "",
      dynamic: list.dynamic === true || String(list.processingType ?? "").toUpperCase() === "DYNAMIC",
    })),
    subscriptionTypes: (subscriptionPage?.subscriptionDefinitions ?? subscriptionPage?.results ?? []).map((item) => ({
      id: String(item.id),
      name: item.name,
    })),
    owners: (ownerPage?.results ?? []).map((owner) => ({ id: String(owner.id) })),
    fetchGaps: gaps,
    tokenScopes,
  };
}
