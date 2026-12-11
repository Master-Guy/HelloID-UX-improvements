#Requires -Version 7.5
<#
.SYNOPSIS
    Exports the configuration of a HelloID Provisioning environment to JSON files: target and
    source systems, business rules, notifications and the settings pages. Where "HelloID UX
    improvements" has an Export button, the file is the same, so its Import button can read it.
    With an API key, it also exports Service Automation, through the public API.

.DESCRIPTION
    Logs in to the HelloID admin portal with a local admin account (/authentication/admlogin,
    without MFA), gets the portal's Bearer token, and exports what the parameters name. Provisioning
    goes to "Provisioning\" in -OutputFolder, Service Automation to "Service Automation\". There, each
    type goes to a subfolder of its own, one file per item: "<name> - <ID>.json". An export again
    writes over the files of the items it finds; the file of an item that is gone stays.

    Types with names take one or more patterns: "*" for all, "*customer*" for those whose name
    has "customer" in it, or an exact name. A pattern without * or ? is an exact name.
    Provisioning, in Provisioning\:
      -TargetSystems               TargetSystems\       as the Export button: the configuration,
                                                        agents, the entitlements of business rules,
                                                        notifications and the systems that use it
      -SourceSystems               SourceSystems\       as the Export button of a source system
      -BusinessRules               BusinessRules\       each rule in full (published and drafts)
      -ToxicPolicies               ToxicPolicies\       each policy, with the names of its entitlements
      -CustomEvents                CustomEvents\        each custom event of the notifications
      -NotificationConfigurations  NotificationConfigurations\  as the Export button of a notification
      -NotificationSystems         NotificationSystems\ as the Export button of a notification system
      -Schedules                   Schedules\           each schedule of the snapshots, with its tasks

    The settings pages are switches, one file each:
      -SourceConfiguration         SourceConfiguration\ primary contract, primary manager, display
                                                        name, custom fields
      -AggregationConfiguration    AggregationConfiguration\  automatic aggregation and suggestions
      -PersonLifecycle             PersonLifecycle\     the days before the lifecycle events
      -ExcludedPersons             ExcludedPersons\     the persons excluded from provisioning
                                                        (personal data!)
      -ReconciliationConfiguration ReconciliationConfiguration\  the schedule, the settings per
                                                        system and the exclusions
    -AllProvisioning exports everything of Provisioning (needs no API key).

    Service Automation, in Service Automation\, with patterns too, is read through HelloID's public
    API, with -ApiCredential. It needs no admin account, and the script only reads: it can't change
    or import anything there.
      -Variables                   Variables\           each variable of the library
      -DelegatedForms              DelegatedForms\      each delegated form, with its task
      -DelegatedFormCategories     DelegatedFormCategories\
      -DynamicForms                DynamicForms\        each dynamic form, with its fields
      -DataSources                 DataSources\         each data source, with its script
      -Products                    Products\            each product, with its actions
      -ProductCategories           ProductCategories\
      -AutomationTasks             AutomationTasks\     each task, with its variables, also disabled
                                                        tasks
      -Groups                      Groups\              each group, without its members and manager
      -AgentPools                  AgentPools\
      -AllServiceAutomation        all of these, and nothing of Provisioning
    These files have "source": "publicApi". Directory users are not exported.

    -All exports everything: all of Provisioning and all of Service Automation, so it needs both the
    admin account and the API key. Without any of these parameters, nothing is exported.

    Secrets are written as "***", unless -IncludeSecrets is given. In the scripts of Service Automation,
    a text after a name that says it is a secret ($password = "..."), the text of ConvertTo-SecureString
    and a Basic or Bearer token are written as "***" too, as the MCP server does. Other scripts are
    exported as they are: the script warns about lines that look like they have a secret in them.
    The files have no export time: an export that finds nothing changed writes the same contents.

.PARAMETER Domain
    The HelloID environment, e.g. "customer.helloid.com" (with or without https://).

.PARAMETER Credential
    The local admin account. Asked for when left out.

.PARAMETER ApiCredential
    For Service Automation: an API key as the user name, and its secret as the password. Asked for
    when left out. Not used for Provisioning.

.PARAMETER All
    Everything: -AllProvisioning and -AllServiceAutomation together. Asks for the admin account and
    the API key when they are left out.

.PARAMETER AllProvisioning
    All items of every type of Provisioning, and every settings page; nothing of Service Automation.

.PARAMETER AllServiceAutomation
    All items of every type of Service Automation.

.PARAMETER OutputFolder
    Where the folders "Provisioning" and "Service Automation" go. Default: the current folder.

.PARAMETER IncludeSecrets
    Also write the values of secrets (passwords, client secrets, ...) to the files.

.PARAMETER GatewayUrl
    HelloID's provisioning API server, e.g. "https://provisioning-gateway-xx.helloid.cloud".
    Found by the script itself; only needed when that fails.

.EXAMPLE
    ./Export-HelloID.ps1 -Domain customer.helloid.com -All -OutputFolder D:\Exports

.EXAMPLE
    ./Export-HelloID.ps1 -Domain customer.helloid.com -AllProvisioning -OutputFolder D:\Exports

.EXAMPLE
    ./Export-HelloID.ps1 -Domain customer.helloid.com -TargetSystems 'Microsoft Entra ID', *AFAS* -BusinessRules *

.EXAMPLE
    ./Export-HelloID.ps1 -Domain customer.helloid.com -SourceSystems * -SourceConfiguration -PersonLifecycle

.EXAMPLE
    ./Export-HelloID.ps1 -Domain customer.helloid.com -AllServiceAutomation -ApiCredential (Get-Credential)
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string] $Domain,

    [pscredential] $Credential,

    # Items by name: patterns ("*", "*customer*") or exact names
    [string[]] $TargetSystems,
    [string[]] $SourceSystems,
    [string[]] $BusinessRules,
    [string[]] $ToxicPolicies,
    [string[]] $CustomEvents,
    [string[]] $NotificationConfigurations,
    [string[]] $NotificationSystems,
    [string[]] $Schedules,

    # Settings pages
    [switch] $SourceConfiguration,
    [switch] $AggregationConfiguration,
    [switch] $PersonLifecycle,
    [switch] $ExcludedPersons,
    [switch] $ReconciliationConfiguration,

    [switch] $All,
    [switch] $AllProvisioning,

    [string] $OutputFolder = (Get-Location).Path,

    [switch] $IncludeSecrets,

    [string] $GatewayUrl,

    # Rows asked for in one go from lists that come in pages
    [int] $Take = 999999,

    # Service Automation: the API key (user name) and secret (password), and items by name.
    # (At the end: parameters by position stay what they were)
    [pscredential] $ApiCredential,

    [string[]] $Variables,
    [string[]] $DelegatedForms,
    [string[]] $DelegatedFormCategories,
    [string[]] $DynamicForms,
    [string[]] $DataSources,
    [string[]] $Products,
    [string[]] $ProductCategories,
    [string[]] $AutomationTasks,
    [string[]] $Groups,
    [string[]] $AgentPools,

    [switch] $AllServiceAutomation
)

$ErrorActionPreference = 'Stop'
$ScriptVersion = '2026-12-11.2'
$ExportedBy = "Export-HelloID.ps1 $ScriptVersion"

#region Settings
# What else to export per type of target system (templateIdentifier): name in the export -> path.
# "configuration" replaces the system's entry of the list of systems (it has the same, and more).
function Get-ConnectorPaths([string] $Type, [string] $Id) {
    switch ($Type) {
        { $_ -in 'powershell-onpremise', 'powershell-target' } {
            return [ordered]@{
                configuration  = "/connector/powershell-target/api/configuration/$Id"
                defaultScripts = "/connector/powershell-target/api/configuration/$Id/default"
                resources      = "/connector/powershell-target/api/resources/$Id"
            }
        }
        'azuread' { return [ordered]@{ configuration = "/connector/azure-active-directory/api/configuration/$Id" } }
        'activedirectory' { return [ordered]@{ configuration = "/connector/active-directory/api/configuration/$Id" } }
        default { return [ordered]@{} }
    }
}

# Parts that may fail to load without stopping the export of a system: the file then says which
# ones are missing (couldNotRead)
$OptionalExports = @('resources')

# The flags of a business rule's entitlements overview that mean "has an entitlement for this system"
$RuleEntitlementFields = @('accountEntitlementForSystem', 'accountAccessEntitlementForSystem', 'permissionEntitlementForSystem')

# Values that are secrets: the password fields of the configuration form, and any value whose name
# says so
$SecretName = 'secret|passw|pwd|token|api[-_]?key|private[-_]?key|certificate|credential'
$ExportMask = '***'
#endregion Settings

#region Helpers
function Test-PlainObject($Value) { $Value -is [System.Management.Automation.PSCustomObject] }

function Test-Filled($Value) { $Value -is [string] -and $Value -ne '' }

# A property of an object from HelloID, or $null
function Get-Value($Object, [string] $Name) {
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($property) { return , $property.Value }
    return $null
}

# Dates stay text and lists stay lists, so the file is as HelloID sent it
function ConvertFrom-HelloIDJson([string] $Text) {
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    return , (ConvertFrom-Json -InputObject $Text -DateKind String -NoEnumerate)
}

function Copy-Json($Value) { ConvertFrom-HelloIDJson (ConvertTo-Json -InputObject $Value -Depth 100 -Compress) }

function ConvertTo-Ordered($Object) {
    $ordered = [ordered]@{}
    foreach ($property in $Object.PSObject.Properties) { $ordered[$property.Name] = $property.Value }
    return $ordered
}

function New-List { return , [System.Collections.Generic.List[object]]::new() }

# The claims of a JWT, or $null
function Get-JwtClaims([string] $Jwt) {
    try {
        $payload = $Jwt.Split('.')[1].Replace('-', '+').Replace('_', '/')
        $payload += '=' * ((4 - $payload.Length % 4) % 4)
        return [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($payload)) | ConvertFrom-Json
    }
    catch { return $null }
}
#endregion Helpers

