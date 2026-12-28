# HelloID UX improvements

A userscript that adds a few quality-of-life improvements to the HelloID provisioning interface.

## Installation

1. Install the [Tampermonkey](https://www.tampermonkey.net/) browser extension.
1. Open the Tampermonkey browser extension and enable "Allow User Scripts" ([Chrome](chrome://extensions/?id=dhdgffkkebhmkfjojejmpbldmpobfkfo), [Edge](edge://extensions/?id=iikmkjmpaadaobahmlepeloendndfphd))
1. Open the install link below. Tampermonkey will show an install page; click **Install**.

**[Install HelloID UX improvements](https://raw.githubusercontent.com/Master-Guy/HelloID-UX-improvements/refs/heads/main/HelloID-UX-improvements.user.js)**

Updates are picked up automatically by Tampermonkey.

## Features

### Entitlement filters on target systems

On the **Entitlements** tab of a target system, three filter buttons are added next to the rule search bar: account, account access and permissions. Click a button to cycle it through three states:

| Color | Meaning |
|-------|---------|
| Grey  | No filter |
| Black | Only show rules **with** this entitlement |
| Red   | Only show rules **without** this entitlement |

The filters can be combined. The page reloads shortly after your last click to apply them, and your filter choices are remembered for next time.

### Business rules: filter on entitlements and persons

On **Business rules > Rules**, HelloID's filter card gets two more panels next to State and Categories:

- **Entitlements**: "Has none" or "Has at least one"
- **Persons**: "Has none" or "Has at least one"

All boxes are ticked at first, as in HelloID's own panels. They combine the same way:

- a rule has to match **any** of the ticked options of a panel, and **every** panel that has something ticked;
- a panel with nothing ticked doesn't filter, and neither does one with both options ticked.

For example, "Entitlements: has none" with "Persons: has at least one" shows the rules that reach persons but grant nothing. The filters work together with HelloID's own filters and the search. They reset when you go to another page.

### Copy system names

On the **Target systems** overview, each system tile gets a copy button next to the configure button. Clicking it copies the system name to your clipboard.

### Copy rule names

On the **Business rules** overview, each rule name gets a copy button on the right side of the cell. Clicking it copies the rule name to your clipboard.

On the **Logging** tab, the message of each row has a copy button too.

### Last used and last requested

On **Delegated forms**, the list gets a **Last used** column: when each form was last submitted. Opening a form doesn't count.

On the **Products** list of Self service, a **Last requested** column shows when each product was last requested, whatever became of the request: denied, withdrawn and recertification count too.

The dates come from HelloID's activity and request history, and are read again after 5 minutes. "No activity found" and "No requests found" don't mean never: HelloID may have removed older entries. If the history can't be read, the cells stay empty and their tooltip says why. The columns can't be sorted.

### Export a target system

On the **Target systems** overview, each system has an export button (download icon). It saves one JSON file, named `<system name> - <system ID> - <date>.json`, with:

- the configuration of the system: scripts, permission sets, mapping, correlation, thresholds, resources and settings. Built-in Active Directory and Azure AD systems are exported with their own settings as well;
- the agent selection (tags and agent pools) for on-premises execution;
- the notifications of the system, and the notification systems they use;
- the business rules that have an entitlement for the system, with their conditions and the entitlements they grant in it;
- the other target systems that depend on this one, or that use its accounts (`Person.Accounts._<system ID>`) in a mapping or a script.

Secrets are replaced by `***`, also in lists, unless the setting **Export: include secrets** is on. The file always lists which values are secrets and whether they have a value.

A card shows the progress while the file is collected.

### Export the granted entitlements

The second export button (checklist icon) saves what the persons currently have in the system: per person the account, account access and permissions. Use it to compare a system before and after a change, or against the system that replaces it.

### Export for the migration to PowerShell v2

PowerShell v1 systems have a third export button (magic wand icon). HelloID's own migration to PowerShell v2 leaves the scripts and the mapping to be converted by hand; this button prepares that work for a Claude agent. It saves three files:

- the export of the system, the same as the normal export;
- `HelloID PowerShell v2 migration - handoff for Claude - <version>.md`, which tells the agent how to convert the scripts and the mapping, and what to answer with. It has the agent write the scripts like the supplier's own PowerShell v2 scripts (Tools4ever's connectors on GitHub; for Microsoft Entra ID it names them), with their naming and functions, while the system keeps doing what it did and keeps its own settings. It is the same for every system, so one copy is enough for any number of exports;
- `HelloID-Migration-Tool-<version>.ps1`, which the agent uses to take the scripts out of an export, put the converted ones into an import file, and check that file. It needs PowerShell 7.2 or later, and is also the same for every system.

<version> is the version of this script, which is also at the top of both files, so you can tell whether you have the newest ones. They are downloaded once per visit of the Target Systems page: exporting more systems in a row saves only their exports. Go to another page and back to get them again.

Give the exports, the handoff and the tool to a Claude agent. It answers with one file per system for the import button, and with what it wasn't sure of.

Then import the file of the agent. When the system is still a PowerShell v1 system, the import asks whether to start HelloID's migration of it, with the same warning as HelloID's own button: it can't be undone, and the system is disabled until the migration is completed. A backup of the v1 configuration is downloaded before it starts. After the import, test the scripts before you enable the system. Make the export before the migration is started: that also keeps the time the system is disabled short.

Importing the file of the agent overwrites the scripts and the mapping of the existing system, found by the system ID in the file; such a file never makes a new system. After the import, the tasks of HelloID's migration checklist are ticked off for what the file converts: the agent says so in the file, the scripts in the file have no PowerShell v1 variables left, and HelloID has them as they are in the file. What is left open is listed. When no task is left open and every request of the import succeeded, the import completes the migration, which can't be undone, and then disables the system, also when it was enabled before: nothing runs until you have tested the scripts and enabled it yourself. When a task is left open, the migration stays open for you to finish in HelloID.

The button is only shown for PowerShell v1 systems (type `powershell-onpremise`). Once the migration of a system is started it is a PowerShell v2 system (`powershell-target`), so make the export before you start the migration.

### Import a target system

The import button (upload icon, next to **Add new system**) reads an exported file. It works for PowerShell and Active Directory systems.

- **The system of the file exists:** you choose whether to overwrite it or to import the file as a new system (with a name of its own), and which parts and links to import. The differences are then listed, and written after you confirm. A backup of the current configuration is downloaded first.
- **The system of the file doesn't exist:** you choose the name of the new system and what to import, and a new system is created with it. A new system always starts **disabled**.

Every import (target systems, notifications, notification systems, source systems) starts with this step: new or overwrite, which parts of the file, and which links to other things (depends-on systems, agents, notifications, business rules, the data of target systems in notifications). When there is a choice between overwrite and new, that comes first; **Next** then shows the parts and links to overwrite. Importing as a new system skips that page and asks for the parts of the new system instead.

A part you leave out keeps what the system has: a new system keeps what HelloID gave it, and an existing one keeps its own. This also holds when another part's request carries it along (the account scripts of a PowerShell system are saved together with the configuration values, for example). When the configuration form is imported without its values, a field that has no value gets the form's default. Correlation and the uniqueness check that you leave out are set again on the fields of the same name when the mapping is replaced. A new system always gets its general settings, which hold its name and keep it disabled.

Besides the configuration, the import sets the agent selection, creates or updates the notifications, and links the business rules:

- Business rules are only ever saved as a **draft**. Publish them yourself in HelloID, which shows what publishing would do.
- A rule is found by its ID, or else (a file of another environment) by its name. A rule that isn't found that way, or whose name more rules have, is not linked: the import says so.
- Entitlements are added next to what a rule already has. Entitlements that a rule has for the system but the file doesn't are only taken out when you choose so.
- Permissions can only be linked once HelloID has retrieved them from the system. The import asks HelloID to do so and waits for them. It does so too for the permissions of rules that aren't there yet, so that business rules imported after it (as **Import HelloID export files…** does with a target system and business rule files together) get them. A new system that was imported without its secrets can't retrieve anything yet: set the secrets and import the same file again.

Secrets that were left out of the file keep the value the system already has; in a new system they are empty.

#### Partial files

A file made by hand or by another system can hold only what it changes. Give it `"partial": true` next to `templateIdentifier` and `systemId`:

```json
{
  "partial": true,
  "templateIdentifier": "<the type of the system, as in an export>",
  "systemId": "<the ID of the system to update>",
  "configuration": {
    "scriptConfiguration": { "BaseUrl": "https://example.org" },
    "scripts": { "accountUpdate": "..." },
    "mappingConfiguration": { "fields": [ { "name": "mail", "type": 1, "mappingActions": [] } ] },
    "correlationConfiguration": { "enabled": true, "accountFieldId": "mail", "personPropertyPath": "Person.ExternalId" }
  }
}
```

- What the file leaves out stays as it is: a part, a general setting, a script, or the uniqueness check.
- **Configuration values** are merged key by key, also within groups.
- **Mapping fields** are merged by name: a field the file has replaces the system's field of that name, as a whole, and a new name is added. Fields the file doesn't have stay; a partial file can't delete one.
- Correlation and the unique fields can name their field by its name, by its ID in the file, or by its ID in the system.
- Only the parts that differ are offered in the import dialog, and you still confirm the details first.

This works for target systems. A partial file can't make lists shorter: thresholds, permissions, resources and depends-on systems are replaced as a whole when the file has them.

### Export and import notifications

**Notification Configurations** has an export button in each row (next to the copy button), and **Export all** and **Import** next to HelloID's **+**. **Notification Systems** has an export button on each tile, and **Import** next to the **+**.

The files work like those of target systems. A notification is saved with the names of the target systems, the notification system and the template it uses, so the import finds them again in another environment, by ID or else by name (the built-in Email system: the built-in one there). The import:

- goes to the notification it was exported from, or else the one with the same event and name; otherwise it makes a new one, which starts **disabled**;
- leaves out the data of target systems the environment doesn't have, and says so;
- shows what will be new and what will be overwritten, downloads a backup of what it overwrites, and writes after you confirm.

A notification system goes to the one it was exported from, or the one with the same name, or else a new (PowerShell) one is made. Its name, description, icon, on-premises setting, agents, configuration form and values, scripts and templates are imported. Scripts and templates are matched by ID or else by name; the system's own scripts and templates that the file doesn't have stay. Passwords in the configuration and in template values are written as `***` (see the setting **Export: include secrets**), and keep the value they have when imported.

### Export and import source systems

On **Source systems**, each tile has an export button and a template button (info icon), and **Import** is next to HelloID's **+**.

- **Export:** the system's general settings, configuration form and values, scripts, person and contract mappings, thresholds, agents, and the catalog template it was made from. Secrets are written as `***` unless the setting **Export: include secrets** is on.
- **Template:** shows which catalog template the system was made from, its release, and whether the catalog has a newer one. HelloID sets this when the system is made, and it can't be changed afterwards.
- **Import:** goes to the system it was exported from, or the one with the same name; you can also import the file as a new system. HelloID only makes a source system from a catalog template. The import uses the latest release of the file's template, found by name; if that fails, the catalog ID in the file; and otherwise the latest **Source Template**. The parts of the file then replace what the template brought.

### Import any export file

**Import HelloID export files…** in the Tampermonkey menu takes the files of `Export-HelloID.ps1` and of the Export buttons. It first opens a small dialog: its **Choose files** button opens the file picker, as the browser only does that after a click on the page. You can pick one file or a whole export folder's worth. Each file goes to its own import, in an order where systems come before what points at them. Each import shows its own choices and asks for its own confirmation.

These pages also get an **Import** button for their own type of file: next to HelloID's blue Add button where the page has one, otherwise in its header. On Aggregation, it's in the bottom right corner of the window.

Every page Import button (also those of target systems, source systems, notifications and notification systems) takes several files at once. It also takes a backup: a file of **Export everything** or the backup of an import. From a backup it picks the part for its page and leaves out the rest without a warning. When the backup has no part for the page, it says so. Several notification files are imported as one, with one choice and one confirmation.

| Page | Imports |
|---|---|
| Business rules > Rules | Business rules: conditions and entitlements as **drafts**, replacing a draft the rule already has; names, descriptions and categories take effect right away |
| Business rules > Toxic policy | Toxic policies; new ones start **disabled** |
| Custom events | Custom events of the notifications |
| Source > Schedules | Schedules; new ones start **disabled**. HelloID allows at most 3: for a new schedule without room, you choose which one it replaces, or to skip it |
| Source > Aggregation > Configuration | The settings of automatic aggregation |
| Person lifecycle | The days before each lifecycle event |
| Exclusions | Excluded persons |
| Reconciliation > Configuration | The schedule, and the systems with their automatic actions |
| Source > Configuration (display name, primary contract, primary manager, custom fields) | Those settings |

- **Matching:** an item goes to the one with the same ID, or else the same name. Systems, entitlements and persons are found the same way: by ID, or else by name (for persons, by external ID). Titles and departments in a rule's condition keep their external ID, and their source system is found by name. That makes the files work in another environment too.
- **Choosing:** you tick the items, or the parts of a settings page, to import. You see the changes before anything is written, and a backup of what is overwritten is downloaded first. The backup can be imported again.
- **Ticked by default, so the environment matches the file:**
  - **Delete the custom fields that the file does not have**: they are deleted, with their values;
  - **Include again the persons excluded here that the file does not have**: they are provisioned again.

  Untick them to keep those fields and persons.
- **Custom events in notifications:** exports name the custom event of a notification, so the import finds it by name in another environment. Import the custom events first; a menu batch does that by itself.
- **Not importable:** reconciliation exclusions, because HelloID makes those from its reports.
- **Secrets that were left out (`***`):** they keep the value that is there. If a `***` in a list can't be matched by ID or a unique name, the item is refused; in a new item the value is empty, and the import says so.

#### Overwrite all

With several files, the menu item asks how to import them: **One by one** (each import with its own choices and confirmation, as above) or **Overwrite all**. The page buttons always import one by one.

**Overwrite all** overwrites everything that matches and makes what doesn't, without asking per item:

1. **Reading:** every file is compared with what is here. Nothing is written yet.
2. **Special cases, in one dialog:** only the ones that apply, each option with what it does. Dependencies found only by name (default: use the system with that name), business rules with entitlements the file doesn't have (default: keep them), more schedules than HelloID allows (default: add while there is room, otherwise skip; or replace one), custom fields only in this environment (default: delete them). Persons excluded only here are included again without asking, so the exclusions match the file.
3. **Overview:** every change, grouped by type, with its status: ⏳ will be done, ✅ already as in the file, ⚠️ will be done with a note, ❌ will not be done (with the reason). **Confirm and import** starts it; **Cancel** changes nothing.
4. **Backup:** one file with everything that will be touched is downloaded before anything is written. The menu item can import it again.
5. **Import:** the overview shows how each item goes. A failure doesn't stop the rest; what needs a failed item (for example a notification of a custom event that could not be made) is not done. The page reloads once, at the end.

Migrations to PowerShell v2 are skipped: import those files one by one. Items that point at something made earlier in the same run, like a custom event on a new target system, are checked again just before they are written.

### Export everything

**Export everything (full backup)…** in the Tampermonkey menu writes a full backup of the environment to one file:

- every target system, source system, notification system, notification, custom event, business rule, toxic policy and schedule;
- the settings pages: source configuration, aggregation, person lifecycle, excluded persons and reconciliation.

A dialog first says what goes in the file. Its **Choose where to save** button opens the save dialog, named `HelloID backup - <environment> - <date>.json` by default; where the browser has no save dialog, the file is downloaded. A card shows the progress per type, with a count (for example `12/40`). It takes a while on a big environment.

- **Failures:** an item that can't be read doesn't stop the rest. The closing message lists what is missing, and so does the file (`complete: false`, `couldNotRead`).
- **Personal data:** the excluded persons are in the file, so keep it safe.
- **Secrets:** written as `***`, unless the setting **Export: include secrets** is on.
- **Restoring:** **Import HelloID export files…** reads the file again. Choose **Overwrite all** to restore everything at once.

### Service Automation: export and import

**Service Automation: export…** in the Tampermonkey menu writes the objects of Service Automation to one file; you tick what goes in it. The pages of the lists have **Export** and **Import** buttons for their own type, in the bottom right corner. **Import HelloID export files…** reads the files too, also where no page of Provisioning was opened. It is a file of its own, apart from **Export everything**, as it needs other rights in HelloID.

| Type | Export | Import |
|---|---|---|
| Variables (of users) | yes | yes; a secret that is `***` keeps its value, and a new one starts empty |
| Self-service, delegated form and application categories | yes | yes |
| Dynamic forms | yes | yes; saving makes a new version |
| Approval workflows | yes | yes; which one is the default stays as it is |
| PowerShell scripts | yes | yes; new ones start **disabled**; not their Variables tab |
| Products | yes | yes, found by GUID or code (SKU); new ones get visibility **Disabled**. Their groups become those of the file. Not yet when they have segregation, old-style actions, a form, or an action with variables |
| Delegated forms | yes | yes; new ones start **disabled** |
| Data sources, tasks, systems, applications, groups, agent pools | yes | no |

- **Matching:** by GUID, else by name (products: by code). What an object points at (groups, categories, forms, workflows, agent pools, data sources in a form) is found the same way; groups by name and source. If one isn't there, or there are several, the item is refused with the reason.
- **Never:** nothing is deleted, and nothing is run.
- **Checking:** what was saved is read again; the overview says what HelloID did not take over.
- **Secrets:** `***` unless the setting **Export: include secrets** is on. Scripts and forms are text, so a secret in those is always in the file; the export says which scripts may have one. A `***` is never written to HelloID.
- **Public API files:** files of Service Automation made by `Export-HelloID.ps1` come from HelloID's public API and have another form. They are recognised, and refused.

### Clone business rules in a new tab

The Clone button of a business rule is a link: Ctrl+click or the middle mouse button makes the copy in a new tab, and opens it there.

### Unmanage from a target system's audit log

On the **Audit Logs** tab of a target system, each person has an Unmanage button (a broken link). It shows what HelloID manages for that person on that system, and after you confirm, HelloID stops managing it, as with Unmanage on the person's Entitlements tab: the account with its access and permissions, or each entitlement when there is no account. Nothing is changed in the system itself. This also works for persons who are no longer in the Persons list, and can't be opened there.

### Unlink in the history of entitlements

On **Entitlements > History**, the entitlement name of each action has an Unlink button (a broken link). After you confirm, HelloID stops managing that entitlement for that person; for the account, also its access and permissions. What exists in the system is not changed. The button is disabled when HelloID does not manage the entitlement (any more), for example after a revoke.

### Show what is typed in password fields

Every password field gets an eye button on its right edge. Click it to see what you typed, and click it again to hide it.

### Create a target system from GitHub

The GitHub button (next to the import button) lists Tools4ever's target connectors on GitHub (repositories `HelloID-Conn-Prov-Target-*`, without archived ones), like HelloID's own **Create System** for source systems. Pick one to see its README, its latest release and which files it has. **Create** then shows what will be made, where you choose:

- the name of the new system;
- which file goes to which part: each account script, the configuration form, the field mapping and the uniqueness check has a dropdown with the repository's `.ps1`, `.psm1` and `.json` files. They start at what was found by name, so you only change what doesn't fit;
- a variant, when the repository has one in a folder of its own (e.g. `correlateOnly`, `guestInvite`). It fills in the dropdowns again, optionally with what the variant doesn't have from the main connector (its README says which);
- the permission sets: one per folder with permission scripts, each with its name, its kind (a script per action, or one script for all actions with subpermissions) and a dropdown per script. A folder with both separate grant/revoke scripts and a `subPermissions.ps1` gives two sets, of which the dynamic one starts unticked. **Add permission set** adds one the matching didn't find.

The files that are left are listed as you go; those the matching found no part for are marked **not recognized**. Before anything is created, the chosen JSON files are checked (the form must be a list of fields, the mapping a HelloID mapping export), as are the permission sets (a name of their own, and a grant or revoke script, or a script for all actions).

The new system is created **disabled**, through the import, with the account scripts, the configuration form (with its defaults), the field mapping, the uniqueness check script, the permission sets, and the repository's icon. Correlation, thresholds and the values of the configuration are up to you. Resources aren't imported yet: they, and any other files the repository has (support scripts, examples, notification templates), are listed, both before you create and in the closing message.

GitHub allows 60 requests an hour without a token, and a connector takes 2. For more, set a GitHub token (one without any scopes is enough) in the Tampermonkey menu: **GitHub: token**. It is only sent to `api.github.com`, and the menu never shows it.

### Microsoft Entra ID: from a client secret to a certificate

A second script, which needs this one, moves PowerShell v2 systems for Microsoft Entra ID (Tools4ever's connector) from a client secret to a certificate:

**[Install HelloID Entra ID certificates](https://raw.githubusercontent.com/Master-Guy/HelloID-UX-improvements/refs/heads/main/HelloID-Entra-certificates.user.js)**

- **🔐** (on systems whose scripts get their token with the client secret): checks first that every step can be done, then saves a backup and adds the fields Organization, App Registration Certificate Base 64 String and App Registration Certificate Password. Organization is filled in with the tenant's initial `.onmicrosoft.com` domain, looked up in Microsoft Graph with the client secret (this needs `Directory.Read.All` or `Organization.Read.All`). If that fails, the dialog links to the tenant's **Custom domain names** page instead. Next it makes a certificate in the browser (valid for 1 year) and saves the `.cer` and `.pfx` files in your downloads. You can also use a certificate you made yourself. The certificate and its password are stored in the system. It then opens PIM, so you can activate the role Application Administrator, and the app registration, so you can upload the `.cer`. It tests the certificate by getting a token from Microsoft, and only then changes the scripts that use the client secret. The client secret itself stays for now.
- **🚧**: the system has the certificate fields, but its scripts don't use them yet. Click 🔐 to continue where it stopped.
- **🧪**: the scripts use the certificate, and the client secret field is still there. Test the scripts with dry runs, then click the 🧪 button: after a backup and your confirmation, it removes the client secret field and its value.

🔐, 🚧 and 🧪 are also shown next to the system's name, with filter buttons in the list, like 🏁.

### Export without a browser (PowerShell)

`Export-HelloID.ps1` exports the configuration of an environment, for automation and backups. It needs PowerShell 7.5 or later. It logs in with a local admin account through `/authentication/admlogin`, which must not have MFA, and uses the portal's own Bearer token. Service Automation is exported through the public API instead, see below.

You name what to export. Types with names take one or more patterns: `*` for all, `*customer*` for the ones with "customer" in their name, or an exact name. The settings pages are switches. `-AllProvisioning` exports everything of Provisioning, and `-All` exports everything: Provisioning and Service Automation (see below), so it needs the admin account and the API key. Without any of these, the script stops and lists them.

Provisioning is written to `Provisioning\` in `-OutputFolder`, Service Automation to `Service Automation\`; there, each type has a subfolder of its own.

```powershell
./Export-HelloID.ps1 -Domain customer.helloid.com -All -OutputFolder D:\Exports
./Export-HelloID.ps1 -Domain customer.helloid.com -AllProvisioning -OutputFolder D:\Exports
./Export-HelloID.ps1 -Domain customer.helloid.com -TargetSystems 'Microsoft Entra ID', *AFAS* -BusinessRules * -Credential $credential
./Export-HelloID.ps1 -Domain customer.helloid.com -SourceSystems * -SourceConfiguration -PersonLifecycle
```

| Parameter | Subfolder of `Provisioning` | What a file has |
|---|---|---|
| `-TargetSystems` | `TargetSystems` | What the Export button saves: the configuration, agents, the entitlements of business rules, notifications and the systems that use it |
| `-SourceSystems` | `SourceSystems` | What the Export button of a source system saves |
| `-BusinessRules` | `BusinessRules` | One rule in full, published or draft, with the names of the systems of its entitlements |
| `-ToxicPolicies` | `ToxicPolicies` | One toxic policy, with its entitlements |
| `-CustomEvents` | `CustomEvents` | One custom event of the notifications, with the name of its system |
| `-NotificationConfigurations` | `NotificationConfigurations` | One notification, as its Export button saves it, with the name of its custom event |
| `-NotificationSystems` | `NotificationSystems` | What the Export button of a notification system saves |
| `-Schedules` | `Schedules` | One schedule of the snapshots, with its tasks, in the time zone of your computer |
| `-SourceConfiguration` | `SourceConfiguration` | Primary contract, primary manager, display name and the custom fields |
| `-AggregationConfiguration` | `AggregationConfiguration` | The settings of automatic aggregation and the suggestions |
| `-PersonLifecycle` | `PersonLifecycle` | How many days before each lifecycle event |
| `-ExcludedPersons` | `ExcludedPersons` | The persons excluded from provisioning. This is **personal data**. |
| `-ReconciliationConfiguration` | `ReconciliationConfiguration` | The schedule, the automatic actions per system, and the exclusions |

Files are named `<name> - <ID>.json`, or `<name>.json` for a settings page, without a date: exporting again writes over the files of the items it finds, so the folder can be kept in git and only real changes show up. The file of an item that is gone stays; delete it yourself. IDs that point at systems come with their names, as IDs differ per environment. The files of target systems, source systems, notifications and notification systems are the same as those of the Export buttons, except that the rules in a target system's file have only what its import reads (the rule's ID and name and its entitlements of that system); the rest of each rule is in its own file (`-BusinessRules`). To restore an empty environment, import the target system files and the business rule files together with **Import HelloID export files…**: the rules are made from their own files, and get the permissions that the target systems retrieve. A target system with secrets left out can't retrieve them before you set its secrets; import its file and the business rule files again after that. The Import buttons and **Import HelloID export files…** read every type of Provisioning.

Secrets are written as `***`, also in lists, unless you add `-IncludeSecrets`. The script finds HelloID's provisioning API server itself; if that fails, give it with `-GatewayUrl`. It lists each file it wrote, warns about an exact name that matches nothing, and ends with exit code 1 when something could not be exported.

#### Service Automation

With an API key, the script also exports Service Automation, through HelloID's public API (`https://<Domain>/api/v1`). Give `-ApiCredential`: the API key is the user name and its secret the password. No admin account is needed then, unless you export Provisioning too. The script only reads: it has no way to change or import anything there.

```powershell
$apiCredential = Get-Credential   # API key and secret
./Export-HelloID.ps1 -Domain customer.helloid.com -AllServiceAutomation -ApiCredential $apiCredential
./Export-HelloID.ps1 -Domain customer.helloid.com -DelegatedForms *AD* -DynamicForms * -ApiCredential $apiCredential
```

| Parameter and subfolder of `Service Automation` | What a file has |
|---|---|
| `-Variables` | One variable of the library |
| `-DelegatedForms` | One delegated form with its task |
| `-DelegatedFormCategories` | One category, with its name in each language |
| `-DynamicForms` | One dynamic form with its fields |
| `-DataSources` | One data source, with its script or values. Those of HelloID itself are marked as built in. |
| `-Products` | One product with its actions and groups |
| `-ProductCategories` | One category |
| `-AutomationTasks` | One task with its variables, also disabled tasks. |
| `-Groups` | One group with what it is linked to, without its members and manager |
| `-AgentPools` | One agent pool, without who made and changed it |

`-AllServiceAutomation` exports all of these, and `-All` exports them along with all of Provisioning. Directory users are never exported.

The files have `"source": "publicApi"`, as the public API has other shapes than the admin pages. The userscript's imports do not read these files. `references` lists what an item points at, by ID and name.

Values are written as `***` when HelloID marks them as a secret or when their name says they are one; `secrets` lists them. In the scripts of Service Automation, a text after a name that says it is a secret (`$password = "..."`, `-Token '...'`), the text of `ConvertTo-SecureString` and a Basic or Bearer token are written as `***` too, with the same rules as the MCP server; an empty text, only a variable, a `{{placeholder}}` and a URL without credentials stay as they are. Other scripts are exported as they are. The script warns about lines that look like they have a secret in them, by name and line number only, and lists them in `possibleSecrets`, masked or not. It can't find all of them, so check scripts before you share a file. The files have no export time (`exportedAt`), so exporting again when nothing changed gives the same contents.

### Settings

Settings can be changed from the Tampermonkey toolbar menu while on a HelloID page. Each setting has its own menu entry showing its current value; leave a value empty to use the default. **Reset all settings to defaults** restores everything at once. Your settings are kept when the script updates.
