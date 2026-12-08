# Admin UI write contracts (Training tenant, browser capture, 2026-11-30)

Test objects zz-uxtest-* only. Key names and types recorded; no tokens, header values, GUIDs or personal data. SAGW = Service Automation gateway. Not captured on purpose: security settings and Settings pages (owner rule).

## Self-service categories (legacy MVC)
- Create: form POST PORTAL /admin/selfservice/categories/create. Fields: `__RequestVerificationToken, SelfServiceCategoryGUID, Options, Name.EN, Name.DE, Name.NL, Name.FR, Name.IT, Name.ES, IsEnabled (twice), UseFaIcon (twice), FaIcon, Icon, files`. Redirects to /edit/{guid}?fromSave=True. (Checkbox + hidden field explains the doubles: MVC convention, not inspected.)
- Update: form POST /admin/selfservice/categories/edit/{guid}, same fields.
- Delete: GET /admin/selfservice/categories/delete/{guid} is only a confirmation page; its form POSTs to the same path with `__RequestVerificationToken` only (form read from the page; the POST itself was not recorded, but the category was gone afterwards). No native dialog.

## Approval workflows (SAGW)
- Headers on all writes (names): Authorization, AngularAntiForgeryToken, Accept (and Content-Type on POST).
- Create: POST /service/product/api/approval-workflows `{approvalWorkflowGUID (string, sent on create too; value not inspected), name, isDefault, isEnabled, isDefaultEmailEnabled, hideApproveButtons, notifyRequester, specifyApprovers, approvalOptionSelection, showAnticipatedApprovers, requestingUserMustApprove, approveCommentRequired, denyCommentRequired, autoActionEnabled, autoActionUnit, autoActionTimerInUnits, autoOptionSelection, reminderEnabled, reminderTimeout, userAccountScopes:[{selectorType, order}]}` -> `{Success, Message, Data: string}`.
- Update: POST to the same URL; scopes then carry `{id, selectorType, order, value, objectGUID, corrupted}`.
- Delete: DELETE /service/product/api/approval-workflows/{guid} -> 200, non-JSON body. The UI warns that products using the workflow are moved to the default workflow.
- Enum values seen: approvalOptionSelection `all-users-in-sequence`; autoOptionSelection `auto-approve`; autoActionUnit 3600; selectorType 4 = resource owner, 3 = manager (value and objectGUID null). Several approvers = several scopes with order 0, 1, ... UI also offers: all users, any user, named users/groups, custom filter (wire values not seen).

## PowerShell scripts (legacy MVC)
- List: GET PORTAL /admin/powershell/getall (take, skip, page, pageSize) -> `{data:[{PowerShellGUID, Name, Options, Enabled, T4eScript}], total}`. No script body in the list.
- Create: form POST /admin/powershell/create. Fields `__RequestVerificationToken, PowerShellGUID, Name, Description, Enabled (twice), Script`. Redirects to the list.
- Update: form POST /Admin/PowerShell/Edit?PowerShellGUID=..., same fields.
- Delete: form POST /Admin/PowerShell/Delete?PowerShellGUID=..., `__RequestVerificationToken` only (GET shows a confirmation page).
- The Variables tab was not captured.

## Delegated form categories (SAGW)
- Create and update: POST /service/delegatedform/api/delegatedformscategories `{id, name:{en[, nl, fr, de, it, es]}}` -> `{Success, Message, Data:{id, name{..}}}`. An id is sent on create too (value not inspected).
- Read: GET .../delegatedformscategories/{guid}; list: GET .../delegatedformscategories/paged (search, skip, take).
- Delete: DELETE .../delegatedformscategories/{guid} -> 200, non-JSON. Writes send Authorization + AngularAntiForgeryToken.

## Products (PORTAL, no Authorization header, AngularAntiForgeryToken required or at least sent)
- Create and update: POST /server/v2/admin/products/ -> response is a string. Body: `{name{en..es}, description{..}, approvalWorkflowGUID, agentPoolGUID, showPrice, price, code, visibility (0 = Disabled), requestCommentOption, hasRiskFactor, multipleRequestOption, icon, faIcon, useFaIcon, categories[string], returnOnUserDisable, groups[], limitType, allowManagerOverrideForTimeLimit, segregation[], actions[], jobs[]}`; update adds `selfServiceProductGUID, managedByGroupGUID, sourceIdentifier, maxCount, riskFactor`. The UI generates the code.
- **`groups` is part of this body** (the public API ignores accessGroups on POST). Only an empty array was seen.
- `actions` = old-style ("Actions" tab), `jobs` = new-style ("Actions - new"). job: `{id, name, script, runInCloud, order (0), state (1 = Requested), temporaryId}`; other state numbers not seen. The UI shows both tabs and recommends the new one.
- Edit page reads: product/{guid}, product/{guid}/groups, productaction/getall/{guid} (PORTAL) and SAGW GET /service/product/api/products/{guid}/jobs.
- Delete: DELETE /server/v2/admin/products/{guid} -> 200. UI warning: request data and submitted form data of the product are deleted as well.
- **Public API mapping**: a new-style job shows up in GET /products/{id} as an `onRequest[]` entry `{id, name, script, includedVariableNames, agentPoolId, runInCloud}`. API write test: full body round-trip keeps the action id; editing a script and adding an `onApprove` entry works; **omitting the on* properties in an update removes all actions** (an import must always send them).