#region Login
# The login of the admin portal: the anti-forgery token of the login page and its cookie, then the
# user name and password. The session keeps the cookies.
function Connect-HelloID {
    $loginUrl = "$script:BaseUrl/authentication/admlogin?returnUrl=%2F"
    $page = Invoke-WebRequest -Uri $loginUrl -SessionVariable session
    $script:Session = $session

    $field = [regex]::Match($page.Content, '(?is)<input\b[^>]*\bname\s*=\s*["'']__RequestVerificationToken["''][^>]*>')
    if (-not $field.Success) {
        throw "The login page $loginUrl has no __RequestVerificationToken. Is $script:BaseUrl a HelloID environment?"
    }
    $verificationToken = [System.Net.WebUtility]::HtmlDecode(
        [regex]::Match($field.Value, '(?is)\bvalue\s*=\s*["'']([^"'']*)["'']').Groups[1].Value)

    $escape = { param($value) [uri]::EscapeDataString($value) }
    $body = "__RequestVerificationToken=$(& $escape $verificationToken)&PwdResetEnabled=True&loginFromPage=admlogin" +
            "&UserName=$(& $escape $Credential.UserName)&Password=$(& $escape $Credential.GetNetworkCredential().Password)"
    $response = Invoke-WebRequest -Uri $loginUrl -Method Post -Body $body -ContentType 'application/x-www-form-urlencoded' `
        -WebSession $script:Session -Headers @{ Origin = $script:BaseUrl; Referer = $loginUrl }

    # Logged in: the redirects lead away from the login page (to /admin)
    $landedOn = $response.BaseResponse.RequestMessage.RequestUri
    if ($landedOn.AbsolutePath -like '/authentication/*') {
        throw "The login of $($Credential.UserName) at $script:BaseUrl failed: wrong user name or password, a locked " +
              'account, or MFA is on for it.'
    }
    Write-Verbose "Logged in; landed on $landedOn"

    Update-Token
    $script:Gateway = Find-Gateway
    Write-Verbose "Provisioning API: $script:Gateway"
}

# The portal's Bearer token (valid for some hours), as the portal itself gets it
function Update-Token {
    $cachebust = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $response = Invoke-WebRequest -Uri "$script:BaseUrl/server/v2/security/token?cachebust=$cachebust" `
        -WebSession $script:Session -Headers @{ Accept = 'application/json, text/plain, */*' } -SkipHttpErrorCheck
    if ($response.StatusCode -ne 200) {
        throw "HelloID answered $($response.StatusCode) for the token. The login may have expired."
    }
    # The token, wherever it is in the answer: the one for HelloID's services, or else the first
    $tokens = @([regex]::Matches([string]$response.Content, 'eyJ[\w-]+\.[\w-]+\.[\w-]+').Value)
    $script:Token = @($tokens | Where-Object { (Get-JwtClaims $_).aud -eq 'helloid.services' })[0] ?? $tokens[0]
    if (-not $script:Token) { throw 'HelloID did not give a Bearer token after the login.' }
    $expires = (Get-JwtClaims $script:Token).exp
    if ($expires) { Write-Verbose "Token valid until $([DateTimeOffset]::FromUnixTimeSeconds($expires).LocalDateTime)" }
}

