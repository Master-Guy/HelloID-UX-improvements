# Admin UI response shapes (Training tenant, browser capture, 2026-11-30)

## Transport answer: portal endpoints accept the session cookie alone
Plain same-origin fetch from the admin page, no Authorization header set: 200 for /server/v2/admin/products/overview, /server/v2/admin/products/product/{guid} and /groups, /server/v2/productaction/getall/{guid}, /server/v2/admin/agentpools and /select, /server/v2/variable/library, /server/v2/admin/provisioning/systems/getbyfilter, /admin/selfservice/categories/getall, /admin/automation/GetAllActive. Kendo getall works as GET with take, skip, page, pageSize. (SAGW not tested this way.)

## Portal shapes
- products/overview: `{data:[{selfServiceProductGuid, name, description, icon, faIcon, useFaIcon, visibility (number)}], total}`. No last-request field.
- products/product/{guid}: `{selfServiceProductGUID, name{en,nl,fr,de,it,es}, description{same}, code, categories[string], approvalWorkflowGUID, agentPoolGUID, managedByGroupGUID, dynamicFormGUID, accessGroups (null), visibility, multipleRequestOption, requestCommentOption, limitType (numbers), ownershipMaxDuration, allowManagerOverrideForTimeLimit, showPrice, price (string), hasRiskFactor, riskFactor, maxCount, sourceIdentifier, returnOnUserDisable, segregation[], icon, faIcon, useFaIcon}`. Enums are numbers here, strings in the public API; names are localized here, plain in the public API.
- products/product/{guid}/groups: `{data:[{groupGUID, id, name, source, immutableId, integrationGUID, lastSyncGUID, managedByUserGUID, options, updateSequenceNumber}], total}`.
- productaction/getall/{guid}: [] on the sample.
- agentpools/select: `[{agentPoolGUID, name, isDefault}]`; agentpools: the same plus `agents[]`.
- categories/getall: `{data:[{SelfServiceCategoryGUID, Name{EN,NL,FR,DE,IT,ES}, Options, IsNew, IsEnabled, UseFaIcon, FaIcon, Icon}], total}` (PascalCase).
- automation/GetAllActive: `{data:[{AutomationTaskGuid, Name, ObjectGUID, AgentPoolGUID, AutomationContainer, AutomationStoreTask*(Id, Version, Editor, ExecutionEntry, ExecutionEnvironment, ExecutionMinimumVersion, ExecutionType), CurrentRun{}, LastRun{}, Options, MetaData, ScriptTimeout, EmailAddresses, SerializedSchedules, PrefilledVariables, Variables, USN, IsNew, SaveAndRun}], total}`.
- variable/library: `[{id, name, value, realValue, itemType, itemGuid, typeConstraint, options, secret, resolvesTo, isNew, isDeleted, isAdded, isTemp, isUpdated, isScriptVariable}]`. **`value` of the 3 secret variables is a non-empty string not consisting of mask characters**, so probably in clear (values not inspected; `realValue` not classified). Mask both `value` and `realValue` by the `secret` flag.

## Approval workflow detail (in-app Edit from the list)
- SAGW GET /service/product/api/approval-workflows/{guid} (observed with a hyphen; the 2026-11-24 note has /approval/workflows/{guid}): `{Success, Message, Data:{approvalWorkflowGUID, name, isDefault, isEnabled, reminderEnabled, reminderTimeout, approveCommentRequired, denyCommentRequired, notifyRequester, requestingUserMustApprove, approvalOptionSelection (string), autoActionEnabled, autoActionUnit, autoActionTimerInUnits, autoOptionSelection (string), isDefaultEmailEnabled, showAnticipatedApprovers, specifyApprovers, hideApproveButtons, userAccountScopes:[{id, objectGUID, value, selectorType (number), order, corrupted}]}}`.

## Delegated forms list
- SAGW GET /service/delegatedform/api/delegatedform/getallforgrid: `{Success, Message, Data:{data:[{id, dynamicFormId, automationTaskId, name, job, slug, icon (string), isEnabled, hideSummary, accessGroups[string], categories[]}], total}}`. No last-used field.

