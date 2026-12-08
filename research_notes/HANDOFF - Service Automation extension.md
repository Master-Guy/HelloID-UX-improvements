# Handoff: HelloID Service Automation extension (state at end of session, 2026-11-24)

Read first: reports/HelloID Service Automation export plan 3.md (supersedes the transport, secrets, flag and roadmap parts of report 2), then the notes in research_notes/HelloID admin endpoint capture/ (public_api_coverage.md, public_api_live_probe.md, public_api_write_probe.md, service_automation_live.md, directory_security_live.md, settings_and_table_dom.md).

## Goal
Extend the userscript, Export-HelloID.ps1 and helloid-mcp from Provisioning-only to Service Automation (Self-Service, Delegated Forms, Automation), Directory, Applications, Security/Authentication and Settings: export, backups, import, MCP management behind separate flags, plus two table columns.

## Decisions made by the owner (fixed)
- Column 'Last used' on /admin/delegatedforms/ counts SUBMITTED forms only. Column 'Last requested' on /admin/selfservice/products/ INCLUDES cancelled and denied requests.
- Userscript never uses the public API (admin session only). MCP gets API credentials via its configuration; PowerShell script via parameters (SecureString/credential, never logged, never exported).
- MCP reads are flag-gated as well as writes; browser/API are only permission-restricted. Run-flags (anything that runs a task/form) are separate from read/write flags. Separate flags per area (serviceAutomation, delegatedForms, directory, security, settings, ...), backup/restore flags too. DESIGN.md must be updated before adding flags (its rule: no undocumented features).
- API-first wherever the public API covers a family (security, stability, maintainability, token cost); admin session for the rest.
- NEVER hard-code hostnames. Only Training tenants run on *.helloid.training; other environments use any domain. Derive API base and portal URLs from the configured environment URL.
- Browser write tests on the Training tenant are allowed (create/edit/delete test objects named zz-uxtest-*), EXCEPT security settings (roles, policies, IdPs, SMS/RADIUS, API keys, 2FA, password/mobile settings) and Settings pages. The owner paused work once: agents were stopped. Always clean up zz-uxtest-* objects.
- Project rules: DryRun guard on target-system scripts; HelloID Provisioning has no API-key auth (admin session only); answer questions before implementing; delegate non-small builds to agents.

## Verified findings (short)
- Admin UI transport: portal host; Service Automation gateway discovered via GET //api/v3/sa/url/<module> (modules seen: activity, delegated-forms, jobs, product, recertification), calls go to <gateway>/service/<module>/api/...; other lists on portal /server/v2/..., legacy MVC /admin/<Controller>/getall (Kendo keys take, skip, page, pageSize, virtual); Settings pages are server-rendered HTML forms with anti-forgery token; 2FA pages are cross-origin iframes. Userscript currently captures only a header from hosts matching /gateway/i and routes by location.hash: both need changes for SA (path-routed, host without 'gateway').
- Column data: activity = SAGW GET /service/activity/api/activities/delegated-forms?language&skip&take&search&searchFields (rows carry form GUIDs); request history = SAGW GET /service/product/api/requests/history?language&skip&take&search&searchFields&onlyrecertification. Response bodies NOT yet captured (field names, timestamp format, cancelled/denied status values unknown). Both target tables are AG Grid (Angular): add columns via grid API (findGridApi + setColumnDefs); GUID in row data (delegated forms node.data.id, products node.data.selfServiceProductGuid).
- Public API (gitignored/HelloID_Original.yaml, identical to _Bundled.yaml; 35 paths; keep these local, they are gitignored): covers delegated forms/categories, dynamic forms, data sources, products, product categories, variables, tasks (partial), groups, users, roles, agent pools (list), applications (shell only). NOT covered: approval workflows, activity/request history, Systems, schedules, application categories, mapping sets, AD configs, IdPs, access rules, sign-on/password policies, password self-service, mobile app, API keys, 2FA/OATH, SMS, RADIUS, certificates, Settings. Live probe confirmed read access, N+1 pattern (delegated form task and product actions only on single GET), secret variables returned in clear (must mask), /product-assignment lacks denied/cancelled, 'take' ignored on /delegatedforms. Write probe: create/update/delete verified for variables, delegated form categories, product categories, dynamic forms (update = new version, same formOriginalGUID), delegated forms (GET body round-trips), static data sources, groups; client-supplied GUIDs rejected.
- Secrets seen in UI: Entra SCIM secret shown in cleartext, API key secret present in page HTML, an API key Note column held a pasted key/secret, IdP client secrets are plain inputs. All must be masked in exports. Recommend rotating the Entra SCIM secret and the API key whose credentials were pasted in chat.