# HelloID's provisioning API server: given, or named in the portal's bootstrap of Provisioning
function Find-Gateway {
    if ($GatewayUrl) { return ([uri]$GatewayUrl).GetLeftPart([System.UriPartial]::Authority) }
    $response = Invoke-WebRequest -Uri "$script:BaseUrl/server/v2/bootstrap/provisioning" -WebSession $script:Session `
        -Headers @{ Authorization = "Bearer $script:Token"; Accept = 'application/json, text/plain, */*' } -SkipHttpErrorCheck
    $urls = [regex]::Matches(([string]$response.Content).Replace('\/', '/'), 'https://[^"\s\\,]+').Value
    $gateway = $urls | Where-Object { ([uri]$_).Host -match 'gateway' } | Select-Object -First 1
    if (-not $gateway) {
        throw "The provisioning API server was not found (HelloID answered $($response.StatusCode) for the bootstrap). " +
              'Give it with -GatewayUrl, e.g. https://provisioning-gateway-xx.helloid.cloud: the browser''s DevTools show ' +
              'it in the requests of the Target systems page.'
    }
    return ([uri]$gateway).GetLeftPart([System.UriPartial]::Authority)
}
#endregion Login

#region Requests
$script:Cache = @{}

# A request to the provisioning API; the answer as an object. -Cached: a GET that is only done
# once (the same configuration or rule is needed for many systems). A token that expired is
# fetched again once.
function Invoke-HelloIDApi {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [string] $Method = 'GET',
        $Body,
        [switch] $Cached
    )
    if ($Cached -and $script:Cache.ContainsKey($Path)) { return , $script:Cache[$Path] }
    for ($attempt = 1; ; $attempt++) {
        $request = @{
            Uri                = "$script:Gateway$Path"
            Method             = $Method
            Headers            = @{
                Authorization = "Bearer $script:Token"
                Accept        = 'application/json, text/plain, */*'
                Origin        = $script:BaseUrl
            }
            SkipHttpErrorCheck = $true
        }
        if ($PSBoundParameters.ContainsKey('Body')) {
            $request.Body = ConvertTo-Json -InputObject $Body -Depth 100 -Compress
            $request.ContentType = 'application/json'
        }
        $response = Invoke-WebRequest @request
        if ($response.StatusCode -eq 401 -and $attempt -eq 1) {
            Update-Token
            continue
        }
        break
    }
    if ($response.StatusCode -lt 200 -or $response.StatusCode -ge 300) {
        throw "HelloID answered $($response.StatusCode) for $Method $Path"
    }
    $content = $response.Content
    if ($content -is [byte[]]) { $content = [System.Text.Encoding]::UTF8.GetString($content) }
    $answer = ConvertFrom-HelloIDJson $content
    if ($Cached) { $script:Cache[$Path] = $answer }
    return , $answer
}

$escapeId = { param($id) [uri]::EscapeDataString([string]$id) }
#endregion Requests

#region Secrets
# Whether an object says its value is a secret (a variable): "secret" is true, or, as the admin pages
# have variables, bit 1 of "options" is set beside its value
$SecretEntryValue = '^(value|realValue|resolvesTo)$'
function Test-SecretEntry($Object) {
    if (-not (Test-PlainObject $Object)) { return $false }
    $optionsBit = $false
    $hasValue = $false
    foreach ($property in $Object.PSObject.Properties) {
        if ($property.Name -eq 'secret' -and $property.Value -is [bool] -and $property.Value) { return $true }
        if ($property.Name -eq 'options' -and ($property.Value -is [long] -or $property.Value -is [int]) -and ($property.Value -band 1)) { $optionsBit = $true }
        if ($property.Name -match $SecretEntryValue) { $hasValue = $true }
    }
    return $optionsBit -and $hasValue
}

# A list with only texts in it
function Test-TextList($Value) { $Value -is [array] -and $Value.Count -and -not @($Value | Where-Object { $_ -isnot [string] }).Count }

# In a copy of what HelloID sent, as "***": the values of the secret entries, at any depth, also in
# lists; and, with -ByName, the texts and lists of texts whose name says they are secrets. Not for what
# describes something (scripts, forms): the names in it are not those of values. In lists, a script or
# a label with such a word in its name isn't a secret.
$DefinitionName = '^(scripts|scriptConfigurationForm|formSchema|fieldGroup|templateOptions)$'
$NotAValueName = 'script|label|title|placeholder'
function Hide-SecretEntries($Value, [switch] $ByName, [switch] $InList) {
    if ($Value -is [array]) {
        foreach ($item in $Value) { Hide-SecretEntries $item -ByName:$ByName -InList }
    }
    elseif (Test-PlainObject $Value) {
        $isEntry = Test-SecretEntry $Value
        foreach ($property in $Value.PSObject.Properties) {
            $name = $property.Name
            $saysSo = $ByName -and $name -match $SecretName
            $isValueName = $saysSo -and $name -notmatch $NotAValueName
            if ($isEntry -and $name -match $SecretEntryValue -and $null -ne $property.Value -and
                -not ($property.Value -is [string] -and $property.Value -eq '')) { $property.Value = $ExportMask }
            elseif ($saysSo -and ($isValueName -or -not $InList) -and (Test-Filled $property.Value)) { $property.Value = $ExportMask }
            elseif ($isValueName -and (Test-TextList $property.Value)) { $property.Value = @($property.Value | ForEach-Object { $ExportMask }) }
            else { Hide-SecretEntries $property.Value -ByName:($ByName -and -not ($InList -and $name -match $DefinitionName)) -InList:$InList }
        }
    }
}

# The names of the values in scriptConfiguration that are secrets
function Get-SecretKeys($Configuration) {
    $values = Get-Value $Configuration 'scriptConfiguration'
    $keys = New-List
    if (-not (Test-PlainObject $values)) { return , $keys }
    $passwordKeys = @((Get-Value (Get-Value $Configuration 'scriptConfigurationForm') 'fields') |
        Where-Object { (Get-Value (Get-Value $_ 'templateOptions') 'type') -eq 'password' } |
        ForEach-Object { Get-Value $_ 'key' })
    foreach ($key in $values.PSObject.Properties.Name) {
        if ($key -cin $passwordKeys -or $key -match $SecretName) { $keys.Add($key) }
    }
    return , $keys
}

# Built-in types (e.g. Azure AD) have their settings in the configuration itself, or in a group in
# it: there, the texts (or empty values) whose name says they are secrets. As (group, key) pairs;
# group is $null for the configuration itself.
function Get-SettingSecretKeys($Configuration) {
    $pairs = New-List
    $secretsOf = {
        param($values)
        $values.PSObject.Properties |
            Where-Object { $_.Name -match $SecretName -and ($null -eq $_.Value -or $_.Value -is [string]) } |
            ForEach-Object Name
    }
    foreach ($key in & $secretsOf $Configuration) { $pairs.Add(@($null, $key)) }
    foreach ($group in $Configuration.PSObject.Properties) {
        if ($group.Name -eq 'scriptConfiguration' -or -not (Test-PlainObject $group.Value)) { continue }
        foreach ($key in & $secretsOf $group.Value) { $pairs.Add(@($group.Name, $key)) }
    }
    return , $pairs
}

# The parts of a configuration that describe something: the names in them are not those of values
$MetadataGroup = 'script|form|mapping|permission|resource|threshold|correlation|migration|metadata'
function Get-MaskedConfiguration($Configuration) {
    $masked = Copy-Json $Configuration
    Hide-SecretEntries $masked
    # The groups and lists that have values, also deeper than the settings below
    foreach ($part in $masked.PSObject.Properties) {
        if ($part.Name -ne 'scriptConfiguration' -and $part.Name -match $MetadataGroup) { continue }
        if ($part.Name -match $SecretName -and $part.Name -notmatch $NotAValueName -and (Test-TextList $part.Value)) {
            $part.Value = @($part.Value | ForEach-Object { $ExportMask })
        }
        else { Hide-SecretEntries $part.Value -ByName }
    }
    foreach ($pair in (Get-SettingSecretKeys $Configuration)) {
        $group, $key = $pair
        $target = if ($null -ne $group) { $masked.$group } else { $masked }
        if (Test-Filled $target.$key) { $target.$key = $ExportMask }
    }
    $values = Get-Value $masked 'scriptConfiguration'
    foreach ($key in (Get-SecretKeys $Configuration)) {
        if (Test-Filled $values.$key) { $values.$key = $ExportMask }
    }
    return $masked
}

# Which values are secrets, and whether HelloID returned one: also in a file without the secrets
function Get-SecretList($Configuration) {
    $list = New-List
    foreach ($pair in (Get-SettingSecretKeys $Configuration)) {
        $group, $key = $pair
        if ($null -ne $group) { $list.Add([ordered]@{ key = "$group.$key"; hasValue = (Test-Filled $Configuration.$group.$key) }) }
        else { $list.Add([ordered]@{ key = $key; hasValue = (Test-Filled $Configuration.$key) }) }
    }
    foreach ($key in (Get-SecretKeys $Configuration)) {
        $list.Add([ordered]@{ key = $key; hasValue = (Test-Filled $Configuration.scriptConfiguration.$key) })
    }
    return , $list
}

# The values of a form with their secrets as "***", as the Export buttons do: any value whose name
# says so (also within groups and lists), the password fields of the form (by a dotted key, "a.b"),
# and the secret entries
function Get-MaskedValues($Values, $Fields) {
    if ($IncludeSecrets -or -not (Test-PlainObject $Values)) { return $Values }
    $copy = Copy-Json $Values
    Hide-SecretEntries $copy -ByName
    foreach ($field in @($Fields)) {
        $key = [string](Get-Value $field 'key')
        if (-not $key -or (Get-Value (Get-Value $field 'templateOptions') 'type') -ne 'password') { continue }
        $parts = $key.Split('.')
        $parent = $copy
        for ($i = 0; $i -lt $parts.Count - 1 -and (Test-PlainObject $parent); $i++) { $parent = Get-Value $parent $parts[$i] }
        $last = $parts[-1]
        if ((Test-PlainObject $parent) -and (Test-Filled (Get-Value $parent $last))) { $parent.$last = $ExportMask }
    }
    return $copy
}

# A notification system with the secrets of its settings as "***"
function Get-MaskedNotificationSystem($System) {
    $settings = Get-Value $System 'systemConfiguration'
    if ($IncludeSecrets -or -not (Test-PlainObject $settings)) { return $System }
    $copy = Copy-Json $System
    $copy.systemConfiguration.data = Get-MaskedValues (Get-Value $settings 'data') (Get-Value $settings 'fields')
    return $copy
}

# A source system with the secrets of its configuration as "***". Its values and form are JSON in a text.
function Get-MaskedSourceSystem($System) {
    $values = try { ConvertFrom-HelloIDJson ([string](Get-Value $System 'scriptConfiguration')) } catch { $null }
    if ($IncludeSecrets -or -not (Test-PlainObject $values)) { return $System }
    $form = try { ConvertFrom-HelloIDJson ([string](Get-Value $System 'scriptConfigurationForm')) } catch { $null }
    $copy = Copy-Json $System
    $copy.scriptConfiguration = ConvertTo-Json -InputObject (Get-MaskedValues $values @($form)) -Depth 100 -Compress
    return $copy
}
#endregion Secrets

#region Parts of an export
# Where a text is found in a configuration, as paths; list items by their name, when they have one
# ("mappingConfiguration.fields[mail]")
function Find-Text($Value, [string] $Text, [string] $Path, [System.Collections.Generic.List[string]] $Found) {
    if ($Value -is [string]) {
        if ($Value.ToLowerInvariant().Contains($Text)) { $Found.Add($Path) }
    }
    elseif ($Value -is [array]) {
        for ($i = 0; $i -lt $Value.Count; $i++) {
            $item = $Value[$i]
            $label = (Get-Value $item 'name') ?? (Get-Value $item 'displayName') ?? $i
            Find-Text $item $Text "$($Path)[$label]" $Found
        }
    }
    elseif (Test-PlainObject $Value) {
        foreach ($property in $Value.PSObject.Properties) {
            Find-Text $property.Value $Text $(if ($Path) { "$Path.$($property.Name)" } else { $property.Name }) $Found
        }
    }
}

# How the system's accounts are named in mappings and scripts
function Get-AccountsReference([string] $SystemId) { "_$($SystemId -replace '-', '')" }

# The tags and agent pools whose agents run the system's on-premises actions, and the agents that
# stands for right now. Not all systems may have this.
function Get-Agents([string] $Id) {
    try {
        $agents = [ordered]@{
            selected = (Invoke-HelloIDApi "/service/agent-repository/api/agents/selected-agents/$Id")
            summary  = (Invoke-HelloIDApi "/service/agent-repository/api/agents/selections/summary/$Id")
        }
        # HelloID answers with all agents, marking the selected ones (a POST, but it only looks them up)
        if ($agents.selected -is [array] -and $agents.selected.Count) {
            $all = Invoke-HelloIDApi '/service/agent-repository/api/agents' -Method POST -Body $agents.selected
            if ($all -is [array]) { $agents.selectedAgents = @($all | Where-Object { (Get-Value $_ 'selected') -eq $true }) }
        }
        return $agents
    }
    catch {
        Write-Verbose "Could not read the agents: $_"
        return [ordered]@{ couldNotRead = $true }
    }
}

# The business rules with an entitlement for the system, in full, with only their entitlements
# for this system
# The rules with an entitlement of the system: only what the import of a target system reads (the ID,
# the name and the entitlements of this system). The rest of a rule is in its own file (-BusinessRules),
# so a change of a rule's condition doesn't change the files of the systems.
function Get-Rules($System, [string] $Id) {
    $overview = Invoke-HelloIDApi "/api/connectors/shared/rules/published/$Id/entitlements-overview?skip=0&take=$Take"
    $rules = New-List
    foreach ($row in (Get-Value $overview 'pageData')) {
        if ($null -eq $row -or -not ($RuleEntitlementFields | Where-Object { (Get-Value $row $_) -eq $true })) { continue }
        $rule = [ordered]@{ ruleId = $row.ruleId; ruleName = $row.ruleName }
        try {
            $read = Invoke-HelloIDApi "/service/rules/api/rules/$(& $escapeId $row.ruleId)" -Cached
            $rule.entitlements = @((Get-Value $read 'entitlements') |
                Where-Object { $null -ne $_ -and (Get-Value $_ 'systemIdentifier') -eq $System.systemId })
        }
        catch {
            Write-Warning "Could not read business rule ""$($row.ruleName)"": $_"
            $rule.couldNotRead = $true
        }
        $rules.Add($rule)
    }
    return , $rules
}

# What sends the notifications (e.g. "Email"), in full; their settings may hold secrets
function Get-NotificationSystems($Notifications) {
    $systems = New-List
    $ids = @($Notifications | ForEach-Object { Get-Value $_ 'notificationSystemId' } | Where-Object { $_ } | Select-Object -Unique)
    foreach ($id in $ids) {
        try {
            $read = Invoke-HelloIDApi "/service/notifications/api/notification/systems/$(& $escapeId $id)" -Cached
            $systems.Add((Get-MaskedNotificationSystem $read))
        }
        catch {
            Write-Warning "Could not read notification system ${id}: $_"
            $systems.Add([ordered]@{ systemId = $id; couldNotRead = $true })
        }
    }
    return , $systems
}

# A notification of a custom event has its ID, which is another one in another environment: the
# name goes along, so the import can find it by name
function Get-CustomEventName($Id) {
    if (-not $Id) { return $null }
    if ($null -eq $script:CustomEventList) {
        $script:CustomEventList = @(try { Get-Rows (Invoke-HelloIDApi "/service/notifications/api/custom-events?take=$Take") }
            catch { Write-Warning "Could not read the custom events: $_" })
    }
    return ($script:CustomEventList | Where-Object { (Get-Value $_ 'customEventId') -eq $Id } | Select-Object -First 1 |
        ForEach-Object { Get-Value $_ 'name' })
}

function Add-CustomEventName($Notification) {
    if (-not (Get-Value $Notification 'customEventId')) { return $Notification }
    $copy = Copy-Json $Notification
    $copy | Add-Member -NotePropertyName customEventName -NotePropertyValue (Get-CustomEventName $Notification.customEventId) -Force
    return $copy
}

# The system's own notifications in full, and those of other systems that use its data (their
# dataReferences name it). Which ones use it is only in the notification itself, so all of them
# are read (once, for all systems).
function Get-Notifications($System) {
    $list = Invoke-HelloIDApi "/service/notifications/api/notifications?skip=0&take=$Take&enabled=false&disabled=false" -Cached
    $own = New-List
    $using = New-List
    foreach ($row in (Get-Value $list 'pageData')) {
        if ($null -eq $row) { continue }
        $isOwn = $row.systemId -eq $System.systemId
        try {
            $notification = Invoke-HelloIDApi "/service/notifications/api/notifications/$(& $escapeId $row.identifier)" -Cached
        }
        catch {
            Write-Warning "Could not read notification ""$($row.name)"": $_"
            $failed = ConvertTo-Ordered $row
            $failed.couldNotRead = $true
            if ($isOwn) { $own.Add($failed) } else { $using.Add($failed) }
            continue
        }
        if ($isOwn) {
            $own.Add((Add-CustomEventName $notification))
            continue
        }
        $references = @((Get-Value $notification 'dataReferences') |
            Where-Object { $null -ne $_ -and (Get-Value $_ 'systemId') -eq $System.systemId })
        if (-not $references.Count) { continue }
        $using.Add([ordered]@{
                identifier     = $notification.identifier
                systemId       = $notification.systemId
                event          = $notification.event
                name           = $notification.name
                enabled        = $notification.enabled
                dataReferences = $references
            })
    }
    # The secrets of their template data as "***", as in the export of notifications: the password
    # fields of their template
    $masked = New-List
    foreach ($notification in $own) {
        if (Get-Value $notification 'couldNotRead') { $masked.Add($notification); continue }
        $template = $null
        $senderId = Get-Value $notification 'notificationSystemId'
        if ($senderId) {
            $detail = try { Invoke-HelloIDApi "/service/notifications/api/notification/systems/$(& $escapeId $senderId)" -Cached }
            catch { $null }
            $templateId = Get-Value $notification 'notificationTemplateId'
            $template = (Get-Value $detail 'notificationTemplates') |
                Where-Object { $null -ne $_ -and (Get-Value $_ 'templateId') -eq $templateId } | Select-Object -First 1
        }
        $copy = ConvertTo-Ordered $notification
        $copy.notificationTemplateData = Get-MaskedValues (Get-Value $notification 'notificationTemplateData') (Get-Value $template 'fields')
        $masked.Add($copy)
    }
    $byName = { [string]$(if ($_ -is [System.Collections.IDictionary]) { $_['name'] } else { Get-Value $_ 'name' }) }
    return [ordered]@{
        notifications                = @($masked | Sort-Object $byName)
        notificationSystems          = (Get-NotificationSystems $own)
        notificationsUsingThisSystem = @($using | Sort-Object $byName)
    }
}

# The other systems that use this one: that depend on it, or name its accounts in a mapping or a
# script. Systems of a type with a configuration of its own are read in full.
function Get-UsedBy($System, $Systems) {
    $text = (Get-AccountsReference $System.systemId).ToLowerInvariant()
    $usedBy = New-List
    foreach ($other in $Systems) {
        if (-not $other.systemId -or $other.systemId -eq $System.systemId) { continue }
        $path = (Get-ConnectorPaths $other.templateIdentifier (& $escapeId $other.systemId)).configuration
        $configuration = $other
        $couldNotRead = $false
        if ($path) {
            try { $configuration = Invoke-HelloIDApi $path -Cached }
            catch {
                Write-Warning "Could not read ""$($other.displayName)"" to see whether it uses this system: $_"
                $couldNotRead = $true
            }
        }
        $dependencies = (Get-Value $configuration 'dependOnSystems') ?? (Get-Value $other 'dependOnSystems')
        $dependsOnThisSystem = [bool](@($dependencies) | Where-Object { $null -ne $_ -and (Get-Value $_ 'systemId') -eq $System.systemId })
        $references = [System.Collections.Generic.List[string]]::new()
        Find-Text $configuration $text '' $references
        if (-not $dependsOnThisSystem -and -not $references.Count -and -not $couldNotRead) { continue }
        $entry = [ordered]@{
            systemId            = $other.systemId
            displayName         = $other.displayName
            templateIdentifier  = $other.templateIdentifier
            dependsOnThisSystem = $dependsOnThisSystem
            references          = $references
        }
        if ($couldNotRead) { $entry.couldNotRead = $true }
        $usedBy.Add($entry)
    }
    return , @($usedBy | Sort-Object { [string]$_['displayName'] })
}

# Everything about one system, as the Export button saves it
function Get-SystemExport($System, $Systems) {
    $id = & $escapeId $System.systemId
    $paths = Get-ConnectorPaths $System.templateIdentifier $id
    $couldNotRead = New-List

    $answers = [ordered]@{}
    foreach ($name in $paths.Keys) {
        try { $answers[$name] = Invoke-HelloIDApi $paths[$name] -Cached:($name -eq 'configuration') }
        catch {
            if ($name -notin $OptionalExports) { throw }
            Write-Warning "Could not read ""$name"" of ""$($System.displayName)"": $_"
            $couldNotRead.Add($name)
        }
    }
    $agents = Get-Agents $id
    try { $notifications = Get-Notifications $System }
    catch {
        Write-Warning "Could not read the notifications: $_"
        $couldNotRead.Add('notifications')
        $notifications = [ordered]@{}
    }
    $rules = Get-Rules $System $id
    $usedBy = Get-UsedBy $System $Systems

    $read = if ($answers.Contains('configuration')) { $answers['configuration'] } else { $System }
    # The systems it depends on, with their names: HelloID only gives their IDs, which mean nothing
    # in another environment
    $configuration = Copy-Json $read
    foreach ($dependency in (Get-Value $configuration 'dependOnSystems')) {
        if ($null -eq $dependency) { continue }
        $name = ($Systems | Where-Object { $_.systemId -eq $dependency.systemId } | Select-Object -First 1).displayName
        if ($null -ne $name) { $dependency | Add-Member -NotePropertyName displayName -NotePropertyValue $name -Force }
    }
    # What the list of systems has about it that the configuration of its type doesn't
    $listEntry = [ordered]@{}
    foreach ($property in $System.PSObject.Properties) {
        if (-not $read.PSObject.Properties[$property.Name]) { $listEntry[$property.Name] = $property.Value }
    }

    $export = [ordered]@{
        exportedFrom       = $script:BaseUrl
        exportedBy         = $ExportedBy
        secretsIncluded    = [bool]$IncludeSecrets
        systemId           = $System.systemId
        displayName        = $System.displayName
        templateIdentifier = $System.templateIdentifier
    }
    $export.configuration = if ($IncludeSecrets) { $configuration } else { Get-MaskedConfiguration $configuration }
    $export.secrets = Get-SecretList $configuration
    if ($listEntry.Count) { $export.listEntry = $listEntry }
    $export.agents = $agents
    foreach ($name in $answers.Keys) {
        if ($name -ne 'configuration') { $export[$name] = $answers[$name] }
    }
    $export.accountsReference = "Person.Accounts.$(Get-AccountsReference $System.systemId)"
    $export.usedBy = $usedBy
    foreach ($name in $notifications.Keys) { $export[$name] = $notifications[$name] }
    if ($couldNotRead.Count) { $export.couldNotRead = $couldNotRead }
    $export.rules = $rules
    return $export
}

#endregion Parts of an export

#region Lists and files
# The rows of a list from HelloID: the list itself, or the rows in it (pageData, ...)
function Get-Rows($Answer) {
    if ($null -eq $Answer) { return }
    if ($Answer -is [array]) { $Answer | Where-Object { $null -ne $_ }; return }
    foreach ($name in 'pageData', 'data', 'items', 'results', 'value') {
        $rows = Get-Value $Answer $name
        if ($rows -is [array]) { $rows | Where-Object { $null -ne $_ }; return }
    }
    $Answer
}

# The first of these properties that has a value
function Get-First($Object, [string[]] $Names) {
    foreach ($name in $Names) {
        $value = Get-Value $Object $name
        if ($null -ne $value -and $value -ne '') { return $value }
    }
    return $null
}

# Does a name match one of the patterns? A pattern with * or ? is a wildcard ([ and ] are plain
# characters), one without is an exact name. Both ignore case and the spaces around the name.
function Test-NameMatch([string] $Name, [string[]] $Patterns) {
    $Name = $Name.Trim()
    foreach ($pattern in $Patterns) {
        $pattern = ([string]$pattern).Trim()
        if ($pattern -match '[*?]') { if ($Name -like ($pattern -replace '([\[\]])', '`$1')) { return $true } }
        elseif ($Name -eq $pattern) { return $true }
    }
    return $false
}