- Products of a workflow: GET .../approval-workflows/{guid}/products -> `{Success, Message, Data:{total, data:[{selfServiceProductGUID, name, description, icon, faIcon, useFaIcon}]}}`.

## Delegated form detail (in-app Edit)
- SAGW GET /service/delegatedform/api/delegatedform/{guid}: list row keys plus `job:{id, name, script, includedVariableNames, agentPoolId, runInCloud}`; `accessGroups` and `categories` are string arrays (unlike the public API, which returns objects). `automationTaskId` null and PORTAL /server/v2/automationtasks/getForObject/{guid} returned null on the sample: the script lives in `job`.

## Dynamic forms
- Version digit is v1: PORTAL GET /api/v1/dynamicformsgrid (200 for the page) and /api/v1/dynamicforms/{guid}: `{Success, Message, Data:{dynamicFormGUID, formOriginalGUID, name, version, options, isPendingDelete, isUpdated, formSchema (JSON as a STRING; array in the public API)}}`.
- The page sends an Authorization header on /api/v1/dynamicforms/{guid} (header name only observed). A plain cookie-only fetch of dynamicformsgrid with skip, take, search gave 404 on v1, v2 and v3. CORRECTED the same day: these paths live on a separate dynamic forms host (see ui_write_contracts.md), not on PORTAL, so the 404s were a wrong-host error and cookie-only access there is untested.

