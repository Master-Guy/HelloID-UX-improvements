# Changelog

Changes to HelloID UX improvements, newest first. Each heading is the script version that Tampermonkey shows. Versions that only changed the script's details (name, address, comments) are not listed.

## 2026-12-29.2

### Business rules: collapsible Persons panel

On the **Rules** tab, a small chevron button between the rules and the Persons panel hides the persons, so the rules get the whole width. The panel slides open and closed (0.75 seconds), and while it is closed a vertical "Persons" title under the button shows that something is there. Clicking the title also opens it. The choice is stored in Tampermonkey and applies to all tabs.

### Business rules: narrower columns

On the **Rules** tab, the Entitlements, Persons and Published/Draft columns are at most 125 px wide, and the column with the three buttons at most 135 px, so the rule names get the rest of the room.

## 2026-12-29.1

### Persons no longer returned from the source system

On **Entitlements > History** and on the **Audit Logs** tab of a target system, a person who is no longer in the Persons list gets a warning icon in the Person column, just before the copy button. Hover over it for the message and the person's last activity. The Person header has a filter button that shows only these persons (on Audit Logs, all rows are fetched for it).

### Filter panels: select all

The "Select all ..." button of a filter panel (such as Categories on the Business rules page) now deselects everything when at least one visible item is ticked, and only selects everything when nothing is ticked.

### Fixes

The buttons in a name cell no longer overlap long names: the room reserved for them is no longer overridden by the grid's own styles.

## 2026-12-28.2

### Unlink button: clearer state

The Unlink button now checks, for each person and system as the rows come into view, whether HelloID manages the entitlement, and is disabled and greyed out when it does not. After an unlink the button shows a green check mark for a moment, then is disabled. The same green check now shows after the other action buttons (such as Export) finish.

## 2026-12-28.1

### Unlink in the history of entitlements

On **Entitlements > History**, the name of each action has an Unlink button. After you confirm, HelloID stops managing that entitlement for that person (for the account, also its access and permissions). The button is disabled when HelloID does not manage the entitlement (any more).

## 2026-12-23.1

### Variable library: warning for unsaved changes

Leaving **Automation > Variable library** with changes that are not saved now asks first: changed values, a variable encrypted or no longer encrypted, variables added or deleted, and text in the row for a new variable that was not added with + yet. Links on the page (also **Cancel**) show a dialog that lists the changes; closing the tab, reloading or typing an address shows the browser's "Leave site?" dialog.

## 2026-12-11.1

### Export-HelloID.ps1