## Session 2026-11-26
- Setup: credentials now in `.claude/settings.local.json` (gitignored) as HELLOID_PORTAL_URL / HELLOID_API_KEY / HELLOID_API_SECRET; Node is not on PATH, so probes ran in PowerShell 7 (Invoke-RestMethod). Claude in Chrome was not available and the browser-use plugin failed to connect, so step 2 did not start.
- Leftover check: API lists clean.
- Step 1 done, results in public_api_write_probe.md "Round 2". Key points: product accessGroups are read-only on POST /products (use group link/unlink endpoints), product code mandatory and immutable on update; delegated form POST needs accessGroups as a GUID array and posting the GET body back wipes them; data source full-body updates work and /datasource/all includes scripts; GET /automationtasks hides disabled tasks, disabled tasks cannot be updated, task DELETE is soft.
- Housekeeping: check Automation > Tasks in the UI for zz-uxtest-task-* (7 created, deleted via API, possibly still visible as disabled/tombstones).

## Session 2026-11-30 (browser, step 2 reads)
- Claude in Chrome works; owner signs in by hand. Results: ui_response_shapes.md. Admin menu links do full page loads (reinstall the recorder per page); in-app Edit keeps it. Output filter blocks query strings and long path strings: return short labels.
- Both columns unblocked: activity rows carry events[] (use activityType DelegatedFormSubmitted, delegatedFormId, addedAtUtc); request history rows carry selfServiceProductGUID, requestedTime, state (2 pending, 4 approved).
- Portal endpoints accept the cookie alone, except that /api/v1/dynamicforms* uses an Authorization header (cookie-only fetch gave 404). Data source list is 403 on Training but 200 on a second, non-Training tenant (read-only check; shape captured).
- Automation > Tasks in the UI: no zz-uxtest-* left (housekeeping item above closed).
- Owner decision (2026-11-30): a recertification COUNTS as 'requested' for the 'Last requested' column. Owner also approved capturing UI save/delete requests on zz-uxtest-* objects (Training tenant only).
- Step 2 still open: maximum take and retention, a Blocked or failed activity, other state numbers, approval workflow steps with several approvers, security/Settings Kendo grids, and all UI write contracts.

## Session 2026-11-30 part 2 (UI write contracts)
- Results: ui_write_contracts.md (self-service categories, approval workflows, PowerShell scripts, delegated form categories, products + actions, delegated forms, dynamic forms, application categories, agent pools, variable library shape) and the last section of ui_response_shapes.md. All created zz-uxtest-* objects were deleted and checked.
- New transport: the dynamic forms service has its own host, discovered via PORTAL /server/v2/bootstrap applicationSettings.dynamicFormsServicePath (bootstrap also has dataSourceServiceUrl).
- Import traps: public API POST /products without on* lists wipes product actions; deleting a delegated form leaves its dynamic form; agent pool delete removes its agents; variable library Save posts the user defined variables only (corrected; see ui_write_contracts.md); partial saves proven safe.
- Capture rule reminder: a hook that would have kept the page's Authorization header in page memory was installed once by mistake, caught nothing and was removed. Rewrite query values on the page's own requests instead.
- Remaining in step 2: caps/retention (needs a tenant with more data), state numbers beyond 2 and 4 (data), data source/task/application/system/schedule/directory UI writes.
## Owner decisions 2026-11-30 (answers to the end-of-session questions)
- Read-only check of request history and activity on a larger, non-Training tenant approved (counts, ages in days and state numbers only).
- UI write capture for applications and groups on Training approved; directory and synchronization settings are skipped (as proposed).
- Variables: both export AND import must work in the end product, in the userscript too. Whether secrets are exported in plain text follows the configuration setting for that.
- Report 3 and the DESIGN.md section (agreed versus proposed) are written; the two columns are built first. The variable library save was proven later the same day (partial lists are safe).
## Owner decisions 2026-11-30 (second set)
- Editing, writing and deleting on Training approved (incl. the variable library save). Standing exclusion of security and Settings pages kept.
- A further, larger production tenant may be used READ-ONLY for missing information (its name is not recorded here).
- MCP: plain-text secrets never go to Claude. API credentials may be stored in the gitignored config.json, never to Claude or Git.
- Flag names and "safety.readOnly also switches run flags off" agreed.
- Custom domains: users add their own domains in Tampermonkey; @match/@include stay as they are.
- Export-HelloID.ps1 stays export-only.
## Owner decisions 2026-11-30 (third set)
- MCP: add `allowExportSecrets` (default false; plain text to a local file only, never to Claude). MCP login without a Provisioning gateway: yes.
- Mistyped settings: owner asked how it would refuse; open until answered (refuse to start, or force read-only with a warning). Do not implement yet.
- Build: go ahead with everything (masking first).
- First browser test of the columns by the owner: Last used gives 401 from the activity endpoint; Last requested shows no column and no error.
## Owner decisions 2026-11-30 (fourth set)
- Training: exports and imports may be run, and anything may be written, edited or deleted there, without asking. This lifts the earlier exclusion of security and Settings pages ON TRAINING ONLY. Other tenants stay read-only.
- Working practice kept: zz-uxtest-* objects first; before changing an existing Training object, record its state and put it back; no change that can lock the owner out (identity providers, access rules, sign-on, 2FA, own role, API key in use) or switch off a protection without asking.
- Mistyped MCP settings: refuse to start, naming the key.
## Owner decisions 2026-11-30 (fifth set)
- npm ci in helloid-mcp approved and done (--ignore-scripts, 123 packages, 0 vulnerabilities, lock file unchanged). Type check passes, 372/372 tests pass.
- Values with a secret name inside lists are masked by name too, in all three tools, also for Provisioning. `***` there keeps the target's value; a masked secret that cannot be matched makes that item fail (no silent emptying) in userscript and MCP alike.
- Column in 2026-11-30.2: hidden by HelloID during grid initialisation; fix assigned for 2026-11-30.3.
## Columns build (2026-11-30, uncommitted)
- Both columns are in HelloID-UX-improvements.user.js (@version 2026-11-30.1), README and CHANGELOG. node --check, import-equivalence.test.ts (13/13) and an offline test (8/8) pass per the building agent. NOT tested in a browser. Open: does the SA gateway accept the portal token (products page), column layout in the real grids. main is auto-updated by Tampermonkey: do not push before a browser test.
- Next: transports, configuration and masking of secret-flagged values in all three components (do this before any variable export).