## Delegated forms (SAGW)
- Create from the dialog: FIRST creates an empty dynamic form (below), THEN on Save: POST /service/delegatedform/api/delegatedform `{accessGroups[string], categories[], dynamicFormId, hideSummary, icon, isEnabled, name, slug, job:{script, runInCloud}}` -> `{Success, Message, Data:{id, automationTaskId (null), job:{id, name, script, includedVariableNames, agentPoolId, runInCloud}, ...}}`. accessGroups are GUID strings. Cancelling before Save was not tested (it probably leaves an orphan dynamic form).
- Update: the same POST with `id` (and the full job). **Saving in the UI also POSTs the dynamic form** (body carried version 2), so each save may create a form version. Not checked against the version list.
- Delete: DELETE /service/delegatedform/api/delegatedform/{guid} -> `{Success, Message, Data: null}`. Confirmation is an in-page modal. **The dynamic form stays behind** and must be deleted separately.

## Dynamic forms: a fifth transport, separate host
- Correction to ui_response_shapes.md: /api/v1/dynamicforms* is NOT on the portal host but on a separate dynamic forms service host. The earlier cookie-only 404s went to the wrong host and say nothing about authorization.
- **Discovery (never hard-code)**: PORTAL GET /server/v2/bootstrap (200 with the cookie alone) -> `applicationSettings.dynamicFormsServicePath` (also `applicationSettings.dataSourceServiceUrl`). //api/v3/sa/url/dynamic-forms and /dynamicforms return 500, so the sa/url discovery does not cover it.
- Create/update: POST <dynamicForms>/api/v1/dynamicforms `{name, formSchema (JSON as string)}`; update sends `{dynamicFormGUID, formOriginalGUID, name, version, options, isPendingDelete, isUpdated, formSchema}` -> `{Success, Message, Data:{...}}`. Headers: Authorization, AngularAntiForgeryToken.
- Delete (two calls, in this order): DELETE PORTAL /server/v2/admin/dynamicforms/links (query dynamicFormGUID, formOriginalGUID), then DELETE <dynamicForms>/api/v1/dynamicforms/{guid}.

## Application categories (legacy MVC)
- List: GET PORTAL /admin/applicationcategories/getall -> `{data:[{ApplicationCategoryGUID, Options, Color, LocalizedNames, IsEnabled, IsReadOnly, IsNew, NameEN, NameNL, NameDE, NameFR, NameIT, NameES}], total}`.
- Create: form POST /Admin/ApplicationCategories/Add, fields `__RequestVerificationToken, ApplicationCategoryGUID, Options, NameEN..NameES, Color, option0, option1`. Update: /Edit?ApplicationCategoryGUID=..., same fields. Delete: /Delete?ApplicationCategoryGUID=..., token only.

## Agent pools (PORTAL)
- Create: POST /server/v2/admin/agentpools/post `{name, isDefault, isSelected, agents[]}`; update: same URL `{agentPoolGUID, name, isDefault, agents[]}`. Response non-JSON.
- Delete: DELETE /server/v2/admin/agentpools with a JSON BODY `{agentPoolGUID, newDefaultAgentPoolGUID (null)}`. UI warning: agents in the pool are shut down and deleted permanently, so never delete a pool that has agents from a tool.

## Variable library (PORTAL; proven on Training 2026-11-30)
- GET /server/v2/variable/library: `options` bit mask: 1 = secret, 2 = built-in (0 user, 1 user secret, 2 built-in, 3 built-in secret). **`value` of a user defined secret is the CLEAR TEXT; `realValue` is an encrypted blob.** Mask both.
- Save: POST /server/v2/variable/library/update `{variables:[...]}` (keys as in the list), empty 200. The UI sends all user defined variables and no built-in ones.
- **Partial lists are safe**: a variable that is left out is kept, and a list with only the test variables changed nothing else (all 14 other variables identical by fingerprint). Create: isNew, isAdded, isTemp true, page-generated id. Update: isUpdated true with the new `value` in clear (a secret keeps its old realValue in the post and the new value wins). Delete: isDeleted true.
- The userscript import can therefore send only the changed variables. Creating a secret through this endpoint was not tested (it was created by the API).
## Groups (list PORTAL JSON, edit legacy MVC)
- List: GET //server/v2/admin/group/getall (skip, take, search, searchFields, cachebust, showEnabledGroups, showDisabledGroups, showDeletedGroups, showGroupsWithoutSource, selectedADSources) -> `{total, data:[{id, groupGUID, name, source, fqgn, options, isDefault, isDeleted, isEnabled, isQrEnabled, immutableId, integrationGuid, lastSyncGuid, managedByUserGuid, updateSequenceNumber}]}`. The show* filters are needed: without them no rows came back.
- Create: form POST /Admin/Group/Edit; update: form POST /admin/group/edit?groupGUID=... Fields `__RequestVerificationToken, GroupGUID, Name, option0 (twice), option1, option2, ManagedByUserGUID_input, ManagedByUserGUID, Source`. Delete: form POST /admin/group/delete?groupGUID=..., token only.
- Relation pages: /admin/group/{users, applications, groups, products, categories, appcategories, delegatedforms} (writes not captured).

