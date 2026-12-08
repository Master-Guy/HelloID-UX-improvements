# Service Automation extension, report 3: architecture and roadmap

Supersedes the transport, secrets, flag and roadmap parts of report 2. Its inventory of object families and its lockout rules for Security and Settings still apply. Evidence: live captures on the Training tenant, read-only checks on two other tenants, and public API probes, 2026-11-24 to 2026-11-30 (`research_notes/HelloID admin endpoint capture/`). "Proposed" means not yet agreed with the owner.

## Conclusions

1. Both columns can be built now. The contracts and the authorization are known.
2. Service Automation uses five transports, not four: dynamic forms have their own host.
3. The public API is the best route for MCP and PowerShell for most families. The userscript uses only the admin session (owner decision).
4. Write contracts are known for most Service Automation objects. Data sources, systems and schedules are the main gaps.
5. Importing carelessly destroys data in several places (see Import traps). These rules belong in every planner.

## Transports

| Transport | Discovery | Authorization seen | Families |
|---|---|---|---|
| SA gateway | portal `//api/v3/sa/url/<module>` | Authorization; writes also AngularAntiForgeryToken | delegated forms and their categories, approval workflows, activity, request history, data source list, product jobs (read) |
| Dynamic forms host | portal `/server/v2/bootstrap`, `applicationSettings.dynamicFormsServicePath` | Authorization; writes also AngularAntiForgeryToken | dynamic forms |
| Portal JSON | same origin | cookie is enough for the reads tested; writes send AngularAntiForgeryToken | products, agent pools, variable library, systems, group list |
| Portal MVC | same origin | cookie; writes are form posts with `__RequestVerificationToken` | self-service categories, PowerShell scripts, applications and their categories, group edit, Kendo lists |
| Identity host iframe | not reachable | not applicable | 2FA: report only |

Public API: Basic authentication, base = configured portal URL + `/api/v1`, with a client name in the User-Agent. No hostname is ever hard-coded. An authorization header is only sent to the origin it was captured from, or to an origin the portal itself returned.

Differences the clients must handle: the data source list has no `Success/Message/Data` wrapper; several deletes answer with non-JSON; the admin UI uses numbers and localized names where the public API uses strings and plain names.

## Columns

| | Last used (delegated forms) | Last requested (products) |
|---|---|---|
| Source | SA gateway `/service/activity/api/activities/delegated-forms` | SA gateway `/service/product/api/requests/history` |
| Filter | `filters.SubmissionStates[0]=Submitted` | none: denied, withdrawn and recertified included |
| Time | `addedAtUtc` of the event with activityType `DelegatedFormSubmitted` | `requestedTime` |
| Key | `delegatedFormId` to `node.data.id` | `selfServiceProductGUID` to `node.data.selfServiceProductGuid` |

- Opened-only activities exist (seen on the second tenant), so the activity's own time must not be used.
- Read in pages of 1000 until `total` is reached. `take=1000` is accepted by both and 100000 by request history; a third, larger tenant gave 5000 activities in one read (2.4 s) and confirmed paging, newest first, and that `total` follows the Submitted filter.
- Text when nothing is found: "No activity found", never "Never used". Retention is at least 642 days for requests and 419 for activities on that tenant.
- Whether `onlyrecertification=false` includes recertifications is unproven: no tenant seen has any. To honour the owner decision, read both `false` and `true` and take the maximum.
- Authorization: the gateway rejects the portal token (/server/v2/security/token). The right one is GET /server/v2/security/token/signed on the portal (session cookie, JSON string, 10 minutes). This is the route for all three components.
- A column must be moved before Actions and fitted: the grid appends new columns off-screen.

## Secrets (owner decision)

Export and import of variables must both work, the userscript included. Whether secrets are exported in plain text follows the existing setting: `exportSecrets` in the userscript, `-IncludeSecrets` in PowerShell.

| Case | Export | Import |
|---|---|---|
| Setting on | value as HelloID gives it, with `secretsIncluded` true and the existing warning | value is written |
| Setting off | `***` | `***` keeps the value in the target; a new secret is made empty and reported |

Work needed: masking today goes by key name and does not look into lists, so `{name, value, secret: true}` would be exported **in plain text**. All three copies (userscript, PowerShell, `safety.ts`) need a rule for a value beside a secret flag (`value` and `realValue`), for lists, and the same when restoring. Backups made with the setting off contain `***`, so they cannot restore a changed secret; say so in the interface. API key codes and notes, identity provider secrets and the Entra SCIM secret are masked too. Scripts are free text: scan and warn. The MCP server currently never shows a secret to Claude. That stays so (owner decision); proposed, not agreed: a flag that writes plain text to a local file only.