# The items whose name matches; an exact name that matches nothing is a warning
function Select-ByName($Items, [string[]] $Patterns, [scriptblock] $NameOf, [string] $Type) {
    $Items = @($Items)
    foreach ($pattern in $Patterns) {
        if ($pattern -notmatch '[*?]' -and -not ($Items | Where-Object { Test-NameMatch (& $NameOf $_) @($pattern) })) {
            Write-Warning "${Type}: there is none named ""$($pattern.Trim())""."
        }
    }
    $Items | Where-Object { Test-NameMatch (& $NameOf $_) $Patterns } | Sort-Object { [string](& $NameOf $_) }
}

# What every file starts with
function New-ExportHeader([string] $Contents, [switch] $Secrets) {
    $header = [ordered]@{
        exportedFrom = $script:BaseUrl
        exportedBy   = $ExportedBy
        contents     = $Contents
    }
    if ($Secrets) { $header.secretsIncluded = [bool]$IncludeSecrets }
    return $header
}

# Writes the file "<name> - <ID>.json" (without an ID: "<name>.json") in the type's subfolder of
# its part ($script:Part: "Provisioning" or "Service Automation"), over the one of an earlier
# export; returns its path
function Save-Export([string] $Folder, [string] $Name, [string] $Id, $Data) {
    $directory = Join-Path $OutputFolder $script:Part $Folder
    if (-not (Test-Path -LiteralPath $directory)) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }
    $safe = (([string]$Name).Trim() -replace '[\\/:*?"<>|]+', '_').Trim()
    if (-not $safe) { $safe = 'unnamed' }
    $file = Join-Path $directory $(if ($Id) { "$safe - $Id.json" } else { "$safe.json" })
    [System.IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $Data -Depth 100), [System.Text.UTF8Encoding]::new($false))
    return $file
}