## Build state 2026-11-30 (uncommitted)
- Userscript 2026-11-30.3: columns (incl. hidden-column fix), SA export/import, masking by name in lists, AngularAntiForgeryToken from cookie XSRF-FORM-TOKEN. Offline tests pass; NOT yet run in a browser. Live test list: agent report, 14 checks (columns, menu export, secrets search, re-import without changes, each kind create/update on zz-uxtest-*).
- Export-HelloID.ps1 2026-11-30.3: SA export through the public API; proven on Training (disabled tasks, product actions, secret task variables masked). CHANGELOG entry still to add.
- helloid-mcp: strict config, login without Provisioning, SA read/export/plan/apply for four areas; 426 tests. Never run against real HelloID; read-only smoke test needs the owner's approval. DESIGN.md 'Chosen, to be confirmed': 17 choices.
- Differences to settle: top-level lists of secrets in target configurations (userscript exports them in clear, MCP masks), PowerShell also masks names in mapping/permission lists, form field `key` as identity (MCP only).
## Not done / next steps
1. ~~Product API writes, accessGroups, data source full-body update, task create, PowerShell data source~~ (done 2026-11-26). Remaining API items: product actions (onApprove etc.), product task (automationContainer 2), whether update can disable an enabled task.
2. Browser capture, one object family at a time, with a page-side fetch/XHR recorder (key names and types only, never tokens): response shapes for activity, request history, products overview, getallforgrid, approval workflows, dynamic form (version digit in /api/v?/dynamicforms), variable library masking, systems, agent pools, Kendo grids; and UI write contract (create/update/delete methods and bodies) for approval workflows, PowerShell scripts, categories, products, delegated forms, applications, agent pools. The earlier agents were stopped before saving results.
3. Human captures still needed: see the checklist at the end of report 2 (certificates with sample data, company/appearance page source, 2FA iframe endpoints, applications/SMS/RADIUS sample data, the 403 on /admin/datasources/datasource).
4. Then report 3 (hybrid API-first architecture, revised roadmap), DESIGN.md update, and implementation in phases: transport/config, the two columns, SA export/import, directory/apps, security (import last, lockout guards), settings.
5. Housekeeping: one browser tab may still show an unsaved 'Create category' form (nothing saved). Check for leftover zz-uxtest-* objects at the start of the next session.

## Build state 2026-12-01

- Owner proved the Provisioning login of Export-HelloID.ps1 on Training (schedules). The read-only MCP test on Training passed (8 kinds, 48 GETs, 0 failures). 
- Userscript 2026-11-30.3 was tested live on Training: both columns, export of all 15 pages, re-import of 7 kinds unchanged, creating and changing. Variable secrets proven (written, masked, kept). All zz objects deleted, counts as before.
- It found bugs, fixed in 2026-11-30.4 (see CHANGELOG; contracts in ui_write_contracts.md). 2026-11-30.4 is NOT yet tested in the browser. To test: PowerShell script, categories with translations, group names, form and application categories, a new product with groups and more fields (groups in the create call are not proven), Provisioning export and re-import, the menu's full export.
- Owner on the MCP choices: agreed with the recommendations, but Claude must be able to request unmasked secrets explicitly. Being built for secret literals in scripts only; whether it also holds for other secrets ("never to Claude" before) is asked.
- Still refused for products: segregation, old-style actions, a form, variables of actions.

## Live retest 2026-12-08 (userscript 2026-12-08.1, Training)

All fixes of 2026-11-30.4 proven: group names in exports (directory sources), category translations exported, delegated form category and application category created, PowerShell script created, exported with its script and re-imported as unchanged, product created with group, time limit (86400 s), maxCount, action agent pool, SKU stored in capitals, visibility Disabled; no "differs after saving" notes. All zz objects deleted, counts as before.
Owner decisions: MCP may show secrets unmasked on an explicit per-call request, only for environments with the setting allowUnmaskedSecrets (being built); audit log stays local (audit.dir, default %LOCALAPPDATA%\helloid-mcp\audit), unmasked answers fail closed when the audit line can't be written.