Variable library facts (proven on Training): the UI read returns user defined secrets in clear text in `value`; a save may contain only the changed variables, left-out ones are kept, and deleting needs `isDeleted`. The userscript import sends only what changes. PowerShell and MCP use the public API per variable.
## Route per family

| Family | MCP and PowerShell | Userscript | Write contract in the UI |
|---|---|---|---|
| Variables | API | portal | known |
| Delegated forms, categories | API | SA gateway | known |
| Dynamic forms | API | dynamic forms host | known |
| Data sources | API | SA gateway | missing (list is 403 on Training) |
| Products, actions | API plus group link calls | portal | known; non-empty groups not seen |
| Product categories | API | MVC | known |
| Approval workflows | admin session | SA gateway | known; some enum values missing |
| PowerShell scripts | admin session (no read of the script body captured) | MVC | known, except the Variables tab |
| Tasks | API, incl. disabled tasks (read) | portal and MVC | known for PowerShell tasks, `SaveAndRun` must be False |
| Groups | API | portal list, MVC edit | known, except relations |
| Applications | admin session (API has only the shell) | MVC | Generic Shortcut only |
| Application categories, agent pools | admin session (API only lists pools) | MVC, portal | known |
| Systems, schedules | admin session | portal, MVC | missing |
| Directory and synchronization settings | export only (capture of writes skipped by owner decision) | export only | not captured |
| Security, Settings | admin session, export first | same | excluded by owner rule |

PowerShell stays export-only (owner decision).

## Import traps (rules for every planner)

- `POST /products` without the `on*` lists removes all product actions. Always send them.
- `POST /products` ignores `accessGroups`: compare groups and use the link and unlink calls. `code` is mandatory on update, unique and cannot change.
- `POST /delegatedforms` needs `accessGroups` as a list of GUIDs. Posting the GET body back, or leaving it out, removes all groups.
- Deleting a delegated form leaves its dynamic form. Saving one in the UI also posts the dynamic form, which may create a version each time.
- Delegated forms refer to a dynamic form by `formOriginalGUID`.
- Deleting a product deletes its request and form data. Deleting a workflow moves its products to the default one.
- Deleting an agent pool shuts down and deletes its agents. Never offered.
- Disabled tasks are only listed with `includeDisabledTasks=true` and cannot be updated; deletes are soft (deleted tasks are not in that list); an unknown GUID answers 200 with null. The public API stores new task variables as not secret, so secret ones are refused.
- Native data sources are built in: match by name or type, never create.
- GUIDs come from the server: match by name or code and remap every reference, including data source GUIDs inside form schemas.

## Changes per component

**Userscript:** one transport per service in place of the single `gateway` object (Provisioning stays the default); capture by discovered origin instead of the hostname test `/gateway/i`, also in `fetch`; one route helper for path and hash; an append-column helper; `HelloIDUX` stays compatible. The script's `@match` and `@include` lines need "helloid" in the hostname, so users of other domains add theirs in Tampermonkey (owner decision).

**Export-HelloID.ps1:** transports (Provisioning gateway, portal with cookies, public API); API credential as PSCredential; no Provisioning gateway needed for API-only use.

**helloid-mcp:** a public API client with credentials from the configuration; a session with several origins; login must not require a Provisioning gateway; flags per area. Environment keys are not checked strictly today, so a mistyped flag is silently ignored: make it strict together with the new flags. Edits to the userscript must keep the marker strings the test harness cuts on.

## Roadmap

1. Two columns (userscript), with the smallest transport change they need.
2. Transports, configuration and secret masking in all three components.
3. Export: variables, categories, dynamic forms, data sources, delegated forms, workflows, products, tasks, scripts, systems, groups, applications.
4. Import, plan then apply, in this order: variables, groups, categories, data sources, dynamic forms, workflows, products with group links, delegated forms.
5. Directory and application export, then group and application import.
6. Security and Settings: export first, import last with the lockout rules of report 2.

## Open

Request states other than 2 (pending), 3 and 4 (approved) and 12 (returned); recertification rows; data source, system and schedule writes; application types other than Generic Shortcut; group relations.