# Exports each item to a file of its own; one that fails doesn't stop the others
function Export-Items {
    param([string] $Type, [string] $Folder, $Items, [scriptblock] $NameOf, [scriptblock] $IdOf, [scriptblock] $Build)
    $Items = @($Items | Where-Object { $null -ne $_ })
    if (-not $Items.Count) { Write-Warning "${Type}: nothing to export."; return }
    for ($i = 0; $i -lt $Items.Count; $i++) {
        $item = $Items[$i]
        $name = [string](& $NameOf $item)
        Write-Progress -Activity "Export from $script:BaseUrl" -Status "${Type} $($i + 1)/$($Items.Count): $name" `
            -PercentComplete (100 * $i / $Items.Count)
        try {
            $export = & $Build $item
            $file = Save-Export $Folder $name ([string](& $IdOf $item)) $export
            [PSCustomObject]@{ Type = $Type; Name = $name; File = $file; CouldNotRead = @($export['couldNotRead']) -join ', ' }
        }
        catch {
            $script:Failed++
            Write-Error "Export of ${Type} ""$name"" failed: $_" -ErrorAction Continue
        }
    }
}

# Exports a settings page to its file
function Export-Setting([string] $Type, [string] $Folder, [scriptblock] $Build) {
    Write-Progress -Activity "Export from $script:BaseUrl" -Status $Type
    try {
        $export = & $Build
        $file = Save-Export $Folder $Type '' $export
        [PSCustomObject]@{ Type = $Type; Name = $Type; File = $file; CouldNotRead = @($export['couldNotRead']) -join ', ' }
    }
    catch {
        $script:Failed++
        Write-Error "Export of ${Type} failed: $_" -ErrorAction Continue
    }
}

# Target and source systems by ID, for the names next to the IDs in the files: IDs mean nothing in
# another environment
function Get-SystemList {
    if (-not $script:SystemList) {
        $list = [System.Collections.Generic.List[object]]::new()
        foreach ($path in '/service/provisioning-api/api/target-systems?showReferenceSystems=true',
                          '/service/provisioning-api/api/source-systems') {
            try { foreach ($row in (Get-Rows (Invoke-HelloIDApi $path -Cached))) { $list.Add($row) } }
            catch { Write-Warning "Could not read $path for the names of systems: $_" }
        }
        $script:SystemList = $list
    }
    return , $script:SystemList
}

function Get-SystemName($Id) {
    if (-not $Id) { return $null }
    return ((Get-SystemList) | Where-Object { (Get-Value $_ 'systemId') -eq $Id } | Select-Object -First 1 |
        ForEach-Object { Get-Value $_ 'displayName' })
}

# The systems these IDs are, with their names
function Get-SystemNames($Ids) {
    return , @(@($Ids) | Where-Object { $_ } | Select-Object -Unique | ForEach-Object {
            [ordered]@{ systemId = $_; displayName = (Get-SystemName $_) }
        })
}
#endregion Lists and files

#region Public API
# Service Automation is read through HelloID's public API (https://<Domain>/api/v1, with an API key
# and secret). Only GET: the script can't change anything there.
$ApiUserAgent = 'HelloID-Export-Script/1.0'   # HelloID's firewall refuses some default client names
$ApiAttempts = 4
$ApiRetryDelay = 2                            # seconds, doubled after each attempt
$ApiMaximumDelay = 60
$ApiPageSize = 1000

# The lists: their path, the ID of an item, and whether they come in pages. Applications are only
# read for their names.
$ApiLists = @{
    variable              = @{ Path = '/automation/variables'; Id = 'automationVariableGuid' }
    delegatedForm         = @{ Path = '/delegatedforms'; Id = 'delegatedFormGUID'; Paged = $true }
    delegatedFormCategory = @{ Path = '/delegatedformcategories'; Id = 'delegatedFormCategoryGuid' }
    dynamicForm           = @{ Path = '/forms'; Id = 'formOriginalGUID'; Paged = $true }
    dataSource            = @{ Path = '/datasource/all'; Id = 'dataSourceGUID' }
    product               = @{ Path = '/products'; Id = 'productId'; Paged = $true }
    productCategory       = @{ Path = '/selfservice/categories'; Id = 'selfServiceCategoryGUID' }
    automationTask        = @{ Path = '/automationtasks?includeDisabledTasks=true'; Id = 'automationTaskGuid' }
    group                 = @{ Path = '/groups'; Id = 'groupGuid'; Paged = $true }
    agentPool             = @{ Path = '/agentpools'; Id = 'agentPoolGUID' }
    application           = @{ Path = '/applications'; Id = 'applicationGUID' }
}

$EmptyGuid = '00000000-0000-0000-0000-000000000000'
$script:ApiUnreadable = @()

# The address of the API, and a client that follows no redirects (the header with the API secret
# would go along)
function Connect-PublicApi {
    $uri = $null
    if (-not [uri]::TryCreate($script:BaseUrl, [System.UriKind]::Absolute, [ref]$uri) -or $uri.Scheme -ne 'https' -or
        $uri.UserInfo -or $uri.PathAndQuery -ne '/' -or $uri.Fragment) {
        throw '-Domain must be only the name of the HelloID environment, e.g. customer.helloid.com.'
    }
    if (-not $ApiCredential.UserName -or -not $ApiCredential.Password.Length) {
        throw '-ApiCredential needs the API key as its user name and the API secret as its password.'
    }
    $script:ApiBase = $uri.GetLeftPart([System.UriPartial]::Authority) + '/api/v1'
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $handler.UseCookies = $false
    $handler.AutomaticDecompression = [System.Net.DecompressionMethods]::All
    $script:ApiClient = [System.Net.Http.HttpClient]::new($handler, $true)
}

# One GET: its status, text and how long HelloID asks to wait. The header is made per request, so
# the secret isn't kept as text.
function Send-ApiGet([string] $Url) {
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Get, $Url)
    $response = $null
    try {
        $secret = [System.Net.NetworkCredential]::new('', $ApiCredential.Password).Password
        $request.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Basic',
            [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes("$($ApiCredential.UserName):$secret")))
        [void]$request.Headers.TryAddWithoutValidation('User-Agent', $ApiUserAgent)
        [void]$request.Headers.TryAddWithoutValidation('Accept', 'application/json')
        $response = $script:ApiClient.SendAsync($request).GetAwaiter().GetResult()
        $retryAfter = $response.Headers.RetryAfter
        $wait = if ($null -ne $retryAfter.Delta) { $retryAfter.Delta.TotalSeconds }
            elseif ($null -ne $retryAfter.Date) { ($retryAfter.Date - [DateTimeOffset]::UtcNow).TotalSeconds }
            else { $null }
        return [PSCustomObject]@{
            Status  = [int]$response.StatusCode
            Content = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            Wait    = $wait
            Error   = $null
        }
    }
    catch {
        # (the cause in words: no connection, an invalid certificate, a timeout)
        return [PSCustomObject]@{ Status = 0; Content = $null; Wait = $null; Error = $_.Exception.GetBaseException().Message }
    }
    finally {
        if ($response) { $response.Dispose() }
        $request.Dispose()
    }
}

# A GET of the API; the answer as an object. Tried again some times when HelloID is too busy
# (429), fails (5xx) or can't be reached.
function Invoke-PublicApi([Parameter(Mandatory)] [string] $Path) {
    for ($attempt = 1; ; $attempt++) {
        $response = Send-ApiGet "$script:ApiBase$Path"
        $temporary = $response.Status -eq 0 -or $response.Status -eq 429 -or $response.Status -ge 500
        if (-not $temporary -or $attempt -ge $ApiAttempts) { break }
        $delay = [Math]::Min([Math]::Max(0, ($response.Wait ?? ($ApiRetryDelay * [Math]::Pow(2, $attempt - 1)))), $ApiMaximumDelay)
        Write-Verbose "HelloID answered $($response.Status) for GET $Path; trying again in $delay seconds"
        Start-Sleep -Milliseconds ([int](1000 * $delay))
    }
    $status = $response.Status
    if ($status -eq 0) { throw "GET $Path failed: $($response.Error)" }
    if ($status -eq 401) { throw "HelloID answered 401 for GET ${Path}: it doesn't accept the API key and secret." }
    if ($status -eq 403) { throw "HelloID answered 403 for GET ${Path}: the API key may not read this, or a firewall refused it." }
    if ($status -ge 300 -and $status -lt 400) { throw "HelloID answered $status for GET ${Path}: a redirect, which is not followed. Is -Domain right?" }
    if ($status -lt 200 -or $status -ge 300) { throw "HelloID answered $status for GET $Path" }
    # (Not the parser's own message: it can have a part of the answer in it)
    try { $answer = ConvertFrom-HelloIDJson $response.Content } catch { throw "The answer for GET $Path isn't JSON." }
    return , $answer
}

# One item. HelloID answers 200 with null for an ID it doesn't know.
function Get-ApiItem([string] $Path) {
    $item = Invoke-PublicApi $Path
    if (-not (Test-PlainObject $item)) { throw "HelloID has nothing for GET $Path." }
    return $item
}

# All items of a list, read once. Some lists ignore "take", and what HelloID gives at most in one
# go isn't known: so pages are read until the total is there, or (lists without a total) until a
# page has nothing new.
function Get-ApiList([string] $Type) {
    if ($script:Cache.ContainsKey("api:$Type")) { return , $script:Cache["api:$Type"] }
    $list = $ApiLists[$Type]
    $found = [System.Collections.Generic.List[object]]::new()
    if (-not $list.Paged) {
        $answer = Invoke-PublicApi $list.Path
        if ($answer -isnot [array]) { throw "The answer for GET $($list.Path) isn't a list." }
        foreach ($row in $answer) { if ($null -ne $row) { $found.Add($row) } }
    }
    else {
        $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $skip = 0
        while ($true) {
            $answer = Invoke-PublicApi "$($list.Path)?skip=$skip&take=$ApiPageSize"
            $total = $null
            $rows = $answer
            if ($answer -isnot [array]) {
                $total = Get-Value $answer 'total'
                $rows = Get-Value $answer 'data'
            }
            if ($rows -isnot [array]) { throw "The answer for GET $($list.Path) isn't a list." }
            $new = 0
            foreach ($row in $rows) {
                if ($null -ne $row -and $seen.Add([string](Get-Value $row $list.Id))) { $found.Add($row); $new++ }
            }
            $skip += $rows.Count
            if (-not $new -or ($null -ne $total -and $found.Count -ge $total)) { break }
        }
        if ($null -ne $total -and $found.Count -lt $total) {
            $script:Failed++
            Write-Error "GET $($list.Path) gave $($found.Count) of $total items; the export goes on with those." -ErrorAction Continue
        }
    }
    $script:Cache["api:$Type"] = $found.ToArray()
    return , $script:Cache["api:$Type"]
}

# The name of an item; a name per language: the English one, or else the first there is
function Get-ApiName($Item) {
    $name = Get-Value $Item 'name'
    if (-not (Test-PlainObject $name)) { return [string]$name }
    $english = Get-Value $name 'en'
    if (Test-Filled $english) { return $english }
    return [string]($name.PSObject.Properties | Where-Object { Test-Filled $_.Value } | Select-Object -First 1).Value
}

# What an item refers to, with its name: IDs are other ones in another environment. Without a name
# when it isn't there (any more). -Name: when HelloID gave it already.
function Add-ApiReference($Parts, [string] $Type, $Id, [string] $Name) {
    if (-not $Id -or $Id -eq $EmptyGuid) { return }
    $reference = [ordered]@{ type = $Type; id = $Id; name = $null }
    if ($Name) { $reference.name = $Name }
    elseif ($ApiLists.ContainsKey($Type)) {
        $list = @()
        if ($script:ApiUnreadable -notcontains $Type) {
            try { $list = Get-ApiList $Type }
            catch {
                Write-Warning "Could not read the names of the items of type ${Type}: $_"
                $script:ApiUnreadable += $Type
            }
        }
        if ($script:ApiUnreadable -contains $Type -and $Parts.couldNotRead -notcontains "names ($Type)") { $Parts.couldNotRead.Add("names ($Type)") }
        # (A product has the ID of a version of its form; the one that stays is formOriginalGUID)
        $match = $list | Where-Object {
            (Get-Value $_ $ApiLists[$Type].Id) -eq $Id -or ($Type -eq 'dynamicForm' -and (Get-Value $_ 'dynamicFormGUID') -eq $Id)
        } | Select-Object -First 1
        if ($match) {
            $reference.name = Get-ApiName $match
            if ($Type -eq 'dynamicForm') {
                $reference.id = Get-Value $match 'formOriginalGUID'
                $reference.dynamicFormGUID = Get-Value $match 'dynamicFormGUID'
            }
            if ($Type -eq 'product') { $reference.code = Get-Value $match 'code' }
        }
    }
    if (-not ($Parts.references | Where-Object { $_.type -eq $reference.type -and $_.id -eq $reference.id })) { $Parts.references.Add($reference) }
}

# Finds the secrets in a copy of an item, and unless -IncludeSecrets writes them as "***":
# - the values of a variable that is marked as a secret, or (it may not be) has a name that says so
# - a text, or the texts of a list, whose name says so (not in dynamic forms: there it is the form)
# - the fixed input of a data source whose name says so, and the default of a password field
function Hide-ApiSecrets($Value, [string] $Path, $Found, [switch] $Form) {
    if ($Value -is [array]) {
        for ($i = 0; $i -lt $Value.Count; $i++) { Hide-ApiSecrets $Value[$i] "$Path[$(Get-ApiLabel $Path $Value[$i] $i)]" $Found -Form:$Form }
        return
    }
    if (-not (Test-PlainObject $Value)) { return }
    $isEntry = (Test-SecretEntry $Value) -or (-not $Form -and [string](Get-Value $Value 'name') -match $SecretName)
    $isInput = [string](Get-Value $Value 'key') -match $SecretName
    $isPassword = (Get-Value $Value 'type') -eq 'password' -or (Get-Value (Get-Value $Value 'templateOptions') 'type') -eq 'password'
    foreach ($property in $Value.PSObject.Properties) {
        $name = $property.Name
        $at = if ($Path) { "$Path.$name" } else { $name }
        $saysSo = -not $Form -and $name -match $SecretName
        $isTextList = $saysSo -and (Test-TextList $property.Value)
        $isSecret = ($isEntry -and $name -match $SecretEntryValue) -or ($isInput -and $name -eq 'predefinedValue') -or
            ($isPassword -and $name -eq 'defaultValue') -or ($saysSo -and $property.Value -is [string]) -or $isTextList
        if (-not $isSecret) { Hide-ApiSecrets $property.Value $at $Found -Form:$Form; continue }
        $hasValue = $null -ne $property.Value -and -not ($property.Value -is [string] -and $property.Value -eq '')
        $Found.Add([ordered]@{ key = $at; hasValue = $hasValue })
        if (-not $hasValue -or $IncludeSecrets) { continue }
        $property.Value = if ($isTextList) { @($property.Value | ForEach-Object { $ExportMask }) } else { $ExportMask }
    }
}

# How a list item is named in a path: the items of other lists may have anything as their name
function Get-ApiLabel([string] $Path, $Item, [int] $Index) {
    if ($Path -match '(^|\.)variables$') { return (Get-Value $Item 'name') ?? $Index }
    return $Index
}

# Lines that look like they have a secret in them. Scripts are free text: these are only
# reported, by their line numbers, never with what they say.
$InlineSecret = @(
    '(?i)(secret|passw|pwd|token|api[-_]?key|private[-_]?key|credential)[\w.\-''"\]]*\s*[:=]\s*(\[\w+\]\s*)?["''](?!\s*(\$|\{\{|["'']|\*\*\*["'']|(?![^"'']*[?&#;][\w-]*(secret|passw|pwd|token|key|sig|signature|code|credential)[\w-]*=)https?://[^\s@"'']*["'']))[^"'']{3,}["'']'
    '(?i)(client_secret|passw(or)?d|pwd|api[-_]?key|token)=(?![$"''{%\s])[^\s;&"'']{4,}'
    '(?i)ConvertTo-SecureString\s+(-String\s+)?["''](?![$"''])'
    '(?i)\b(Basic|Bearer)\s+[a-z0-9+/_.=-]{16,}'
    'eyJ[\w-]{10,}\.[\w-]{10,}\.'
    '-----BEGIN [A-Z ]*PRIVATE KEY-----'
) -join '|'
function Find-InlineSecrets($Value, [string] $Path, $Found) {
    if ($Value -is [string]) {
        $lines = @($Value -split '\r\n|\n|\r')
        $hits = @(for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -match $InlineSecret) { $i + 1 } })
        if ($hits.Count) { $Found.Add([ordered]@{ field = $Path; lines = $hits }) }
    }
    elseif ($Value -is [array]) {
        for ($i = 0; $i -lt $Value.Count; $i++) { Find-InlineSecrets $Value[$i] "$Path[$(Get-ApiLabel $Path $Value[$i] $i)]" $Found }
    }
    elseif (Test-PlainObject $Value) {
        foreach ($property in $Value.PSObject.Properties) {
            Find-InlineSecrets $property.Value $(if ($Path) { "$Path.$($property.Name)" } else { $property.Name }) $Found
        }
    }
}

# Secret texts in scripts, found and masked as the MCP server does it (helloid-mcp/src/serviceautomation/
# secrets.ts, keep them the same): a quoted text after a name that says it is a secret ($password = "...",
# -Token '...', "apiKey": "..."), on the same line; the text of ConvertTo-SecureString; and what follows
# Basic or Bearer. Not: an empty text, only a variable, a {{placeholder}} of HelloID, or a URL without a
# user or password in it and without a secret in its query.
$ScriptSecretPatterns = @(
    [regex]::new('((?:\$(?:\w+:)?|[-."''])?\b[\w-]*(?:secret|passw|pwd|token|api[-_]?key|private[-_]?key|credential)[\w-]*["'']?' +
        '(?:[ \t]*[=:][ \t]*|[ \t]+)(?:\[[\w.]+\][ \t]*)?(?:ConvertTo-SecureString[ \t]+(?:-String[ \t]+)?)?)' +
        '(?:"((?:[^"\r\n\x60]|\x60.|"")*)"|''((?:[^''\r\n]|'''')*)'')', 'IgnoreCase, ECMAScript')
    [regex]::new('(ConvertTo-SecureString[ \t]+(?:-String[ \t]+)?)(?:"([^"\r\n]*)"|''([^''\r\n]*)'')', 'IgnoreCase, ECMAScript')
    [regex]::new('((?:Basic|Bearer)\s+)([A-Za-z0-9+/=_.-]{16,}|\*{3})', 'ECMAScript')
)
function Test-PlainScriptText([string] $Text) {
    $Text.Trim() -eq '' -or $Text -cmatch '^\$[\w:.()[\]{}$]+$' -or $Text -match '^\{\{.*\}\}$' -or
        ($Text -match '^https?://[^\s@]*$' -and $Text -notmatch '[?&#;][\w-]*(secret|passw|pwd|token|key|sig|signature|code|credential)[\w-]*=')
}
# Where the secret texts of a script are: start and end, in order
function Get-ScriptSecrets([string] $Script) {
    $found = New-List
    foreach ($pattern in $ScriptSecretPatterns) {
        foreach ($match in $pattern.Matches($Script)) {
            $group = if ($match.Groups[2].Success) { $match.Groups[2] } else { $match.Groups[3] }
            $start = $group.Index
            $end = $start + $group.Length
            if (Test-PlainScriptText $group.Value) { continue }
            if ($found | Where-Object { $start -lt $_.End -and $end -gt $_.Start }) { continue }
            $found.Add([PSCustomObject]@{ Start = $start; End = $end })
        }
    }
    return , @($found | Sort-Object Start)
}
# The keys that hold a script, and the variable of a task with its script
function Test-ScriptKey($Parent, [string] $Key) {
    $Key -match '^(script|powerShellScript)$' -or ($Key -eq 'value' -and [string](Get-Value $Parent 'name') -eq 'powerShellScript')
}
# Writes the secret texts in the scripts of a copy of an item as "***"; adds { field, lines } to $Found
function Hide-ScriptSecrets($Value, [string] $Path, $Found) {
    if ($Value -is [array]) {
        for ($i = 0; $i -lt $Value.Count; $i++) { Hide-ScriptSecrets $Value[$i] "$Path[$(Get-ApiLabel $Path $Value[$i] $i)]" $Found }
        return
    }
    if (-not (Test-PlainObject $Value)) { return }
    foreach ($property in $Value.PSObject.Properties) {
        $at = if ($Path) { "$Path.$($property.Name)" } else { $property.Name }
        if (-not ($property.Value -is [string] -and (Test-ScriptKey $Value $property.Name))) { Hide-ScriptSecrets $property.Value $at $Found; continue }
        $script = $property.Value
        $secrets = Get-ScriptSecrets $script
        if (-not $secrets.Count) { continue }
        $Found.Add([ordered]@{ field = $at; lines = @($secrets | ForEach-Object { $script.Substring(0, $_.Start).Split("`n").Count } | Select-Object -Unique) })
        $text = [System.Text.StringBuilder]::new()
        $from = 0
        foreach ($secret in $secrets) {
            [void]$text.Append($script.Substring($from, $secret.Start - $from)).Append($ExportMask)
            $from = $secret.End
        }
        $property.Value = $text.Append($script.Substring($from)).ToString()
    }
}

