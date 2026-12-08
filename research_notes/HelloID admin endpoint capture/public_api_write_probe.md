# Public API write/delete probe (Training tenant, 2026-11-24)

No credentials, tenant names or values recorded. Test objects were named zz-uxtest-* (variables zz_uxtest_*), all deleted afterwards; leftovers check across all API lists was clean.
Design rule from the owner: never hard-code hostnames. Only Training tenants run on *.helloid.training; other tenants use any domain. The API base URL must be derived from each environment's configured portal URL (+ /api/v1), never from a fixed domain.

## Verified behaviour
| Family | Create | Update | Delete | Notes |
|---|---|---|---|---|
| Variables | POST /automation/variable {name,value,secret} 200 | PUT /automation/variable/{name} 200 (also for secret=true, value required) | DELETE /automation/variable/{name} 200 | Name only letters, digits, underscore (hyphen -> 409 validation). Duplicate name -> 400 'Variable name already exists' unless OverwriteIfExists=true (then 200 and same GUID). Secret values are returned in clear on GET: exporters must mask by `secret`. |
| Delegated form categories | POST /delegatedformcategories {name:{en,...}} 200 | POST with delegatedFormCategoryGuid 200 | DELETE /delegatedformcategories/{guid} 200 | Client-supplied GUID on create -> 400. |
| Product categories | POST /selfservice/categories 200 | POST with selfServiceCategoryGUID 200; omitted optional fields reset (faIcon became null) | DELETE /selfservice/categories/{guid} 200 | Client GUID on create -> 400 'Category not found in database' (an id means update). |
| Dynamic forms | POST /forms {name,formSchema} 200, formOriginalGUID == first dynamicFormGUID, version 1 | POST with dynamicFormGUID creates a NEW version: version 2, new dynamicFormGUID, same formOriginalGUID; list shows only the latest | DELETE /forms/{formOriginalGUID} 200 | Delegated forms must reference formOriginalGUID. |
| Delegated forms | POST /delegatedforms {name,slug,dynamicFormGUID,isEnabled,useFaIcon,faIcon,task{script,runInCloud},accessGroups:[],categoryGuids:[...]} 200 | POST of the full GET body (with delegatedFormGUID) 200, name and task script updated: round-trip works | DELETE /delegatedforms/{guid} 200 | accessGroups [] accepted; the object-vs-GUID-array difference for non-empty accessGroups was NOT tested. |
| Static data sources | POST /datasource {name,type:2,value:[..],model:[{key,type}]} 200 | partial POST {dataSourceGUID,name} -> 500 (full body probably needed) | DELETE /datasource/{guid} 200 | GET /datasource/{guid} 200; GET /datasource (list) is 405. |
| Groups | POST /groups {name,isEnabled} 200 | not tested | DELETE /groups/{guid} 200 | |
| Products | NOT completed: minimal -> 400 'Categories can not be empty'; full body -> 400 'code (SKU) can only consist of letters and numbers' (hyphen). | not tested | not tested | Retry with an alphanumeric code. |

## Other verified facts
- Tools needing a non-default User-Agent (Cloudflare blocks python-urllib): send a clear client name.
- GUIDs are always server-generated on create; export/import must remap references by name or code.
- A POST with an unknown GUID is not an upsert-by-GUID.
- Error bodies differ per family (409 validation envelope, 400 {message}, 500 plain).

## Open / untested
- ~~Product create/update/round-trip, accessGroups on products and on delegated forms with real groups, data source full-body update, PowerShell data source create, task create~~ (done 2026-11-26, see below). Still open: roles (security: intentionally not tested), users, applications (empty on Training), approval workflows (no API), product actions (onRequest/onApprove/... task bodies), task create with automationContainer 2 (product task).

# Round 2 (Training tenant, 2026-11-26)

Same rules: no credentials or values recorded, test objects zz-uxtest-*, deleted afterwards. Leftover check before the round: no zz-uxtest-* in any API list (delegatedforms, categories, products, forms, variables, automationtasks, groups, agentpools, applications, datasource/all, users, roles). Note: the task list hides disabled and deleted tasks (see below), so that list check cannot prove a clean tenant for tasks.

## Products (POST /products, the non-deprecated endpoint)
- Create: `{name, code, categories:[{id}], visibility}` is enough. Code must be letters and digits only and **unique** (duplicate -> 400 `code (SKU) must be unique`). Response = the full GET shape (`productId`, `categories[{id,name}]`, `approvalWorkflow{id,name}` defaulted, `agentPool`/`resourceOwnerGroup`/`dynamicForm` null, `onRequest/onApprove/onDeny/onReturn/onWithdrawn[]`, `actions[]`, `accessGroups[{id,name}]`, ...).
- Update: POST with `productId`. **`code` is mandatory on update and cannot be changed** (400 `Changing an existing product's code (SKU) is not supported` / `can not be empty or missing when updating`). The full GET body round-trips (name changed, same productId).
- **`accessGroups` is read-only on POST /products**: ignored on create, ignored on update (setting it to another group or to `[]` changes nothing). Groups are managed only through `POST /groups/{groupGuid}/selfserviceproducts {selfServiceProductGUID}` (link) and `DELETE /groups/{groupGuid}/selfserviceproducts/{productGuid}` (unlink). After linking, `accessGroups` shows the group in GET `/products/{id}` and in the `/products` list; `GET /groups/{id}/products` returns a bare array of product GUID strings.
- Import consequence: product import = POST /products (without relying on accessGroups) + diff of groups + link/unlink calls per group. A round-trip of an exported product never removes group links by itself.
- Legacy GET `/selfservice/products/{id}` returns a different shape (`selfServiceProductGUID`, `categories` as GUID strings, `approvalWorkflow` as a string, `formGUID`, `managedByGroupGUID`, `multipleRequestOption` int, `requestCommentOption`, `isAutoApprove`/`isAutoDeny`, `ownershipMaxDurationInMinutes`). Use /products for export.