- **`-All`** now exports everything: Provisioning and Service Automation. It asks for the API key when `-ApiCredential` is left out. The former `-All` is now **`-AllProvisioning`**.
- **Folders:** Provisioning is written to `Provisioning\` in the output folder, and Service Automation to `Service Automation\`. Move or delete the subfolders of an earlier export yourself.
- **File names** have no date any more, and the files no export time: an export again writes over the files, so only real changes show up in git.
- **Target system files** have only the ID, name and entitlements of each business rule; the rest is in the business rule files.
- **Scripts of Service Automation:** secrets in them are written as `***`, as the MCP server does.

### Target system import: business rules of another environment

The business rules in a target system's file are found by their name when their ID isn't in this HelloID environment (a file of another environment), so their entitlements are linked there too. A rule that isn't found by its name either, or whose name more rules have, is not linked, and the import says so.

The permissions of such rules are retrieved as well, so business rules imported after the target system get them. With **Import HelloID export files…**, an empty environment can be restored from a full export: the target system files together with the business rule files.

## 2026-12-08.1

### Unmanage from a target system's audit log

On the **Audit Logs** tab of a target system, the Person column has an Unmanage button. It lists what HelloID manages for that person on that system and, after you confirm, unmanages the account (with its access and permissions). This also works for persons who are no longer in the Persons list.

## 2026-11-30.4

### Service Automation: fixes

- **PowerShell scripts** were exported without their script. Export them again: an import never overwrites a script with the empty one of such a file.
- **Self-service categories** were exported with their English name only, and an import then removed the other languages. They are exported in full now, and a language that a file doesn't have stays as it is.
- The names of **groups** from a directory (such as Active Directory) were missing in exports, so an import into another environment refused what uses them.
- Making a new **delegated form category** failed, and **application categories** were not found.
- **Products** with groups, a time limit, or an action with an agent pool can be imported. A new product with more settings than its basic ones failed halfway.
- When HelloID refuses something with a reason, the import shows that reason.

### Secrets in lists

A list of secrets directly in the settings of a target system is written as `***` too.

### Export-HelloID.ps1 2026-11-30.4: Service Automation, and secrets in lists

`Export-HelloID.ps1` also exports Service Automation, through HelloID's public API: variables, delegated forms and their categories, dynamic forms, data sources, products and their categories, automation tasks, groups and agent pools. Give `-ApiCredential` (the API key and its secret) and name what to export with patterns, or give `-AllServiceAutomation`. `-All` includes Service Automation only with `-ApiCredential`. No admin account is needed for it, and the script only reads. Lines in scripts that look like they have a secret in them are reported by name and line number; the scripts themselves are exported as they are. The abbreviations `-D` and `-Al` no longer work, as several parameters start with them now.

Secrets in lists are written as `***`, also in Provisioning exports, unless you add `-IncludeSecrets`. In lists in scripts, forms, mappings, permissions and the like, only what HelloID marks as a secret is left out.

## 2026-11-30.3

### Service Automation: export and import

**Service Automation: export…** in the Tampermonkey menu, and **Export** and **Import** buttons on the pages of the lists, export variables, categories, dynamic forms, approval workflows, PowerShell scripts, products, delegated forms, application categories, data sources, tasks, systems, applications, groups and agent pools, and import those that can be imported. See the README for what is and isn't imported.

### Secrets in lists

Without **Export: include secrets**, values in lists whose name says they are a secret are now written as `***` too, also in the exports of Provisioning. Scripts, forms, mappings and permissions are not touched. An import finds the value by ID or a unique name; when it can't, the item is refused instead of emptying the secret. In a new item it is empty, and the import says which ones. A `***` is never written to HelloID: a last check refuses the request.

### Last used and last requested: hidden column

HelloID hid the new column when it set up its grid. It is now shown again, unless you hide it yourself.

## 2026-11-30.2

### Delegated forms and products: last used and last requested

The list of delegated forms has a **Last used** column (the last submission of each form), and the list of products a **Last requested** column (the last request, whatever became of it). They only count what HelloID still has in its history, so they say "No activity found" or "No requests found" instead of never. If the history can't be read, the cells stay empty and their tooltip says why. The column is right before the one with the buttons, and the other columns make room for it.

### Export: include secrets

The setting **Target system export: include secrets** is now called **Export: include secrets**, as it holds for every export and for the backups made before an import. Your choice is kept. Without it, values that are marked as a secret are written as `***` too, also in lists.

## 2026-11-20.1

### Notification secrets in target system exports

The notifications in a target system export, and in **Export everything**, had the passwords of their template values in plain text. They are now written as `***`, as in the export of notifications, unless the setting **Target system export: include secrets** is on. `Export-HelloID.ps1` 2026-11-20.1 does the same, unless you add `-IncludeSecrets`.

When such a file is imported, a `***` value keeps the value the notification already has.

## 2026-11-17.1

### Business rules: filter on entitlements and persons

On **Business rules > Rules**, HelloID's filter card has two more panels: **Entitlements** and **Persons**, each with "Has none" and "Has at least one". A rule matches any ticked option of a panel, and every panel that has something ticked. A panel with all or nothing ticked doesn't filter. All boxes are ticked at first, as in HelloID's own panels.

## 2026-11-12.3

### Export everything

**Export everything (full backup)…** in the Tampermonkey menu writes a full backup of the environment to one file:

- every target system, source system, notification system, notification, custom event, business rule, toxic policy and schedule;
- the settings pages, including the excluded persons.

While it runs, a card shows the progress per type. An item that can't be read doesn't stop the rest: the closing message and the file say what is missing. **Import HelloID export files…** reads the file again; with **Overwrite all** it restores everything at once.

### Backups on the page Import buttons

- Every page Import button takes a backup: a file of **Export everything** or the backup of an import. It picks the part for its page and leaves out the rest without a warning, or says the backup has no part for the page.
- The Import buttons of target systems, source systems, notifications and notification systems now work like the other page buttons: several files at once, and backups. Before, they refused a backup ("The file is not an export of notification configurations").
- Several notification files are imported as one, with one choice and one confirmation. That also applies to the menu item.
- Incomplete source system and notification system files are skipped with a message, instead of failing in the import.

### Overwrite all: items made in the same run

The overview now takes into account what the same run makes first, as the import itself already did:

- Notifications that use the data of a target system made in the run say it is linked after that system is made, and are listed as overwritten, instead of "left out the data of target systems that are not here".
- A notification of a notification system made in the run is imported, instead of refused.
- A business rule, toxic policy or schedule whose only change is a link to a system made in the run is imported, instead of being shown as "already as in the file" and not done.
- The same for a source system in a rule's condition, the systems of the reconciliation configuration, and "Depends on systems" between target systems. Target systems that others depend on are made first.
- What needs an item that fails is not done, as for the other links.
- Titles and departments in a rule's condition without a source system (the empty ID `00000000-0000-0000-0000-000000000000`, as HelloID has them) are no longer reported as "not in this HelloID environment".

## 2026-11-12.2

### Import of every export

- **Menu:** **Import HelloID export files…** in the Tampermonkey menu imports any export file of `Export-HelloID.ps1` and of the Export buttons, also several at once, in an order where systems come before what points at them.
- **Page buttons:** an **Import** button on the pages of business rules, toxic policies, custom events, schedules, aggregation, the source configuration, person lifecycle, exclusions and reconciliation, next to HelloID's blue Add button where the page has one.
- **New types:** business rules (conditions and entitlements as drafts; names, descriptions and categories right away), toxic policies, custom events, schedules, source configuration, aggregation, person lifecycle, excluded persons and reconciliation (without its exclusions, which HelloID makes from its reports).
- **Another environment:** systems, entitlements and persons are found by ID, or else by name; titles and departments in a rule's condition by their external ID, on the source system of the same name.
- **Starts disabled:** new toxic policies and schedules.
- **Schedules:** HelloID allows at most 3. For a new schedule without room, you choose which schedule it replaces, or to skip it.
- **Backup:** a file of what is overwritten, which can be imported again.
- **Settings pages:** deleting the custom fields that the file doesn't have, and including again the persons excluded only here, are ticked by default, so the environment matches the file.

### Overwrite all

With several files, the menu item can import everything at once instead of one by one:

- the special cases are chosen in one dialog, each option with what it does;
- all changes are shown in one overview, with their status (⏳ ✅ ⚠️ ❌), to confirm before anything is written;
- a backup of everything that will be touched is downloaded first;
- a failure doesn't stop the rest, and what needs a failed item is not done;
- migrations to PowerShell v2 are skipped.

### Custom events in notifications

Notification exports (the Export buttons and `Export-HelloID.ps1` 2026-11-12.2) name the custom event of a notification, and the imports find it by ID, or else by name.

## 2026-11-12.1

### Export-HelloID.ps1: the whole environment

`Export-HelloIDTargetSystems.ps1` is now `Export-HelloID.ps1`, and exports more than target systems:

- **Types by name:** target systems, source systems, business rules, toxic policies, custom events, notification configurations, notification systems and schedules. Each takes name patterns, such as `-BusinessRules *customer*`, or `*` for all.
- **Settings pages:** source configuration, aggregation, person lifecycle, excluded persons and reconciliation, each with a switch.
- **`-All`** exports everything.
- **Files:** one subfolder per type, and one file per item, named after it. Source systems, notifications and notification systems get the same files as their Export buttons.
- **Changed:** `-SystemName` is replaced by `-TargetSystems`. The secrets of notification systems are now masked as the Export button masks them.

### Import target system: partial files

A file with `"partial": true` imports only what it has, so files made by other systems can change part of a system:

- what the file leaves out keeps what the system has (parts, general settings, scripts);
- configuration values are merged key by key;
- mapping fields are merged by name: the file's fields replace those of the same name, and new ones are added;
- correlation and the unique fields can name their field.

### Other changes

- **Logging tab:** a copy button on the message of each row.

## 2026-10-28.1

### Migration export: the handoff and the tool once, with the version

- **Once per visit:** exporting several PowerShell v1 systems for the migration downloads the handoff and the tool only once per visit of the Target Systems page. The next exports save just the system's export. Go to another page and back to get the two files again.
- **Version in the name and the file:** both file names end in the script version, for example `HelloID-Migration-Tool-2026-10-28.1.ps1`. The version is also in a comment at the top of each file, so you can tell whether you have the newest ones. The handoff refers to the tool by its new name.

## 2026-10-27.1

### Source systems: export, import and template

- **Export:** each source system tile has an export button. The file has the system's general settings, configuration form and values, scripts, person and contract mappings, thresholds and agents, plus the catalog template the system was made from. Secrets are written as `***` unless the setting **Target system export: include secrets** is on.
- **Template:** a new info button on each tile shows which catalog template the system was made from, its release, and whether a newer release is available. HelloID sets the template when the system is made, and it can't be changed afterwards, so this button only shows it.
- **Import:** a new button next to HelloID's **+**. The file goes to the system it was exported from, or else the one with the same name. You can also import it as a new system. A new source system is made from the latest release of the file's template. If that fails, the catalog ID in the file is used, and otherwise the latest **Source Template**.

### Every import asks what to do first

Target systems, notifications, notification systems and source systems now all start with a selection step:

1. **What to do:** overwrite the matching item, or import the file as a new one with a name of its own. This choice is also offered when the item already matches the file exactly.
2. **What to import:** after **Next** (when you overwrite), you tick which parts of the file to import and which links to make: depends-on systems, agents, notifications, business rules, and the target system data used in notifications.

A part you leave out keeps what the system has, even when another part is saved in the same request. When you import a configuration form without its values, any field that has no value gets the form's default. A new target system always gets its general settings, because those give it its name and keep it disabled.

### Business rules: Clone opens in a new tab

The Clone button of a business rule is now a link. Ctrl+click or the middle mouse button makes the copy in a new tab and opens it there.

### Fixes

- **Import target system:**
  - unticking "Configuration values" no longer imports the file's values anyway;
  - correlation and the uniqueness check that you leave out are no longer overwritten when the mapping is replaced;
  - checklist tasks of parts you leave out are no longer ticked off in a PowerShell v2 migration.
- **Closing message:**
  - only reports business rules that were actually saved;
  - no longer mentions notifications, business rules or dependencies you chose not to import.

## 2026-10-26.2

### Password fields: show what is typed

Every password field gets an eye button on its right edge. Click it to see what you typed, and click it again to hide it.

## 2026-10-26.1

### Export and import notifications

- **Notification Configurations:**
  - an export button in each row;
  - **Export all** and **Import** buttons next to HelloID's **+**.
- **Notification Systems:**
  - an export button on each tile;
  - an **Import** button next to the **+**.

Files store the target systems, notification systems and templates they use by ID and by name, so an import into another environment finds them again. A new notification starts **disabled**. Before anything is overwritten, the import shows what will change, downloads a backup, and asks you to confirm.

## 2026-10-22.1

### Create a target system from GitHub

A GitHub button next to the import button lists Tools4ever's target connectors. Pick one to see its README, latest release and files. **Create** lets you:

- name the new system;
- choose which file goes to each part;
- pick a variant;
- set up the permission sets.

The new system is created **disabled**. To raise GitHub's limit of 60 requests an hour, set a token in the new setting **GitHub: token**.

### Microsoft Entra ID: from a client secret to a certificate

A second script, **HelloID Entra ID certificates**, moves Entra ID systems from a client secret to a certificate. It builds on HelloID UX improvements, which has to be installed too. Three symbols show where each system stands, with filter buttons in the list:

- 🔐 still on a client secret;
- 🚧 halfway;
- 🧪 ready to test and clean up.

### Export without a browser

`Export-HelloIDTargetSystems.ps1` makes the same files as the Export button, for automation.

### For script authors

Other userscripts can now build on this one through `window.HelloIDUX`. They can add symbols with filter buttons, add buttons per target system, and use the script's own helpers.

## 2026-10-12.2

- **Business rules > Entitlements:** copy buttons on System and Entitlement. A **≥1** button in the Rules header shows only the entitlements that at least one business rule has.
- **Entitlements > History:** the "Finished on" filter starts at 24 hours ago. **Clear** loads the full history, as HelloID does.

## 2026-10-12.1

- **Entitlements > History:** two date-and-time fields in the filter card, to show only the actions that finished in that range.
- **Import target system:** permission sets are added and deleted one at a time, because HelloID refuses more than one per request.
- **Copy buttons:**
  - added to the grids of the selected entitlement on Business rules > Entitlements;
  - a person's name is copied without the initials shown in front of it.

## 2026-10-07.1

- **Target systems:** two warning symbols of their own, each with a filter button:
  - ⛓️‍💥 for PowerShell v1 systems that business rules still use;
  - 🏁 for enabled systems that no business rule uses.

  A line in the list says how many systems are still being checked.
- **Filters:** when several are on, a row only needs to match one of them. The red "without" state on the Entitlements tab is gone.
- **Links:** these buttons are now links, so Ctrl+click, the middle mouse button and "Open in new tab" work:
  - Configure on target, source and notification system tiles;
  - the wrench of a rule, on a target system's Entitlements tab and on Persons > Rules.
- **List view:** the Actions column is gone, because it showed the same number as the info column.

## 2026-10-05.2

### Migrating PowerShell v1 systems to PowerShell v2

- **New export button** for PowerShell v1 systems. It saves the export together with instructions and a PowerShell tool for a Claude agent. The agent converts the scripts and the mapping, and answers with a file for the import.
- **Importing that file:**
  1. starts HelloID's migration, after HelloID's own warning;
  2. ticks off the migration checklist for what was imported;
  3. completes the migration when no task is left open;
  4. leaves the system disabled.

### Other changes

- **Dialogs:** errors show in red and warnings in bold. When there are any, the buttons to go on wait five seconds before you can click them.
- **Import target system:**
  - a file without a correlation field no longer sends a correlation request;
  - an empty mapping value counts as no value, as HelloID stores it.

## 2026-10-02.3

- **Import target system:** retrieving permissions follows HelloID's own 30-second limit instead of waiting two minutes. When it fails, the import goes on, and the closing message says what happened.

## 2026-10-02.2

### Export target system: everything about the system

The export now also includes:

- the business rules, with their conditions and entitlements;
- the notifications and their notification systems;
- the agent selection;
- the systems that use this one;
- a list of the secrets;
- the full configuration of built-in Active Directory and Azure AD systems.

The file name has the system ID in it, and a card shows the progress.

### Export granted entitlements

A new export button saves the entitlements each person has in the system, to compare before and after a change.

### Import target system

- Active Directory systems can be imported, also as a new system.
- The import also sets the agent selection and the notifications.
- Business rules are linked, but only saved as drafts. Permissions are retrieved first when needed.
- Dependencies are found by name when their ID isn't in the environment.

## 2026-10-01.8

- **Import target system:** a card shows each request and how it went, as it happens. A new system starts **disabled**.

## 2026-10-01.7

### Import target system

An import button next to **Add new system** reads an export file:

- It shows what differs from the system and, after you confirm, writes it to HelloID. A backup of the system is downloaded first.
- It covers the general settings, dependencies, configuration values, account scripts, thresholds, resources, permissions, mapping, uniqueness check and correlation.
- A file whose system isn't in the environment creates a new system, after you confirm.
- This first version supports PowerShell systems only.

Messages now show in a dialog of their own, which scrolls and has a **Copy text** button. The export now also saves the resources, the system ID and name, and hides values whose name says they are secret.

## 2026-10-01.6

### Export target system

An export button between Copy name and Configure, in the list and on the tiles, asks where to save the file. The file has:

- the system's configuration;
- the scripts and default scripts of PowerShell systems;
- the business rules that have an entitlement for the system.

Password fields are written as `***` unless the new setting **Target system export: include secrets** is on. The settings for button colors are gone.

## 2026-10-01.5

- **Target systems list:** the sort buttons show an up-down arrows icon. The sorted column highlights the arrow of its direction. Clicking the sorted column reverses the direction, and the Name sort button goes back to the default order.

## 2026-10-01.4

- **Persons > Rules:**
  - a filter button in the Status header shows all rules, only the rules the person is in, or only the rules the person is not in;
  - a copy button in the Name column;
  - better starting widths for the Name and Entitlements columns.

## 2026-10-01.3

- **Persons > Audit logs:** copy buttons for system and message.
- **Notifications > Configurations:** copy buttons for name and system, and column widths that fit, with the name column taking the space that is left.

## 2026-10-01.2

- **Evaluations > Actions:**
  - all rows are fetched at once;
  - filter buttons on the entitlement type icon;
  - copy buttons for system, person and entitlement name.
- **Entitlements > Granted:** all rows are fetched at once. The "first 500 entitlements" warning is hidden once everything is loaded.
- **Entitlements > Granted and History:** copy buttons for system, person and entitlement name.
- **Business rules > Rules:** a copy button in the persons grid of a rule.
- **Copy buttons** copy only the name, not the description line under it.
- **Settings renamed:** "Grids: max rows to fetch" and "Grids: cache duration (minutes)".

## 2026-10-01.1

- **Business rules > Entitlements:** warning and info filter buttons, with counts, for entitlements the target system no longer has.
- **Copy buttons** in the Rules and Persons tabs of a selected entitlement.
- **Grids that fetch all rows** keep them for 5 minutes, so scrolling and filtering don't load them again. The time is a setting. The grid shows its loading overlay while the rows come in.

## 2026-09-30.4

- **Target systems list:** sort buttons in the Name, Summary since and Last updated headers.

## 2026-09-30.3

- **Filters** are kept per browser tab, and reset when you go to another page.
- **Target systems list:** the recent action columns are in a fixed order, each with its own icon.

## 2026-09-30.2

### Target systems: list view

The Target Systems overview can show a table instead of tiles, with one row per system. You can switch back to tiles. The list has:

- a search on name, which also filters the tiles;
- filter buttons, with counts, for systems with warnings and for disabled systems;
- resizable columns and a header that stays visible while you scroll;
- Copy name and Configure buttons in each row;
- the recent actions as numbers, colored by their status.

## 2026-09-30.1

### Filter panels: all items, with a search

- The pop-up filter cards show all items instead of the first 50.
- The systems list gets a search box, a **Selected systems only** button, and a count of what is selected.
- Each list has its own **Select all** button, which acts on the items you can see.

## 2026-09-29.3

- **All HelloID addresses:** the script now runs on every HelloID address, not only `*.helloid.com`.

## 2026-09-29.2

- **Resizable columns** in all grids, not only on Business Rules.

## 2026-09-29.1

- **Business Rules:**
  - a copy button on each rule name, and the full name on hover;
  - all columns can be resized, with a light line in the header showing where.

## 2026-09-25.2

- **Settings:** a menu in Tampermonkey to change the script's settings, and to reset them to their defaults.

## 2026-09-25.1

### First version

- **Target system > Entitlements tab:** filter buttons for rules with an account, account access or permission entitlement.
- **Target systems:** a button to copy a system's name.
- **Business Rules:** a button to copy a rule's name.