# The file of an item. "source" says the item is as the public API has it, which differs from the
# admin pages. -Refer adds what it refers to; -LeftOut are properties about persons.
function New-ApiExport([string] $Type, $Item, [scriptblock] $Refer, [string[]] $LeftOut, [string[]] $Notes) {
    $parts = [PSCustomObject]@{
        references   = [System.Collections.Generic.List[object]]::new()
        couldNotRead = [System.Collections.Generic.List[string]]::new()
    }
    $copy = Copy-Json $Item
    foreach ($property in $LeftOut) { $copy.PSObject.Properties.Remove($property) }
    if ($Refer) { & $Refer $copy $parts }
    $secrets = New-List
    Hide-ApiSecrets $copy '' $secrets -Form:($Type -eq 'dynamicForm')
    $possible = New-List
    Find-InlineSecrets $copy '' $possible
    $masked = New-List
    if (-not $IncludeSecrets) { Hide-ScriptSecrets $copy '' $masked }
    # (possibleSecrets: the lines of both; masked or not, the warning says)
    foreach ($entry in $masked) {
        $same = $possible | Where-Object { $_.field -eq $entry.field } | Select-Object -First 1
        if ($same) { $same.lines = @(@($same.lines) + @($entry.lines) | Sort-Object -Unique) } else { $possible.Add($entry) }
    }

    $export = New-ExportHeader $Type -Secrets
    $export.source = 'publicApi'
    $export.id = Get-Value $copy $ApiLists[$Type].Id
    $export.name = Get-ApiName $copy
    $export[$Type] = $copy
    $export.references = $parts.references
    $export.secrets = $secrets
    if ($possible.Count) {
        $export.possibleSecrets = $possible
        $describe = { param($list) ($list | ForEach-Object { "$($_.field) line $($_.lines -join ', ')" }) -join '; ' }
        if ($masked.Count) {
            Write-Warning "$Type ""$($export.name)"" has a secret in plain text in a script, written as ""$ExportMask"" (use a secret variable instead): $(& $describe $masked)"
        }
        $asItIs = @(foreach ($entry in $possible) {
            $done = @(($masked | Where-Object { $_.field -eq $entry.field }).lines)
            $left = @($entry.lines | Where-Object { $_ -notin $done })
            if ($left.Count) { [ordered]@{ field = $entry.field; lines = $left } }
        })
        if ($asItIs.Count) {
            Write-Warning "$Type ""$($export.name)"" may have a secret in its text, which is in the file as it is: $(& $describe $asItIs)"
        }
    }
    if ($LeftOut) { $export.leftOut = $LeftOut }
    if ($Notes) { $export.notes = $Notes }
    if ($parts.couldNotRead.Count) { $export.couldNotRead = $parts.couldNotRead }
    return $export
}

# Exports the items of a list whose name matches, each to a file of its own
function Export-ApiItems([string] $Type, [string] $Label, [string] $Plural, [string] $Folder, [string[]] $Patterns, [scriptblock] $Build) {
    $rows = @((Get-ApiList $Type) | Where-Object { (Get-Value $_ 'isDeleted') -ne $true })
    $nameOfRow = { param($r) Get-ApiName $r }
    $listId = $ApiLists[$Type].Id
    Export-Items $Label $Folder (Select-ByName $rows $Patterns $nameOfRow $Plural) $nameOfRow { param($r) Get-Value $r $listId } $Build
}
#endregion Public API

#region Types
# <name> - <system ID>.json, like the Export button (without the date, and of the rules only what its import reads)
function Export-TargetSystems([string[]] $Patterns) {
    # (A function's list in parentheses: piped item by item)
    $systems = @((Invoke-HelloIDApi '/service/provisioning-api/api/target-systems?showReferenceSystems=true' -Cached) |
        Where-Object { $_ -and $_.systemId -and $_.displayName -is [string] })
    Export-Items 'Target system' 'TargetSystems' (Select-ByName $systems $Patterns { param($s) $s.displayName } 'Target systems') `
        { param($s) $s.displayName } { param($s) $s.systemId } { param($s) Get-SystemExport $s $systems }
}

# As the Export button of a source system: the system, its template (without the README, with its
# catalog ID) and its agents
function Export-SourceSystems([string[]] $Patterns) {
    $systems = @(Get-Rows (Invoke-HelloIDApi '/service/provisioning-api/api/source-systems' -Cached))
    $build = {
        param($row)
        $read = Copy-Json (Invoke-HelloIDApi "/service/provisioning-api/api/source-systems/$(& $escapeId $row.systemId)")
        $meta = Get-Value $read 'repositoryMetaData'
        $template = $null
        if (Test-PlainObject $meta) {
            if ($null -eq $script:SourceCatalog) {
                # (an empty list when it can't be read: tried once)
                $script:SourceCatalog = @(try { Get-Rows (Invoke-HelloIDApi "/service/provisioning-api/api/systems-catalog/source?take=$Take") }
                    catch { Write-Warning "Could not read the catalog of source templates: $_" })
            }
            $template = ConvertTo-Ordered $meta
            $template.Remove('readmeHtml')
            $template.repositoryId = ($script:SourceCatalog | Where-Object { (Get-Value $_ 'name') -eq $meta.name } | Select-Object -First 1 |
                ForEach-Object { Get-Value $_ 'id' })
        }
        $read | Add-Member -NotePropertyName repositoryMetaData -NotePropertyValue $template -Force
        $export = New-ExportHeader 'sourceSystem' -Secrets
        $export.systemId = $read.systemId
        $export.displayName = $read.displayName
        $export.system = Get-MaskedSourceSystem $read
        $export.agents = Get-Agents (& $escapeId $read.systemId)
        $export
    }
    Export-Items 'Source system' 'SourceSystems' (Select-ByName $systems $Patterns { param($s) $s.displayName } 'Source systems') `
        { param($s) $s.displayName } { param($s) $s.systemId } $build
}