## Delegated forms: accessGroups (important for import)
- POST accepts **only a GUID string array**: `accessGroups: ["<groupGuid>", ...]`. GET returns objects `[{groupGUID, name, source}]`.
- **Posting the GET body back unchanged WIPES all access groups** (objects are silently dropped -> empty). Omitting the `accessGroups` property also wipes them. Objects `[{groupGUID}]` on create give an empty list. So an exporter/importer must convert `accessGroups` to the GUID array before every POST. The 2026-11-24 note "GET body round-trips" is true for name/task but NOT for accessGroups.

## Data sources
- Static (type 2): GET `/datasource/{guid}` shape `{value[], dataSourceGUID, type, name, model[{key,type}]}`. Full-body update (GET body, changed name and value) -> 200, same GUID, values replaced. An update with all required fields (`dataSourceGUID, name, type, value, model`) also works; the earlier 500 was caused by missing required fields.
- PowerShell (type 4): create `{name, type:4, runInCloud, script, model[{key,type}], input[]}` -> 200. GET and `/datasource/all` items share the shape `{script, runInCloud, input[], dataSourceGUID, type, name, model[]}`, so `/datasource/all` already contains the script (no N+1). Full-body update -> 200. Data source scripts are free text: scan for inline secrets on export.
- Not run or tested: data source execution (run-flag territory).

## Automation tasks (POST /automationtasks/powershell)
- Create `{name, automationContainer:1, isEnabled, useTemplate:false, powerShellScript, variables:[], agentPoolGuid}` -> 200. Response `{automationTaskGuid, id (template GUID, differs from automationTaskGuid), name, objectGuid (all zeros for container 1), agentPoolGUID, metaData, variables[], isEnabled, automationContainer}`; `powerShellScript`, `powerShellScriptGuid`, `useTemplate` come back as entries in `variables` (with `value` and `secret`).
- **GET /automationtasks lists only enabled, non-deleted tasks.** A task created with `isEnabled:false` is not in the list, and **update (partial or full) of a disabled task fails** with 400 `No AutomationTask with GUID ... could be found`. Enabled tasks: partial update `{automationTaskGuid, name, automationContainer}` and full update both work, same GUID.
- Single GET `/automationtasks/{guid}` returns disabled and deleted tasks too. An unknown GUID returns **200 with a null body** (not 404). `/automationtasks/powershell/{guid}` GET is 405.
- **DELETE is a soft delete**: 200 (also when repeated), the task leaves the list, single GET still returns it with `isEnabled` unchanged and `variables` emptied; update afterwards -> 400. Deleted tasks cannot be told apart from disabled ones by `isEnabled`; a disabled task keeps its variables.
- Export consequence: the API cannot enumerate disabled tasks; use the admin session (`/admin/automation/GetAllActive` is probably the same filter; the UI may have another list) or accept enabled-only. Import consequence: a disabled task in an export must be created enabled, updated, and then disabled (whether disabling via update is possible was not tested), or created disabled in one call with its final content.
- Training tenant: seven zz-uxtest-task-* tasks were created and DELETEd (200) this round, three of them created disabled. Whether DELETE does anything for a disabled task is unknown (update cannot find it). They may remain as tombstones or disabled tasks the API cannot remove. Check Automation > Tasks in the UI.

## Other
- PowerShell treats `$pid` as the read-only `$PID`; a probe variable with that name aborted one run before cleanup (one product left, removed right after). Avoid `$pid`/`$host`/`$input` names in PS tooling.
- `$created` tracking + delete-in-finally worked; all other objects were deleted with 200.

# Round 3 (Training, 2026-11-30)
- GET /automationtasks?includeDisabledTasks=true lists disabled tasks too (corrects Round 2: the API CAN enumerate them). No zz-uxtest leftovers, also not from Round 2.
- POST /automationtasks/powershell stores variables with secret=false whatever is sent (bool, string, typeConstraint password, options 1). A task variable made secret through the admin session (PORTAL POST /server/v2/automationtasks/save, secret true, options 1, isUpdated true) comes back from the public API as secret=true with the value in CLEAR; Export-HelloID.ps1 writes ***. Import consequence: the public API cannot create a secret task variable, so it must refuse rather than store it as plain text.
- POST /products accepts onRequest, onApprove, onDeny, onReturn and onWithdrawn on create; all five exported.
- Simulated large environment (fake server, 12,500 variables, 3,000 products, 7 x 429, 1 x 503): complete, 0 secrets leaked, GET only, 255 s.
