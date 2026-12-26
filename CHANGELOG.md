# Changelog

All notable changes to HubSpot Auditor are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.7.1] - 2026-12-26

### Fixed

- `crm.unused-custom-properties` now names contacts, companies and deals in its missing-evidence message and fix guidance, matching its multi-object sampling across all three object types ([#66](https://github.com/M-Pineapple/hubspot-auditor/issues/66), [#70](https://github.com/M-Pineapple/hubspot-auditor/pull/70)).
- `email.stale-workflows` now prints full workflow names with their IDs instead of truncating names at 40 characters, so every listed workflow is uniquely identifiable ([#67](https://github.com/M-Pineapple/hubspot-auditor/issues/67), [#70](https://github.com/M-Pineapple/hubspot-auditor/pull/70)).
- `resolveWithDoh` now requires DNS `Status` 0 and validates that returned `Answer` records parse as valid IPv4 (`A`) or IPv6 (`AAAA`) addresses before connecting ([#69](https://github.com/M-Pineapple/hubspot-auditor/issues/69), [#70](https://github.com/M-Pineapple/hubspot-auditor/pull/70)).

### Security

- The CLI `examples/` write guard now resolves real paths on `--out` and each output file before writing, including dangling symlinks, blocking live report writes that resolve inside `examples/` ([#68](https://github.com/M-Pineapple/hubspot-auditor/issues/68), [#70](https://github.com/M-Pineapple/hubspot-auditor/pull/70)).

## [1.7.0] - 2026-12-26

### Added

- Multi-object custom property sampling across contacts, companies, and deals (`GET /crm/v3/properties/companies` and `GET /crm/v3/properties/deals` allowlisted), with bounded per-object sampling, non-blocking optional company and deal schema scopes, and partial-sample protection ([#58](https://github.com/M-Pineapple/hubspot-auditor/issues/58), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).
- Inactive and stale workflow check (`email.stale-workflows`) powered by paginated reads of `GET /automation/v4/flows` and `updatedAt` timestamps, with graceful scope-skip handling when `automation` is unavailable ([#58](https://github.com/M-Pineapple/hubspot-auditor/issues/58), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).

### Fixed

- Preserved the first campaign when `/assets/AD_CAMPAIGN` fails instead of silently dropping it from the snapshot ([#61](https://github.com/M-Pineapple/hubspot-auditor/issues/61), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).
- Handled null-body HTTP statuses (`204`, `205`, `304`) and invalid status codes in `requestHttps`, and added timeouts and `response.ok` guards to the DNS-over-HTTPS helpers ([#62](https://github.com/M-Pineapple/hubspot-auditor/issues/62), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).
- Scoped `crm.missing-required-properties` and `program.lead-score` to contact properties so company or deal property names cannot collide ([#58](https://github.com/M-Pineapple/hubspot-auditor/issues/58), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).

### Security

- `isNonPublicAddress` now validates IPv6 hex groups and fails closed on unparseable addresses, and the CLI `examples/` write guard matches both `/` and `\` separators case-insensitively before live API reads ([#63](https://github.com/M-Pineapple/hubspot-auditor/issues/63), [#64](https://github.com/M-Pineapple/hubspot-auditor/pull/64)).
- Updated transitive dependencies in `package-lock.json` (`cross-spawn` 7.1.2, `hono` 4.13.28, `@hono/node-server` 2.2.0). `npm audit` reports 0 vulnerabilities.

## [1.6.0] - 2026-12-17

### Added

- Baseline snapshot diffing via `--baseline <file>` on the CLI and optional `baselinePath` (confined to bare `.json` filenames under `reports/`) on the MCP `run_audit` tool, highlighting new issues, worsened findings, resolved findings, improved findings, and removed checks ([#57](https://github.com/M-Pineapple/hubspot-auditor/issues/57), [#59](https://github.com/M-Pineapple/hubspot-auditor/pull/59)).
- CI quality-gate exit codes via `--fail-on <critical|high|medium|low>`, exiting with code `2` when active findings (or regressions when combined with `--baseline`) meet or exceed the threshold, while still writing reports and stdout before exit.
- Strict CLI flag validation rejecting unknown or typoed flags, duplicate value flags, unexpected positionals, and invalid `--flag=value` forms with exit code `1`.
- Subtle repository link footer (`https://github.com/M-Pineapple/hubspot-auditor`) in generated Markdown and PDF reports.

## [1.5.3] - 2026-11-10

### Security

- Updated `zod` from 3.25 to 4.6.7 (GHSA-mrhx-c7xc-m3w5, memory exhaustion on large arrays) and `@modelcontextprotocol/sdk` to 1.32.2. The lockfile now resolves `body-parser` 2.4.0 (GHSA-27r3-jxmh-p828), `fast-uri` 3.1.9 (GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp) and `qs` 6.17.1 (GHSA-6pq8-jhm2-2vcw). `npm audit` reports 0 vulnerabilities.
- The publish workflow pins npm to 12.2.2 and `mcp-publisher` to v1.8.8 with a SHA-256 check, instead of installing the latest release of each.

## [1.5.2] - 2026-10-23

### Added

- A start-up check reads the private app token scopes and warns when a write scope is present. HubSpot requests are limited to a GET allowlist plus that one token-info POST. Closes [#37](https://github.com/M-Pineapple/hubspot-auditor/issues/37) ([#46](https://github.com/M-Pineapple/hubspot-auditor/pull/46)).
- Closed-won deal attribution reports the original-source share for sampled deals. The campaign list and ad-campaign asset reads are allowlisted GETs and need the optional `marketing.campaigns.read` scope. Ad spend stays `needs_operator_confirmation`. Closes [#41](https://github.com/M-Pineapple/hubspot-auditor/issues/41) ([#47](https://github.com/M-Pineapple/hubspot-auditor/pull/47)).

### Changed

- The README states the sample sizes for contacts, companies, deals, forms, and pages.

### Fixed

- Failed later pages of contacts, companies, or deals now produce missing findings with the incomplete sample and read error identified. Contact-based property, tracking, scoring, and funnel checks also honour contact read failures. Thanks to [@harrisonoconnorhover](https://github.com/harrisonoconnorhover) for [#42](https://github.com/M-Pineapple/hubspot-auditor/pull/42).
- Required-property fill checks no longer pass when a required field is absent or unsampled, even after operator confirmation. Known fill-rate failures remain broken and identify any additional required fields that could not be assessed. Thanks to [@harrisonoconnorhover](https://github.com/harrisonoconnorhover) for [#43](https://github.com/M-Pineapple/hubspot-auditor/pull/43).
- The deal-stage probability check excludes Closed Lost (0%) and Closed Won (100%), so the default HubSpot pipeline is not flagged for its correctly configured Closed Lost stage. Stage labels do not affect this classification. Thanks to [@harrisonoconnorhover](https://github.com/harrisonoconnorhover) for [#44](https://github.com/M-Pineapple/hubspot-auditor/pull/44).
- The deal-stage probability check now honours explicit `isClosed` metadata, so an open stage at 0% is still flagged. Stages without this metadata retain the 0%/100% fallback. Thanks to [@harrisonoconnorhover](https://github.com/harrisonoconnorhover) for [#45](https://github.com/M-Pineapple/hubspot-auditor/pull/45).

## [1.5.1] - 2026-10-20

### Fixed

- The unused custom properties check reports missing evidence when no custom properties have sampled contacts, instead of passing or recommending archival from an empty sample. Thanks to [@harrisonoconnorhover](https://github.com/harrisonoconnorhover) for the fix in [#39](https://github.com/M-Pineapple/hubspot-auditor/pull/39).
- The server description is 100 characters or fewer, so the MCP Registry can accept version 1.5.0.

## [1.5.0] - 2026-10-18

### Added

- Each finding names the business process it affects. The report and the 30/60/90 plan are ordered by that process, then by severity. One territory or billing fault outranks a longer list of unused fields.
- Each plan item names a suggested owner role and a retest.
- A check can return `needs_operator_confirmation` when a pass depends on a business rule a read-only token cannot prove. Set `params.operatorConfirmed` to true on that check after you accept the rule.
- Spam protection lists live forms with no captcha and no honeypot field, with a 30-day submission count when the read succeeds. A public form with submissions ranks above a form that is not embedded. When the API cannot confirm protection, the check is `needs_operator_confirmation` instead of a pass.

### Changed

- The publish workflow retries the MCP Registry step so a new npm version can appear, and can publish the registry entry alone when the package is already on npm.
- The score still counts only working checks. Confirmation is not a pass. The Harbour Glass sample stays at 30.

## [1.4.5] - 2026-10-15

### Added

- GitHub Actions workflow to publish `v*` tags to npm with Trusted Publishing (OIDC) and to the MCP Registry.

## [1.4.4] - 2026-10-15

### Security

- Site checks block a few more non-public address forms, and the PDF report writer refuses to follow symbolic links in the reports folder. Details are in a private advisory. Please update once released.

### Changed

- CI: actions pinned to commit SHAs (#22).

## [1.4.3] - 2026-10-13

### Security

- Site checks now block more non-public addresses, including IPv6 forms that embed IPv4. Please update.

## [1.4.2] - 2026-10-13

### Added

- `mcpName` for the official MCP Registry, plus `server.json` and an MCPB manifest.

## [1.4.1] - 2026-10-13

### Changed

- Republished so the npm maintainer record uses the current account email.

## [1.4.0] - 2026-10-13

### Added

- A TypeScript build that emits JavaScript under `dist/`. The `hubspot-auditor` command and the MCP server run that compiled output, so Node no longer needs `--experimental-strip-types`.
- `prepublishOnly` runs the build so an npm publish ships `dist/`, `rules/`, and `demo/`.
- A GitHub Actions workflow that runs the build and the tests.

### Changed

- MCP client configs use `npx -y hubspot-auditor`. From a git clone, run `npm run build` first and start `node dist/main.js`.

### Fixed

- The form mapper no longer lists `followUpEmail` twice, so the TypeScript build can emit.
- The PDF test looks for demo contact domains instead of any `@` byte, which font streams can contain.

## [1.3.2] - 2026-10-13

### Fixed

- Site fetches also reject IPv6-mapped forms of private and loopback addresses, including `[::ffff:127.0.0.1]`, which Node rewrites to `::ffff:7f00:1`.

## [1.3.1] - 2026-10-12

### Fixed

- Site fetches require `https`, reject non-public addresses, and re-check redirects.
- `run_audit` writes a PDF only as a file name under `reports/`, and does not overwrite unless asked.
- HTTP 429 and 5xx are retried, then reported as throttling or an outage.
- Portal names in evidence are shortened and stripped of control characters.
- Sender TXT lookups use the system resolver first. Set `HUBSPOT_AUDITOR_DOH=0` to disable the DNS-over-HTTPS fallback.
- The `hubspot-auditor` command runs through a Node shim, so a fresh install does not need a TypeScript build.

## [1.3.0] - 2026-10-12

### Added

- Brand checks for a logo, a favicon, a level-one heading, and the colour palette. Extra phrases stay optional.
- Sender authentication is read from SPF, DKIM, and DMARC records for the portal's email domains.
- Published emails are checked for a subscription type. Record owners are checked.
- The lifecycle funnel is read from contact stages when HubSpot does not return a report object.
- Lists, subscription types, email campaign links, and form follow-up actions are read from the fields HubSpot actually returns.
- When no public site URL is passed, tracking uses the portal's primary site domain.

## [1.2.0] - 2026-10-12

### Added

- A PDF report with the score, a working, broken, and missing bar, each finding and its fix, and the 30/60/90-day plan.
- `run_audit` accepts `pdfPath`. The CLI writes a `.pdf` next to the Markdown and JSON when you pass `--out`.

### Fixed

- When the system resolver cannot find `api.hubapi.com`, reads fall back to DNS over HTTPS and connect with the original host name.
- A failed lookup is reported as no HTTP response, rather than as a missing scope.

## [1.1.0] - 2026-10-12

### Added

- Landing page checks for a published page, title, meta description, tracking script, and call to action.
- Optional brand markers in `rules/brand.yaml`. The check stays missing until you set your own markers.
- Buyer-journey email hooks in `rules/journey.yaml`. Each stage looks for a published email or an active workflow.
- Program checks for dynamic lists, lead score, email subscription types, and campaign links.

### Fixed

- A failed ticket-pipeline read no longer hides deal pipeline checks.
- Contact fill rates count only properties that were requested. An unsampled property is not treated as empty.
- The audit does not choose a company domain as the public site. Pass `--site` for that check. Landing pages use their own CMS URL.

## [1.0.0] - 2026-10-12

### Added

- Read-only HubSpot audit over stdio MCP and a local CLI.
- Auditors for CRM, pipelines, forms, tracking, email, integrations, and reporting.
- Versioned YAML checks, a fictional demo portal, and a scored Markdown and JSON report with a 30/60/90-day plan.