## Data sources list
- SAGW GET /service/datasource/api/datasource: 403 again (third time in two sessions; discovery //api/v3/sa/url/datasource is 200). Cause unknown; probably not a race with other tabs, since only one tab was used this time. The page itself shows the error.
- **Works (200) on a second, non-Training tenant** (2026-11-30, strictly read-only: page load and list search only). So the 403 is specific to the Training tenant or the account's rights there, not to the endpoint.
- Query: skip, take=100, plus search once text is entered. Page sends an Authorization header (name only observed).
- Envelope is `{data:[...], total}`, WITHOUT the Success/Message/Data wrapper used by the other SAGW families. 8 of 8 rows returned.
- type 4, discriminator PowerShellDataSource (6 rows): `{dataSourceGUID, name, type, discriminator, script, runInCloud, agentPoolGUID (null on all 6), model:[{key, type}], input:[{key, type, description, translateDescription, inputFieldType, options, discriminator}]}`. The full script is in the list: no per-item read needed, and inline secrets in scripts are exposed there too.
- type 1, discriminator NativeDataSource (2 rows, Groups and Users): `{dataSourceGUID, name, type, discriminator, nativeType, model[], input[]}`; the grid shows no Edit/Delete for them, so treat as built-in: map by nativeType/name, never import.
- type 2 (static): none on that tenant, shape not seen in the UI.

## Leftover check
Automation > Tasks (UI) shows only the directory sync task: no zz-uxtest-* tasks visible.

Method: Claude in Chrome on the owner's signed-in admin session. In-page fetch/XHR recorder that keeps method, path shape, query key names, status and key names/types only. Values kept only for short enum-like fields (status/state/activityType) and non-personal filter parameters. No headers, tokens, names or GUIDs recorded. Read-only: only search boxes and list filters were used. SAGW = Service Automation gateway, discovered via PORTAL //api/v3/sa/url/<module>.

Menu links between admin pages do a FULL page load: an in-page hook does not survive navigation.

## Delegated form activity ('Last used' column): /admin/delegatedforms/activity/
- SAGW GET /service/activity/api/activities/delegated-forms, 200. Query: language=EN, skip=0, take=25, search, searchFields (empty).
- Server-side submission filter: `filters.SubmissionStates[0]=Submitted`, `[1]=NotSubmitted`. UI options: Submitted, Not submitted, Blocked. With all three ticked the UI sends no filter at all, so the wire value for Blocked was not seen.
- Envelope: `{Success, Message, Data:{data:[...], total}}`.
- Row: `{id, startedByUser (guid), addedAtUtc, events:[...]}`. **The form GUID and the submission state are not on the row itself, they are in `events[]`.**
- Events (one sample row, 3 events), all with `$type, activityType, id, activityId, addedAtUtc`:
  | activityType | extra keys |
  |---|---|
  | DelegatedFormOpened | delegatedFormId |
  | DelegatedFormSubmitted | delegatedFormId, formSubmissionId |
  | FormJobExecution | formSubmissionId, executionId |
- Timestamps: ISO 8601 UTC with Z and a variable number of fraction digits (2 and 3 seen).
- Follow-up: SAGW GET /service/delegatedform/api/submissions/status/{guid} -> `{Success, Message, Data:{id, state (number; 1 seen on the sample row)}}`.
- **Column rule**: use the event with activityType `DelegatedFormSubmitted`: key `delegatedFormId`, time = that event's addedAtUtc, keep the maximum per form. The server-side filter Submitted can shrink the fetch. Whether a Blocked submission also has a DelegatedFormSubmitted event is unknown.

## Request history ('Last requested' column): /admin/selfservice/requesthistory/request/
- SAGW GET /service/product/api/requests/history, 200. Query: language, skip, take, search, searchFields, onlyrecertification.
- Envelope: `{Success, Message, Data:{total, data:[...]}}`.
- Row: `{selfServiceRequestGUID, selfServiceProductGUID, actionExecutionStates[], productName, description, forUserGUID, byUserGUID, state (number), comment, icon, faIcon, useFaIcon, requestedTime, lastRequestChange, canWithdraw, canReturn, canRemind}`.
- `state` is a number: 2 = Pending approval, 4 = Approved (matched row by row against the UI). Other numbers not seen.
- UI state options: Requested, Pending approval, Approved, Denied, Returned, Withdrawn, Recertifying, Recertified. Filter wire values `filters.requestStates[n]` = Requested, PendingApproval, Approved, Denied, Returned, Withdrawn, Recertifying (Recertified not seen on the wire); all ticked = no filter sent. The page sends onlyrecertification=false. There is no 'Cancelled': a cancelled request presumably shows as Withdrawn (inferred).
- Timestamps: ISO 8601 UTC with Z. `comment` and the user GUIDs are personal data: not needed for the column, never log.
- **Column rule**: join on `selfServiceProductGUID`, keep the maximum `requestedTime` over ALL rows, without a state filter (denied and withdrawn included). Recertifications count as requests (owner decision 2026-11-30). What `onlyrecertification=true` returns, and whether recertification rows are included with `false`, has not been tested.

# Second browser session, 2026-11-30 (Training)
- Request history: take=2, 1000 and 100000 all accepted (200); 7 rows in total, so no cap could be seen. `total` is the full count with take=2. onlyrecertification=true returned 0 rows here, so whether =false includes recertifications is unproven: no recertification exists on this tenant.
- Request state numbers: 2 and 4 confirmed. A pattern search in the page scripts matched Denied 5, Returned 11 (and 5), Recertifying 16, Recertified 17. Returned 5 is ambiguous (it may belong to the product-action state enum). INFERRED from scripts, not seen in data. The column does not need them.
- Activity: take=1000 accepted; only 1 row (33 days old), so cap and retention remain unknown. Blocked filter wire value = `filters.SubmissionStates[0]=Blocked`, 0 rows.
- Kendo getall as GET (take, skip, page, pageSize) with cookie only, key names only:
  - users: UserGUID, UserName, FirstName, LastName, ContactEmail, Source, IsEnabled, IsSupport, Options
  - mappingsets: Name, MappingSetGUID
  - adconfigurations: ADConfigurationGUID, AgentPoolGUID, MappingSetGUID, ChangeGUID, OU, OUGroup, DeletionThresholdPercentage, DefaultDomain, Name, USN, SuffixList, IsNew, Options, DeletionEnabled, DeletionThresholdEnabled, DeletionUserHardDeleteEnabled, UserSynchronizationOptions, GroupSynchronizationOptions
  - identityprovider: IDPGUID, Icon, Name, IsEnabled, IsSystem
  - roles: RoleGUID, Name, Description, IsSystem, IsDefault, IsEnabled
  - apikeys: APIKeyGUID, APIKeyCode, Note, IsEnabled (mask APIKeyCode and Note)
  - applications, smsconfig, radiusservers: 200 but empty
  - settings/passwordpolicies/getall: 200 but not JSON; accessrules/getall: 500; group, directoryintegrations, scheduledtask, automationsystems: redirect, so no getall at that path
- Groups use PORTAL /server/v2/admin/group/getall (take=1&skip=0 without filters: 200 `{total, data}`, no rows returned) and /getsources; systems use /server/v2/admin/provisioning/systems/getbyfilter.

# Third browser session, 2026-11-30 (second tenant, read-only)
- Request history: take=1000 accepted, 0 rows. Activity: take=1000 accepted, 2 rows, 31 days old. Caps, retention, other state numbers and recertification rows therefore remain unknown.
- New activityType `DataSourceExecuted`. Both activities were DelegatedFormOpened + DataSourceExecuted without DelegatedFormSubmitted, which confirms that the column must look for the Submitted event, not at the activity itself.

# Fourth browser session, 2026-11-30 (larger production tenant, strictly read-only, name not recorded)
Non-read methods were blocked in the page; only counts, ages, enum numbers and key names were taken.
- Request history: 287 rows, 642 days back (retention at least that long), take=1000 in 0.4 s. skip works (skip=200 gave 87). States: 2 = filter PendingApproval, 3 and 4 = filter Approved (3 is a second approved state), 12 = filter Returned. Corrects the earlier script inference (Returned 11). Denied, Withdrawn, Requested, Recertifying, Recertified: no rows, numbers unknown.
- onlyrecertification=true: 0 rows here too, so recertification rows remain unseen.
- Activity: 12962 rows, 5408 with the Submitted filter: **`total` follows the filter**. Rows come newest first. skip/take paging works; take=5000 accepted (5000 rows, 2.4 s); 1000 rows 0.7 s. At least 419 days back. Submitted rows without FormJobExecution exist (24 + 11 in 5000), so the submit event is the right criterion. Blocked: 0 rows.
- Data source list: take=1000 returned all 360 (358 type 4, 2 type 1), envelope {data, total}; agentPoolGUID is a string or null. Static (type 2) still not seen in the UI.
- PowerShell scripts: 0. GetAllActive: 7 tasks, same keys as Training.

# SA gateway authorization (Training, 2026-11-30)
- The SA gateway rejects the portal token of /server/v2/security/token (aud helloid.services): 401. It accepts the token the admin page uses.
- **Source: PORTAL GET /server/v2/security/token/signed**, cookie only, 200, a JSON string holding one JWT: claim names tenant_id, scope (6), sub, username, email, displayname, user_source, user_language, signing_version, nbf, exp, iat, iss; no aud; lifetime 10 minutes. Same claim names as the page's own gateway token. The page also keeps one in localStorage (key SAToken; value not read).
- Proven (Training): our own calls with this token, credentials omitted, gave 200 on activity (total 1) and request history (total 7). The column API is reached through gridOptionsWrapper.gridOptions.columnApi; moveColumns, setColumnWidth and sizeColumnsToFit work: the column sat before Actions, inside the width, filled.
- Claims were read inside the page only to list names and lifetimes; no token or claim value was kept or output.
- Column bug facts: products grid inner width 1594, columns added after Actions were off-screen; both history reads returned 200.
- Live test of userscript 2026-11-30.2 (Training): signed token, discovery and both histories 200, no other token used. The column is at the right position but HelloID hides it during grid initialisation (hide: true in the defs; who sets it was not seen). setColumnVisible(true) then sizeColumnsToFit fixes it and it stays; re-adding the column after initialisation is not hidden. Fix assigned for 2026-11-30.3.