## Applications (legacy MVC; only a Generic Shortcut, type PLUGIN, was tested)
- Catalog: form POST /admin/applicationcatalog/categories and /admin/applicationcatalog/search (`type, searchString, category, __RequestVerificationToken`).
- List: GET /admin/applications/getall -> `{data:[{ApplicationGUID, Icon, Name, Type, IsEnabled}], total}`.
- Create: form POST /Admin/T4EApps/Add/?InApplicationGUID=<catalog template>. Fields `__RequestVerificationToken, ApplicationGUID, Type, Name, URL, Description, Icon, IsEnabled, GenerateSelfServiceProduct, GroupGUID` (GroupGUID was prefilled by the page; files is empty).
- Update: form POST /Admin/Applications/Edit?ApplicationGUID=... Fields `Type, ApplicationGUID, Name, Description, Icon, URL, IsEnabled, option0-3, CredConfiguredBy, CredEntryCount` plus the token; tabs Credentials, Groups, Categories, Access Rules were not captured. Delete: form POST /Admin/Applications/Delete?ApplicationGUID=..., token only.
- SAML, OpenID, WS-Federation, form and basic types have other fields, not captured.
## Tasks (PORTAL JSON plus MVC; Custom PowerShell script, container 1, never run)
- Catalog: GET /server/v2/automationtaskstore/tasks/context/automation/category/<category>/; then GET .../tasks/{guid}/revisions, /{version}/variables, /{version}/manifest.
- **Choosing Add in the catalog saves a task at once** (POST /server/v2/automationtasks/save) with the template's default name, before the user presses Save. Cancelling leaves it behind (inferred).
- Save = POST /server/v2/automationtasks/save `{automationTaskGuid, id, name, type (native), version, isValid, executionType, executionEntry, executionEnvironment, executionMinimumVersion, editor, objectGuid, agentPoolGUID, metaData, variables:[library variable keys + hidden], contexts[string], isNew, isEnabled, isTemporary, automationContainer (1), availableRevisions[...], ...}` (tail cut off in the capture) plus a form POST to /admin/automation/edit?... with `__RequestVerificationToken, AutomationTaskGuid, IsNew, AutomationContainer, USN, SaveAndRun, Name, AgentPoolGUID, option0 (twice), option2, option3, option5, option6, ScriptTimeout, EmailAddresses, SerializedSchedules, name`. **SaveAndRun must be False in any tool.**
- Delete: form POST /Admin/Automation/Delete?AutomationTaskGuid=... Form body: `__RequestVerificationToken` only.
- The row's play icon runs the task: never called.
## Not captured
Data source writes (on Training the list is 403 and there is no create button), systems, schedules, other task types, users, group relations, other application types. Mapping sets and directory configurations are skipped by owner decision. Security and Settings writes are excluded by owner rule.

## AngularAntiForgeryToken (2026-11-30)
- The header value equals the JavaScript-readable cookie `XSRF-FORM-TOKEN` of the portal (found on the variable library save; the value was compared in the page, not output).
- PORTAL POST /server/v2/automationtasks/save from our own same-origin code returned 200 with and without the header, so that endpoint does not enforce it there. Send it anyway. Whether the SA gateway and the dynamic forms host need it is not tested.

## Live test of userscript 2026-11-30.3 (Training, 2026-11-30)
- Groups list: `selectedADSources` must hold the sources (comma separated, from GET //server/v2/admin/group/getsources, a list of texts); without it only groups without a source come back.
- PowerShell edit page: the hidden field `Script` is empty; the script is the text of `div#editor` in the form. GET /server/v2/variable/library/powershell/{guid} fills the Variables tab (list; empty in the test).
- Self-service categories: getall only gives Name.EN, the other languages are null; the edit form has them.
- Application categories: the page reads /admin/applicationcategories/getCategoriesAsync (NameEN filled, LocalizedNames [{Culture, Text}], other Name* null). getall gives every name as null.
- Delegated form category create: no `id` or the zero GUID (200); a client GUID 404; null or "" 400.
- Products: code (SKU) letters and digits only (400 with a text), stored in capitals; an update with other capitals is 400. `groups: [{groupGUID}]` replaces all groups ([guid] 500, [] removes them). `limitType 1` + `ownershipMaxDuration` in seconds (>= 60) works; omitted: 0 and 60. `dynamicFormGUID` in the body is ignored (stays null; linking is another call). jobs: `agentPoolId` is stored, `includedVariableNames` (array) is ignored. `segregation`: every shape tried answered 200 and stored nothing.
- Errors of the portal JSON saves are a JSON text.
- Anti-forgery header and signed token worked for every save on the SA gateway and the dynamic forms host.