# Each business rule in full, published or draft, with the names of the systems of its entitlements
function Export-BusinessRules([string[]] $Patterns) {
    $overview = Invoke-HelloIDApi '/service/rules/api/rules/overview' -Method POST `
        -Body ([ordered]@{ search = ''; skip = 0; take = $Take; published = $true; draft = $true })
    $nameOf = { param($r) Get-First $r 'name', 'ruleName', 'displayName' }
    $idOf = { param($r) Get-First $r 'ruleId', 'identifier', 'id' }
    $build = {
        param($row)
        $rule = Invoke-HelloIDApi "/service/rules/api/rules/$(& $escapeId (& $idOf $row))"
        $export = New-ExportHeader 'businessRule'
        $export.ruleId = & $idOf $row
        $export.name = & $nameOf $row
        $export.rule = $rule
        $export.systems = Get-SystemNames @((Get-Value $rule 'entitlements') | ForEach-Object { Get-Value $_ 'systemIdentifier' })
        $export
    }
    Export-Items 'Business rule' 'BusinessRules' (Select-ByName @(Get-Rows $overview) $Patterns $nameOf 'Business rules') `
        $nameOf $idOf $build
}

# Each toxic policy, with the entitlements it names (by their IDs in this environment, so with
# their names and systems)
function Export-ToxicPolicies([string[]] $Patterns) {
    $policies = @(Get-Rows (Invoke-HelloIDApi "/service/rules/api/toxic-combinations?take=$Take"))
    $build = {
        param($policy)
        $export = New-ExportHeader 'toxicPolicy'
        $export.toxicCombinationId = Get-Value $policy 'toxicCombinationId'
        $export.name = Get-Value $policy 'name'
        $export.policy = $policy
        $ids = @('inputObjectIds', 'outputObjectIds' | ForEach-Object { (Get-Value $policy $_) | Where-Object { $_ } } | Select-Object -Unique)
        if ($ids.Count) {
            $query = ($ids | ForEach-Object { "entitlementIds=$(& $escapeId $_)" }) -join '&'
            try {
                $export.entitlements = @(Get-Rows (Invoke-HelloIDApi "/service/rules/api/toxic-combinations/entitlements/by-ids?$query"))
                $export.systems = Get-SystemNames @($export.entitlements | ForEach-Object { Get-Value $_ 'systemIdentifier' })
            }
            catch {
                Write-Warning "Could not read the entitlements of toxic policy ""$($export.name)"": $_"
                $export.couldNotRead = @('entitlements')
            }
        }
        $export
    }
    Export-Items 'Toxic policy' 'ToxicPolicies' (Select-ByName $policies $Patterns { param($p) $p.name } 'Toxic policies') `
        { param($p) $p.name } { param($p) $p.toxicCombinationId } $build
}

# Each custom event of the notifications, with the name of its system
function Export-CustomEvents([string[]] $Patterns) {
    $events = @(Get-Rows (Invoke-HelloIDApi "/service/notifications/api/custom-events?take=$Take"))
    $build = {
        param($customEvent)
        $export = New-ExportHeader 'customEvent'
        $export.customEventId = Get-Value $customEvent 'customEventId'
        $export.name = Get-Value $customEvent 'name'
        $export.systemName = Get-SystemName (Get-Value $customEvent 'systemId')
        $export.customEvent = $customEvent
        $export
    }
    Export-Items 'Custom event' 'CustomEvents' (Select-ByName $events $Patterns { param($e) $e.name } 'Custom events') `
        { param($e) $e.name } { param($e) $e.customEventId } $build
}

# As the Export button of a notification: in full, with the names of what it refers to, and the
# secrets of its template data as "***". One notification per file.
function Export-NotificationConfigurations([string[]] $Patterns) {
    $list = Invoke-HelloIDApi "/service/notifications/api/notifications?skip=0&take=$Take&enabled=false&disabled=false" -Cached
    $senders = @(Get-Rows (Invoke-HelloIDApi '/service/notifications/api/notification/systems' -Cached))
    $build = {
        param($row)
        $read = Copy-Json (Invoke-HelloIDApi "/service/notifications/api/notifications/$(& $escapeId $row.identifier)" -Cached)
        $notificationSystem = $senders | Where-Object { (Get-Value $_ 'systemId') -eq $read.notificationSystemId } | Select-Object -First 1
        $template = $null
        if ($read.notificationSystemId) {
            $detail = try { Invoke-HelloIDApi "/service/notifications/api/notification/systems/$(& $escapeId $read.notificationSystemId)" -Cached }
            catch { $null }
            $template = (Get-Value $detail 'notificationTemplates') |
                Where-Object { $null -ne $_ -and (Get-Value $_ 'templateId') -eq $read.notificationTemplateId } | Select-Object -First 1
        }
        $notification = ConvertTo-Ordered $read
        $notification.notificationTemplateData = Get-MaskedValues (Get-Value $read 'notificationTemplateData') (Get-Value $template 'fields')
        $notification.dataReferences = @((Get-Value $read 'dataReferences') | Where-Object { $null -ne $_ } | ForEach-Object {
                $reference = ConvertTo-Ordered $_
                $reference.displayName = Get-SystemName $reference['systemId']
                $reference
            })
        $notification.systemName = Get-SystemName $read.systemId
        $notification.notificationSystemName = Get-Value $notificationSystem 'displayName'
        $notification.notificationSystemBuiltin = (Get-Value $notificationSystem 'isBuiltin') -eq $true
        $notification.notificationTemplateName = Get-Value $template 'displayName'
        if (Get-Value $read 'customEventId') { $notification.customEventName = Get-CustomEventName $read.customEventId }
        $export = New-ExportHeader 'notifications' -Secrets
        $export.notifications = @($notification)
        $export
    }
    Export-Items 'Notification' 'NotificationConfigurations' `
        (Select-ByName @(Get-Rows $list) $Patterns { param($n) $n.name } 'Notification configurations') `
        { param($n) $n.name } { param($n) $n.identifier } $build
}

# As the Export button of a notification system: the system, secrets as "***", and its agents
function Export-NotificationSystems([string[]] $Patterns) {
    $systems = @(Get-Rows (Invoke-HelloIDApi '/service/notifications/api/notification/systems' -Cached))
    $build = {
        param($row)
        $read = Invoke-HelloIDApi "/service/notifications/api/notification/systems/$(& $escapeId $row.systemId)" -Cached
        $export = New-ExportHeader 'notificationSystem' -Secrets
        $export.systemId = $read.systemId
        $export.displayName = $read.displayName
        $export.system = Get-MaskedNotificationSystem $read
        $export.agents = Get-Agents (& $escapeId $read.systemId)
        $export
    }
    Export-Items 'Notification system' 'NotificationSystems' `
        (Select-ByName $systems $Patterns { param($s) $s.displayName } 'Notification systems') `
        { param($s) $s.displayName } { param($s) $s.systemId } $build
}

# Each schedule of the snapshots, with the names of the systems of its tasks. HelloID gives the
# hours in the time zone that is asked for: this computer's.
function Export-Schedules([string[]] $Patterns) {
    $zone = [TimeZoneInfo]::Local
    $iana = $null
    if ($zone.HasIanaId) { $iana = $zone.Id }
    elseif (-not [TimeZoneInfo]::TryConvertWindowsIdToIanaId($zone.Id, [ref]$iana)) { $iana = 'UTC' }
    $schedules = @(Get-Rows (Invoke-HelloIDApi "/service/scheduler/api/schedule?timeZone=$(& $escapeId $iana)"))
    $build = {
        param($schedule)
        $export = New-ExportHeader 'schedule'
        $export.scheduleId = Get-Value $schedule 'scheduleId'
        $export.name = Get-Value $schedule 'name'
        $export.timeZone = $iana
        $export.schedule = $schedule
        $export.systems = Get-SystemNames @((Get-Value $schedule 'tasks') | ForEach-Object { Get-Value $_ 'systemId' })
        $export
    }
    Export-Items 'Schedule' 'Schedules' (Select-ByName $schedules $Patterns { param($s) $s.name } 'Schedules') `
        { param($s) $s.name } { param($s) $s.scheduleId } $build
}

# Source > Configuration: primary contract, primary manager and display name, and the custom fields
function Export-SourceConfiguration {
    Export-Setting 'Source configuration' 'SourceConfiguration' {
        $export = New-ExportHeader 'sourceConfiguration'
        $export.calculatedLayers = Invoke-HelloIDApi '/service/provisioning-integration/api/calculatedlayers/config'
        $export.customFields = Invoke-HelloIDApi '/service/provisioning-integration/api/customfields'
        $export
    }
}

# Source > Aggregation: the settings of the automatic aggregation and the suggestions
function Export-AggregationConfiguration {
    Export-Setting 'Aggregation configuration' 'AggregationConfiguration' {
        $export = New-ExportHeader 'aggregationConfiguration'
        $export.configuration = Invoke-HelloIDApi '/service/provisioning-pipeline/api/aggregation/automatic/configuration'
        $export
    }
}

# The person lifecycle: how many days before each event
function Export-PersonLifecycle {
    Export-Setting 'Person lifecycle' 'PersonLifecycle' {
        $export = New-ExportHeader 'personLifecycle'
        $export.configuration = Invoke-HelloIDApi '/service/provisioning-pipeline/api/person-lifecycle'
        $export
    }
}

# The persons that are excluded from provisioning. This is personal data.
function Export-ExcludedPersons {
    Export-Setting 'Excluded persons' 'ExcludedPersons' {
        $export = New-ExportHeader 'excludedPersons'
        $export.persons = @(Get-Rows (Invoke-HelloIDApi (
            "/service/provisioning-integration/api/vault/latest/persons?skip=0&take=$Take&search=&includedOnly=false&excludedOnly=true")))
        $export
    }
}

# Reconciliation: its schedule, the automatic actions per system, and the exclusions
function Export-ReconciliationConfiguration {
    Export-Setting 'Reconciliation configuration' 'ReconciliationConfiguration' {
        $export = New-ExportHeader 'reconciliationConfiguration'
        $export.schedule = Invoke-HelloIDApi '/service/scheduler/api/schedule/reconciliation/configuration'
        $export.systemConfiguration = Invoke-HelloIDApi '/service/reconciliation/api/report/system-configuration'
        $export.exclusions = Invoke-HelloIDApi '/service/reconciliation/api/exclusions?forBulkActions=false' -Method POST `
            -Body ([ordered]@{ search = ''; filters = @(); skip = 0; take = $Take })
        $export.systems = Get-SystemNames @(
            @((Get-Value $export.schedule 'selectedSystems') | Where-Object { $_ }) +
            @(Get-Rows $export.systemConfiguration | ForEach-Object { Get-Value $_ 'systemId' }))
        $export
    }
}
#endregion Types

#region Service Automation types
# Each variable of the library: HelloID's own and those that were made
function Export-Variables([string[]] $Patterns) {
    Export-ApiItems 'variable' 'Variable' 'Variables' 'Variables' $Patterns { param($row) New-ApiExport 'variable' $row }
}

# Each delegated form in full: the list doesn't have its task (script). Its form is named by
# formOriginalGUID, which stays the same over the versions of the form.
function Export-DelegatedForms([string[]] $Patterns) {
    $refer = {
        param($read, $parts)
        Add-ApiReference $parts 'dynamicForm' (Get-Value $read 'dynamicFormGUID')
        foreach ($group in (Get-Value $read 'accessGroups')) { Add-ApiReference $parts 'group' (Get-Value $group 'groupGUID') (Get-Value $group 'name') }
        foreach ($id in (Get-Value $read 'categoryGuids')) { Add-ApiReference $parts 'delegatedFormCategory' $id }
        Add-ApiReference $parts 'agentPool' (Get-Value (Get-Value $read 'task') 'agentPoolId')
    }
    Export-ApiItems 'delegatedForm' 'Delegated form' 'Delegated forms' 'DelegatedForms' $Patterns {
        param($row)
        New-ApiExport 'delegatedForm' (Get-ApiItem "/delegatedforms/$(& $escapeId $row.delegatedFormGUID)") $refer
    }
}

function Export-DelegatedFormCategories([string[]] $Patterns) {
    Export-ApiItems 'delegatedFormCategory' 'Delegated form category' 'Delegated form categories' 'DelegatedFormCategories' $Patterns {
        param($row) New-ApiExport 'delegatedFormCategory' $row
    }
}

# Each dynamic form, with its fields (not in the list) and the names of the data sources they use
function Export-DynamicForms([string[]] $Patterns) {
    $refer = {
        param($read, $parts)
        $known = @(try { (Get-ApiList 'dataSource') | ForEach-Object { Get-Value $_ 'dataSourceGUID' } } catch { })
        # The property of a data source in a form is only known by examples: so also any other text
        # that is the ID of a data source
        $find = {
            param($value, $name)
            if ($value -is [string]) {
                if ($name -match '^datasource(guid|id)$' -or $value -in $known) { Add-ApiReference $parts 'dataSource' $value }
            }
            elseif ($value -is [array]) { foreach ($entry in $value) { & $find $entry $name } }
            elseif (Test-PlainObject $value) { foreach ($property in $value.PSObject.Properties) { & $find $property.Value $property.Name } }
        }
        & $find (Get-Value $read 'formSchema') ''
    }
    Export-ApiItems 'dynamicForm' 'Dynamic form' 'Dynamic forms' 'DynamicForms' $Patterns {
        param($row)
        New-ApiExport 'dynamicForm' (Get-ApiItem "/forms/$(& $escapeId $row.formOriginalGUID)") $refer
    }
}

# Each data source; the list has them in full, with their scripts. Those of type 1 are HelloID's own.
function Export-DataSources([string[]] $Patterns) {
    $refer = { param($read, $parts) Add-ApiReference $parts 'agentPool' (Get-First $read 'agentPoolGUID', 'agentPoolId') }
    Export-ApiItems 'dataSource' 'Data source' 'Data sources' 'DataSources' $Patterns {
        param($row)
        $notes = if ((Get-Value $row 'type') -eq 1) { 'Built in: every environment has it; it can''t be made.' }
        New-ApiExport 'dataSource' $row $refer -Notes $notes
    }
}

# Each product in full: the list doesn't have its actions
function Export-Products([string[]] $Patterns) {
    $refer = {
        param($read, $parts)
        Add-ApiReference $parts 'dynamicForm' (Get-Value (Get-Value $read 'dynamicForm') 'id')
        foreach ($part in 'approvalWorkflow', 'agentPool') {
            $object = Get-Value $read $part
            Add-ApiReference $parts $part (Get-Value $object 'id') (Get-Value $object 'name')
        }
        $owner = Get-Value $read 'resourceOwnerGroup'
        Add-ApiReference $parts 'group' (Get-Value $owner 'id') (Get-Value $owner 'name')
        foreach ($group in (Get-Value $read 'accessGroups')) { Add-ApiReference $parts 'group' (Get-Value $group 'id') (Get-Value $group 'name') }
        foreach ($category in (Get-Value $read 'categories')) {
            Add-ApiReference $parts 'productCategory' (Get-Value $category 'id') (Get-Value $category 'name')
        }
        foreach ($state in 'onRequest', 'onApprove', 'onDeny', 'onReturn', 'onWithdrawn') {
            foreach ($task in (Get-Value $read $state)) { Add-ApiReference $parts 'agentPool' (Get-Value $task 'agentPoolId') }
        }
    }
    Export-ApiItems 'product' 'Product' 'Products' 'Products' $Patterns {
        param($row)
        New-ApiExport 'product' (Get-ApiItem "/products/$(& $escapeId $row.productId)") $refer
    }
}

function Export-ProductCategories([string[]] $Patterns) {
    Export-ApiItems 'productCategory' 'Product category' 'Product categories' 'ProductCategories' $Patterns {
        param($row) New-ApiExport 'productCategory' $row
    }
}

# Each automation task, with its variables (not in the list)
function Export-AutomationTasks([string[]] $Patterns) {
    $refer = {
        param($read, $parts)
        Add-ApiReference $parts 'agentPool' (Get-First $read 'agentPoolGUID')
        switch (Get-Value $read 'automationContainer') {
            2 { Add-ApiReference $parts 'product' (Get-Value $read 'objectGuid') }
            8 { Add-ApiReference $parts 'delegatedForm' (Get-Value $read 'objectGuid') }
        }
    }
    Export-ApiItems 'automationTask' 'Automation task' 'Automation tasks' 'AutomationTasks' $Patterns {
        param($row)
        New-ApiExport 'automationTask' (Get-ApiItem "/automationtasks/$(& $escapeId $row.automationTaskGuid)") $refer
    }
}

# Each group, with what it is linked to, but not its members and manager: those are persons
function Export-Groups([string[]] $Patterns) {
    $refer = {
        param($read, $parts)
        foreach ($link in @(@('selfServiceProducts', 'product'), @('selfServiceCategories', 'productCategory'),
                @('groups', 'group'), @('applications', 'application'))) {
            foreach ($id in (Get-Value $read $link[0])) { Add-ApiReference $parts $link[1] $id }
        }
    }
    Export-ApiItems 'group' 'Group' 'Groups' 'Groups' $Patterns {
        param($row)
        New-ApiExport 'group' (Get-ApiItem "/groups/$(& $escapeId $row.groupGuid)") $refer -LeftOut 'users', 'managedByUserGuid'
    }
}

# Each agent pool, without who made and changed it
function Export-AgentPools([string[]] $Patterns) {
    Export-ApiItems 'agentPool' 'Agent pool' 'Agent pools' 'AgentPools' $Patterns {
        param($row) New-ApiExport 'agentPool' $row -LeftOut 'creationUser', 'modifyUser'
    }
}
#endregion Service Automation types

#region Main
$named = [ordered]@{
    TargetSystems              = 'Export-TargetSystems'
    SourceSystems              = 'Export-SourceSystems'
    BusinessRules              = 'Export-BusinessRules'
    ToxicPolicies              = 'Export-ToxicPolicies'
    CustomEvents               = 'Export-CustomEvents'
    NotificationConfigurations = 'Export-NotificationConfigurations'
    NotificationSystems        = 'Export-NotificationSystems'
    Schedules                  = 'Export-Schedules'
}
$settings = [ordered]@{
    SourceConfiguration         = 'Export-SourceConfiguration'
    AggregationConfiguration    = 'Export-AggregationConfiguration'
    PersonLifecycle             = 'Export-PersonLifecycle'
    ExcludedPersons             = 'Export-ExcludedPersons'
    ReconciliationConfiguration = 'Export-ReconciliationConfiguration'
}
$apiNamed = [ordered]@{
    Variables               = 'Export-Variables'
    DelegatedForms          = 'Export-DelegatedForms'
    DelegatedFormCategories = 'Export-DelegatedFormCategories'
    DynamicForms            = 'Export-DynamicForms'
    DataSources             = 'Export-DataSources'
    Products                = 'Export-Products'
    ProductCategories       = 'Export-ProductCategories'
    AutomationTasks         = 'Export-AutomationTasks'
    Groups                  = 'Export-Groups'
    AgentPools              = 'Export-AgentPools'
}
# What to export: what the parameters name, or with -AllProvisioning, -AllServiceAutomation or
# -All (both) everything of that part (a type that is given keeps its own patterns)
$allProvisioning = $All -or $AllProvisioning
$allServiceAutomation = $All -or $AllServiceAutomation
$patterns = [ordered]@{}
foreach ($name in $named.Keys) {
    $given = Get-Variable -Name $name -ValueOnly
    if ($given) { $patterns[$name] = $given } elseif ($allProvisioning) { $patterns[$name] = @('*') }
}
$pages = @($settings.Keys | Where-Object { $allProvisioning -or (Get-Variable -Name $_ -ValueOnly) })
$apiPatterns = [ordered]@{}
foreach ($name in $apiNamed.Keys) {
    $given = Get-Variable -Name $name -ValueOnly
    if ($given) { $apiPatterns[$name] = $given } elseif ($allServiceAutomation) { $apiPatterns[$name] = @('*') }
}
$provisioning = $patterns.Count -or $pages.Count
if (-not $provisioning -and -not $apiPatterns.Count) {
    throw 'Nothing to export. Name what to export, e.g. -TargetSystems * -BusinessRules *customer*, or give -All, ' +
          '-AllProvisioning or -AllServiceAutomation. ' +
          "Types by name: $(($named.Keys | ForEach-Object { "-$_" }) -join ', '). " +
          "Settings pages: $(($settings.Keys | ForEach-Object { "-$_" }) -join ', '). " +
          "Service Automation (with -ApiCredential): $(($apiNamed.Keys | ForEach-Object { "-$_" }) -join ', '), or -AllServiceAutomation."
}

$script:BaseUrl = 'https://' + ($Domain.Trim() -replace '^https?://', '').TrimEnd('/')
if ($provisioning -and -not $Credential) { $Credential = Get-Credential -Message "Local admin account of $script:BaseUrl" }
if ($apiPatterns.Count) {
    if (-not $ApiCredential) { $ApiCredential = Get-Credential -Message "API key (user name) and API secret (password) of $script:BaseUrl" }
    Connect-PublicApi
}
if (-not (Test-Path -LiteralPath $OutputFolder)) { New-Item -ItemType Directory -Path $OutputFolder | Out-Null }
$OutputFolder = (Resolve-Path -LiteralPath $OutputFolder).Path
if ($IncludeSecrets) { Write-Warning 'The files will have the SECRETS in them.' }
if ($pages -contains 'ExcludedPersons') { Write-Warning 'The file of the excluded persons has PERSONAL DATA in it.' }

$script:Failed = 0
$connected = $false
if ($provisioning) {
    try { Connect-HelloID; $connected = $true }
    catch {
        # (Service Automation doesn't need this login)
        if (-not $apiPatterns.Count) { throw }
        $script:Failed++
        Write-Error "The export of Provisioning failed: $_" -ErrorAction Continue
    }
}
$script:Part = 'Provisioning'
if ($connected) {
    foreach ($name in $patterns.Keys) {
        try { & $named[$name] $patterns[$name] }
        catch {
            $script:Failed++
            Write-Error "Export of $name failed: $_" -ErrorAction Continue
        }
    }
    foreach ($name in $pages) { & $settings[$name] }
}
$script:Part = 'Service Automation'
foreach ($name in $apiPatterns.Keys) {
    try { & $apiNamed[$name] $apiPatterns[$name] }
    catch {
        $script:Failed++
        Write-Error "Export of $name failed: $_" -ErrorAction Continue
    }
}
if ($script:ApiClient) { $script:ApiClient.Dispose() }
Write-Progress -Activity "Export from $script:BaseUrl" -Completed

if ($script:Failed) {
    Write-Error "$script:Failed export(s) failed; see the errors above." -ErrorAction Continue
    exit 1
}
#endregion Main
