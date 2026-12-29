// ==UserScript==
// @name         HelloID UX improvements
// @version      2026-12-29.2
// @description  Adds custom improvements to the HelloID admin and provisioning interfaces
// @updateURL    https://raw.githubusercontent.com/Master-Guy/HelloID-UX-improvements/refs/heads/main/HelloID-UX-improvements.user.js
// @downloadURL  https://raw.githubusercontent.com/Master-Guy/HelloID-UX-improvements/refs/heads/main/HelloID-UX-improvements.user.js
// @author       Master-Guy
// @homepageURL  https://github.com/Master-Guy/HelloID-UX-improvements
// @match        https://*.helloid.com/*
// @match        https://*.helloid.training/*
// @include      /^https:\/\/[^\/]*helloid[^\/]*\//
// @icon         https://www.svgrepo.com/show/530424/copy.svg
// @require      https://cdnjs.cloudflare.com/ajax/libs/marked/18.0.14/lib/marked.umd.min.js#sha256=e67a06aa3661785f8ab4ee803094651c04570630814df305b492decef588d905
// @run-at       document-start
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.github.com
// @connect      raw.githubusercontent.com
// @sandbox      JavaScript
// ==/UserScript==

(function () {
    'use strict';

    // =====================================================================
    // Settings
    // =====================================================================
    // These are the defaults. Your own changes are made via the Tampermonkey
    // toolbar menu, are stored by Tampermonkey and survive script updates.

    const DEFAULTS = Object.freeze({
        // Grids that are fetched in full (see INTERCEPTS): number of rows
        // requested from the server in one go.
        // Must be higher than the number of rows in any of these grids.
        fetchAllTake: 999999,

        // The same grids: how long fetched rows are reused (minutes)
        // before they are fetched again
        cacheMaxAgeMinutes: 5,

        // Entitlements tab: wait this long after the last filter click
        // before reloading, so several buttons can be set in one go.
        filterReloadDelayMs: 1000,

        // Copy buttons: how long the check/cross is shown after copying
        copyFeedbackMs: 1000,

        // Exports: also write secrets (password fields and such) to the
        // file. Off: they are replaced by "***".
        exportSecrets: false,

        // Target system from GitHub: a GitHub token (no scopes needed) for
        // more than GitHub's 60 requests an hour without one. Empty: none.
        githubToken: '',
    });

    const SETTINGS_KEY = 'settings';

    const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    // Errors and warnings in the messages of our dialogs: marked in the
    // text, so the dialog can show them bold (errors red as well), and
    // keeps its buttons disabled for a moment when there are any (see
    // showDialog). What only has to stand out is marked too (strong):
    // bold like a warning, without that moment.
    const ERROR_START = '\u0005';
    const WARNING_START = '\u0002';
    const STRONG_START = '\u0004';
    const MARK_STARTS = [ERROR_START, WARNING_START, STRONG_START];
    const MARK_END = '\u0003';
    const WARNING_HOLD_SECONDS = 5;
    const MARKED = new RegExp(`([${MARK_STARTS.join('')}][^${MARK_END}]*${MARK_END})`);
    const withoutMarks = (text) => [...MARK_STARTS, MARK_END]
        .reduce((result, mark) => result.replaceAll(mark, ''), text);
    const marked = (start) => (text) => (text ? `${start}${withoutMarks(text)}${MARK_END}` : '');
    const error = marked(ERROR_START);
    const warn = marked(WARNING_START);
    const strong = marked(STRONG_START);
    const hasWarnings = (text) => text.includes(ERROR_START) || text.includes(WARNING_START);

    // Shows a message in an element, with what is marked in it
    function renderMessage(element, text) {
        element.replaceChildren(...text.split(MARKED).map(part => {
            if (!MARK_STARTS.includes(part[0])) return part;
            const bold = document.createElement('strong');
            if (part[0] === ERROR_START) bold.className = 'tm-error';
            bold.textContent = part.slice(1, -1);
            return bold;
        }));
    }

    // Keeps buttons disabled for some seconds, counting down in their
    // labels, so a message with warnings isn't clicked away unread
    function holdButtons(buttons) {
        let left = WARNING_HOLD_SECONDS;
        const counters = buttons.map(btn => {
            btn.disabled = true;
            const counter = document.createElement('span');
            btn.appendChild(counter);
            return counter;
        });
        const show = () => counters.forEach(counter => { counter.textContent = ` (${left})`; });
        show();
        const timer = setInterval(() => {
            if (--left > 0) {
                show();
                return;
            }
            clearInterval(timer);
            counters.forEach(counter => counter.remove());
            buttons.forEach(btn => { btn.disabled = false; });
        }, 1000);
    }

    // Defaults + stored overrides. Nested objects are
    // merged too, so overriding one value in them keeps the others.
    function mergeSettings(defaults, overrides) {
        const result = { ...defaults };
        for (const [key, value] of Object.entries(overrides || {})) {
            result[key] = isPlainObject(defaults[key]) && isPlainObject(value)
                ? mergeSettings(defaults[key], value)
                : value;
        }
        return result;
    }

    const SETTINGS = Object.freeze(mergeSettings(DEFAULTS, GM_getValue(SETTINGS_KEY, {})));

    // --- Settings menu (Tampermonkey toolbar menu) ---

    const getPath = (obj, path) => path.split('.').reduce((o, k) => o?.[k], obj);

    function setPath(obj, path, value) {
        const keys = path.split('.');
        const last = keys.pop();
        let o = obj;
        for (const k of keys) {
            if (!isPlainObject(o[k])) o[k] = {};
            o = o[k];
        }
        o[last] = value;
    }

    function deletePath(obj, path) {
        const keys = path.split('.');
        const last = keys.pop();
        const parent = keys.reduce((o, k) => o?.[k], obj);
        if (!isPlainObject(parent)) return;
        delete parent[last];
        // Clean up empty parent objects
        if (keys.length && Object.keys(parent).length === 0) deletePath(obj, keys.join('.'));
    }

    const parsePositiveInt = (v) => {
        const n = Number(v);
        return Number.isInteger(n) && n > 0 ? n : undefined;
    };
    const parseYesNo = (v) => (/^(yes|true|1)$/i.test(v) ? true : /^(no|false|0)$/i.test(v) ? false : undefined);

    const SETTING_DEFS = [
        {
            path: 'copyFeedbackMs',
            label: 'Copy buttons: feedback time (ms)',
            description: 'How long the check mark (or cross) is shown after clicking a copy button.',
            parse: parsePositiveInt,
            hint: 'a whole number of milliseconds',
        },
        {
            path: 'fetchAllTake',
            label: 'Grids: max rows to fetch',
            description: 'Number of rows requested from the server in one go, for the grids that are fetched ' +
                         'in full (entitlements, evaluation actions). Must be higher than the number of rows in any of them.',
            parse: parsePositiveInt,
            hint: 'a whole number',
        },
        {
            path: 'cacheMaxAgeMinutes',
            label: 'Grids: cache duration (minutes)',
            description: 'How long the rows of the grids that are fetched in full are reused while scrolling and ' +
                         'filtering, before they are fetched from the server again. ' +
                         'Navigating to another page always fetches fresh rows.',
            parse: parsePositiveInt,
            hint: 'a whole number of minutes',
        },
        {
            path: 'exportSecrets',
            label: 'Export: include secrets',
            description: 'Whether exports, and the backups made before an import, contain secrets (password fields, and ' +
                         'values whose name says they are secret) in plain text. With "no", they are replaced by "***", ' +
                         'and an import keeps the value that is there; such a backup cannot bring back a changed secret. ' +
                         'Secrets typed into the scripts themselves are always exported.',
            parse: parseYesNo,
            hint: 'yes or no',
        },
        {
            path: 'githubToken',
            label: 'GitHub: token',
            description: 'Target system from GitHub: without a token, GitHub allows 60 requests an hour (a ' +
                         'connector takes 2). A personal access token without any scopes raises that to 5000. ' +
                         'It is only sent to api.github.com.',
            parse: (v) => v,
            hint: 'a GitHub token',
            secret: true,
        },
        {
            path: 'filterReloadDelayMs',
            label: 'Target system entitlements: filter reload delay (ms)',
            description: 'Target system > Entitlements tab: how long to wait after the last click on a filter button before the page reloads, ' +
                         'so you can set several filters in one go.',
            parse: parsePositiveInt,
            hint: 'a whole number of milliseconds',
        },
    ].sort((a, b) => a.label.localeCompare(b.label));

    function editSetting(def) {
        const overrides = GM_getValue(SETTINGS_KEY, {});
        const current = getPath(overrides, def.path);
        const defaultValue = getPath(DEFAULTS, def.path);

        // A secret is never shown: only whether it is set
        const input = prompt(
            `${def.label}\n\n` +
            `${def.description}\n\n` +
            (def.secret ? `Currently: ${current ? 'set' : 'not set'}\n` : `Default: ${defaultValue}\n`) +
            `Leave empty to use the default.`,
            def.secret ? '' : current ?? ''
        );
        if (input === null) return; // cancelled

        const trimmed = input.trim();
        if (trimmed === '') {
            deletePath(overrides, def.path);
        } else {
            const value = def.parse(trimmed);
            if (value === undefined) {
                alert(`"${trimmed}" is not valid. Expected ${def.hint}.\nNothing was saved.`);
                return;
            }
            setPath(overrides, def.path, value);
        }

        GM_setValue(SETTINGS_KEY, overrides);
        location.reload();
    }

    for (const def of SETTING_DEFS) {
        const value = getPath(SETTINGS, def.path);
        GM_registerMenuCommand(`${def.label}: ${def.secret ? (value ? 'set' : 'not set') : value}`, () => editSetting(def));
    }

    GM_registerMenuCommand('Reset all settings to defaults', () => {
        if (!confirm('Reset all settings to their defaults?')) return;
        GM_setValue(SETTINGS_KEY, {});
        location.reload();
    });

    // =====================================================================
    // Filter state
    // =====================================================================

    const ButtonStatus = Object.freeze({
        UNKNOWN:  'unknown',   // not filtering
        ENABLED:  'enabled',   // only the rows that have it
        DISABLED: 'disabled',  // only the rows that don't have it (Persons > Rules)
    });

    const statusOrder = Object.values(ButtonStatus);

    // Color of a filter or sort button, per status
    const statusColor = {
        [ButtonStatus.UNKNOWN]:  '#cdcdcd', // off: not filtering
        [ButtonStatus.ENABLED]:  'black',   // on: only the rows that have it
        [ButtonStatus.DISABLED]: 'red',     // inverted: only the rows that don't have it
    };

    const FILTERS = [
        { key: 'account',     field: 'accountEntitlementForSystem',       icon: 'fa-user',      title: 'Account entitlement' },
        { key: 'access',      field: 'accountAccessEntitlementForSystem', icon: 'fa-lock-open', title: 'Account access entitlement' },
        { key: 'permissions', field: 'permissionEntitlementForSystem',    icon: 'fa-users',     title: 'Permission entitlement(s)' },
    ];

    // Filters are kept per browser tab, in sessionStorage: they survive
    // reloads of that tab, but other tabs have their own (see "Filters
    // reset on navigation" below). Settings, by contrast, are shared.
    function sessionGet(key, fallback) {
        try {
            const value = sessionStorage.getItem(key);
            return value === null ? fallback : JSON.parse(value);
        } catch {
            return fallback; // blocked or invalid
        }
    }

    function sessionSet(key, value) {
        try { sessionStorage.setItem(key, JSON.stringify(value)); } catch { /* blocked */ }
    }

    const FILTER_STATE_KEY = 'tm-helloid-filter-state';

    function loadState() {
        const stored = sessionGet(FILTER_STATE_KEY, {});
        return isPlainObject(stored) ? stored : {};
    }

    function saveState(state) {
        sessionSet(FILTER_STATE_KEY, state);
    }

    // Per filter key: true when on
    const filterState = loadState();
    const isFilterOn = (key) => filterState[key] === true;

    function nextStatus(current) {
        const i = statusOrder.indexOf(current);
        return statusOrder[(i + 1) % statusOrder.length];
    }

    // No filter on: all rules. Otherwise the rules with an entitlement of
    // any of the filters that are on.
    function matchesFilters(rule) {
        const active = FILTERS.filter(f => isFilterOn(f.key));
        return !active.length || active.some(f => rule[f.field] === true);
    }

    // =====================================================================
    // Response interception
    // =====================================================================

    // The page's real window. With @sandbox JavaScript this is the page itself;
    // patching the script's own window would not affect HelloID.
    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    // Pages (part of their address, after the #)
    const ENTITLEMENTS_ROUTE = '/business/entitlements';
    const EVALUATIONS_ROUTE = '/business/evaluations';
    const AUDIT_LOGS_ROUTE = '/persons/overview?tab=Audit';
    const NOTIFICATIONS_ROUTE = '/notifications/configurations';
    const PERSON_RULES_ROUTE = '/persons/overview?tab=Rules';
    const PERSON_RULES_GRID = 'Condition Summary'; // a header only this grid has
    const HISTORY_ROUTE = `${ENTITLEMENTS_ROUTE}?tab=History`;
    const HISTORY_GRID = 'Finished on'; // a header only this grid has

    // Paged requests that are fetched in full instead, so they can be
    // filtered here; the app then gets only the page it asked for.
    // filter: all rows -> the rows to show
    // grid: the grid showing these rows, if known (for its loading overlay)
    // limitWarning: text of the page's "only the first N rows" warning,
    //   which no longer applies once all rows are fetched
    // route: only on pages with this in their address
    // active: () -> is it in use right now? (default: yes)
    // body: skip and take are in the request's JSON body (a POST), not
    //   in its address
    const INTERCEPTS = [
        // Target system > Entitlements tab
        { pattern: /\/entitlements-overview(\?|$)/, filter: (all) => all.filter(matchesFilters) },
        // Business rules > Entitlements tab
        {
            pattern: /\/rules\/api\/entitlements(\?|$)/,
            filter: (all) => filterUsedEntitlements(filterByFlags(FLAG_GRIDS.entitlements, all)),
            grid: 'helloid-entitlement-grid ag-grid-angular',
        },
        // Business rules > Evaluations: actions of the selected evaluation
        {
            pattern: /\/rule-enforcement\/api\/evaluation-report\/[^/?]+(\?|$)/,
            filter: (all) => filterByFlags(FLAG_GRIDS.actions, all),
            grid: 'helloid-tab-control ag-grid-angular',
        },
        // Entitlements > Granted tab
        {
            pattern: new RegExp('/rule-enforcement/api/enforcedstate/granted([?]|$)'),
            filter: (all) => all,
            limitWarning: 'will only show the first',
        },
        // Persons > Rules tab (the Business rules page uses the same
        // request, and is left alone)
        {
            pattern: new RegExp('/rules/api/rules/published([?]|$)'),
            filter: (all) => filterPersonRules(all),
            route: PERSON_RULES_ROUTE,
        },
        // Entitlements > History tab: only while a range of "Finished on"
        // is set, as the history can be long
        {
            pattern: new RegExp('/rule-enforcement/api/actions/history/overview([?]|$)'),
            filter: (all) => filterHistory(all),
            route: HISTORY_ROUTE,
            active: () => hasHistoryRange() || goneOnly(),
        },
        // Target system > Audit Logs tab: only while the filter on persons
        // no longer returned is on (all rows are fetched then)
        {
            pattern: new RegExp('/audit/system/[^/?]+([?]|$)'),
            filter: (all) => filterAuditLog(all),
            route: 'tab=Audit',
            active: () => goneOnly() && Boolean(auditSystemId()),
        },
        // Business rules > Rules tab: only while a filter on the number of
        // entitlements or persons is set
        {
            pattern: new RegExp('/rules/api/rules/overview([?]|$)'),
            body: true,
            filter: (all) => filterRuleCounts(all),
            grid: 'helloid-rules-grid ag-grid-angular',
            active: () => onRulesTab() && hasRuleCountFilter(),
        },
    ];
    const onPage = (route) => !route || location.hash.includes(route);
    const interceptFor = (url) => INTERCEPTS
        .find(i => i.pattern.test(url) && onPage(i.route) && (i.active?.() ?? true));

    // HelloID's API server, as seen in its own requests: where it is and
    // the headers (login) to send along. For requests of our own.
    let gateway = null; // { origin, headers, withCredentials }
    const isGatewayUrl = (url) => {
        try { return /gateway/i.test(new URL(url, location.href).hostname); } catch { return false; }
    };

    // Responses that are only read, not changed. onData: the parsed response
    const WATCHES = [
        // Persons > Rules tab: the IDs of the rules the selected person is in
        {
            pattern: new RegExp('/evaluation/results/person/[^/?]+/rules([?]|$)'),
            onData: (ids) => onPersonRules(ids),
        },
        // Target systems: the IDs of the systems (for the export's file name)
        {
            pattern: new RegExp('/provisioning-api/api/target-systems([?]|$)'),
            onData: (systems) => rememberSystemIds(systems),
        },
        // Source systems: the IDs of the systems (for the links to their pages)
        {
            pattern: new RegExp('/provisioning-api/api/source-systems([?]|$)'),
            onData: (systems) => rememberIds(sourceSystemIds, systems),
        },
        // Notification systems: the same
        {
            pattern: new RegExp('/notifications/api/notification/systems([?]|$)'),
            onData: (systems) => rememberIds(notificationSystemIds, systems),
        },
        // Target system > Audit Logs: the IDs of the persons (for Unmanage)
        {
            pattern: new RegExp('/audit/system/[^/?]+([?]|$)'),
            onData: (answer) => rememberAuditPersons(answer),
        },
        // Variable library: the list, as loaded (also again after a save):
        // what is shown now is what is saved
        {
            pattern: new RegExp('/server/v2/variable/library/?([?]|$)'),
            onData: () => variablesLoaded(),
        },
    ];
    const watchFor = (url) => WATCHES.find(w => w.pattern.test(url));

    function watched(watch, raw) {
        if (raw == null || raw === '') return; // no content
        try {
            watch.onData(typeof raw === 'string' ? JSON.parse(raw) : raw);
        } catch (e) {
            console.warn('[HelloID UX] Could not read response', e);
        }
    }

    // Field the grid uses to decide how many rows exist
    const COUNT_KEYS = ['totalRowCount'];

    // Full responses per query (the URL without skip/take): scrolling
    // through a grid fetches everything only once. Cleared on navigation.
    const CACHE_MAX_AGE_MS = SETTINGS.cacheMaxAgeMinutes * 60 * 1000;
    const fullResponses = new Map(); // key -> { data, time, ready, resolve }

    function queryKey(url) {
        const u = new URL(url, location.href);
        u.searchParams.delete('skip');
        u.searchParams.delete('take');
        u.searchParams.delete('cachebust'); // changes with every request
        u.searchParams.sort();
        return u.toString();
    }

    // Which page the app wants, and where the full data comes from. The
    // first request for a query fetches everything ("loads"). Later ones
    // wait for that, if needed, and are sent as a 1-row request: they keep
    // the app's own request (with its login headers), but the answer comes
    // from the cache.
    // body: the request's JSON body, for an intercept that has skip and
    // take in there (the rest of the body is part of the query)
    function rewriteUrl(url, body = null) {
        // Before filtering: drop filters (and cached data) from another page
        syncFiltersWithPage();

        const u = new URL(url, location.href);
        const inBody = isPlainObject(body);
        const skip = parseInt(inBody ? body.skip : u.searchParams.get('skip'), 10) || 0;
        const takeParam = inBody ? body.take ?? null : u.searchParams.get('take');
        let key = queryKey(url);
        if (inBody) {
            const { skip: _, take: __, ...rest } = body;
            key += `|${JSON.stringify(Object.fromEntries(Object.entries(rest).sort(([a], [b]) => a.localeCompare(b))))}`;
        }

        let entry = fullResponses.get(key);
        if (entry?.data && Date.now() - entry.time > CACHE_MAX_AGE_MS) {
            fullResponses.delete(key);
            entry = null;
        }
        const loads = !entry;
        if (loads) {
            entry = { data: null, time: 0 };
            entry.ready = new Promise(resolve => { entry.resolve = resolve; });
            fullResponses.set(key, entry);
            showLoadingWhile(entry.ready, interceptFor(url).grid);
        }

        const take = loads ? SETTINGS.fetchAllTake : 1;
        if (!inBody) {
            u.searchParams.set('skip', '0');
            u.searchParams.set('take', String(take));
        }
        return {
            skip,
            take: takeParam === null ? Infinity : (parseInt(takeParam, 10) || Infinity),
            intercept: interceptFor(url),
            key,
            entry,
            loads,
            url: inBody ? url : u.toString(),
            // (the body to send instead)
            body: inBody ? JSON.stringify({ ...body, skip: 0, take }) : undefined,
        };
    }

    // The answer for the app: the full data, filtered, and only the page it
    // asked for. raw is the response body (text or parsed JSON); errors are
    // passed on unchanged.
    function respond(raw, page, ok) {
        const { entry } = page;
        if (page.loads && !page.done) {
            page.done = true;
            if (ok) {
                try {
                    entry.data = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    entry.time = Date.now();
                } catch (e) {
                    console.warn('Could not read response', e);
                }
            }
            if (!entry.data) fullResponses.delete(page.key);
            entry.resolve(); // let the waiting requests go
        }
        if (!ok || !entry.data) return raw;
        const result = modifyData({ ...entry.data }, page);
        return typeof raw === 'string' ? JSON.stringify(result) : result;
    }

    // A full fetch can take a while. Meanwhile the grid only shows empty
    // rows, so show its "Loading" overlay on top: the same one the grid
    // shows on its first load. The grid is the intercept's own, if known;
    // otherwise the one showing loading rows (AG Grid marks rows that
    // wait for data with ag-row-loading).
    function showLoadingWhile(ready, gridSelector) {
        let done = false;
        ready.then(() => { done = true; });
        setTimeout(() => { // the grid draws its loading rows around the request
            if (done) return;
            const grids = gridSelector
                ? [...document.querySelectorAll(gridSelector)]
                : [...document.querySelectorAll(AG_GRIDS)].filter(g => g.querySelector('.ag-row-loading'));
            const apis = grids.map(findGridApi).filter(Boolean);
            apis.forEach(api => setGridLoading(api, true));
            // After the grid got its rows
            ready.then(() => setTimeout(() => apis.forEach(api => setGridLoading(api, false))));
        }, 100);
    }

    // HelloID uses AG Grid v32+, with the "loading" option: it keeps the
    // overlay up until turned off, even while the grid updates its rows.
    // Afterwards it goes back to undefined (not false, which would block
    // the grid's own loading overlay from then on).
    function setGridLoading(api, on) {
        try {
            api.setGridOption('loading', on ? true : undefined);
        } catch (e) {
            console.warn('[HelloID UX] Could not toggle the loading overlay', e);
        }
    }

    // Filter the full set, then hand the app only the page it asked for.
    function modifyData(data, page) {
        if (!Array.isArray(data?.pageData)) return data;

        // Fewer rows than asked for: that's all of them
        const { intercept } = page;
        if (intercept.limitWarning) {
            intercept.complete = data.pageData.length < SETTINGS.fetchAllTake;
            if (intercept.complete && data.exceededTotalRowCountLimit === true) {
                data.exceededTotalRowCountLimit = false;
            }
        }

        const filtered = page.intercept.filter(data.pageData);
        data.pageData = filtered.slice(page.skip, page.skip + page.take);

        for (const key of COUNT_KEYS) {
            if (typeof data[key] === 'number') data[key] = filtered.length;
        }
        return data;
    }

    // Hide the page's "only the first N rows" warnings that no longer apply
    function hideLimitWarnings() {
        const texts = INTERCEPTS.filter(i => i.limitWarning && i.complete).map(i => i.limitWarning);
        if (!texts.length) return;
        document.querySelectorAll('.alert.alert-warning').forEach(alert => {
            if (alert.style.display !== 'none' && texts.some(t => alert.textContent.includes(t))) {
                alert.style.display = 'none';
            }
        });
    }

    // --- fetch ---
    const origFetch = pageWindow.fetch;
    pageWindow.fetch = async function (input, init) {
        const url = input instanceof pageWindow.Request ? input.url : String(input);
        const intercept = interceptFor(url);
        const watch = intercept ? null : watchFor(url);
        if (watch) {
            const response = await origFetch.call(this, input, init);
            if (response.ok) response.clone().text().then(text => watched(watch, text), () => {});
            return response;
        }
        if (!intercept) return origFetch.call(this, input, init);

        // skip and take in the body: read it (a body that isn't JSON goes
        // as it is)
        let body = null;
        if (intercept.body) {
            const text = typeof init?.body === 'string' ? init.body
                : input instanceof pageWindow.Request ? await input.clone().text() : null;
            try { body = JSON.parse(text); } catch { return origFetch.call(this, input, init); }
        }
        const page = rewriteUrl(url, body);
        if (!page.loads) await page.entry.ready;

        try {
            let newInput = input instanceof pageWindow.Request ? new pageWindow.Request(page.url, input) : page.url;
            let newInit = init;
            if (page.body !== undefined) {
                if (typeof init?.body === 'string') {
                    newInput = input;
                    newInit = { ...init, body: page.body };
                } else {
                    newInput = new pageWindow.Request(input, { body: page.body });
                }
            }
            const response = await origFetch.call(this, newInput, newInit);

            const text = await response.clone().text();
            const body = respond(text, page, response.ok);
            if (body === text) return response;
            const modified = new pageWindow.Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
            });
            Object.defineProperty(modified, 'url', { value: url });
            return modified;
        } catch (e) {
            respond(null, page, false); // don't leave waiting requests hanging
            throw e;
        }
    };

    // --- XMLHttpRequest ---
    const proto = pageWindow.XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    const origSetRequestHeader = proto.setRequestHeader;
    const origResponse = Object.getOwnPropertyDescriptor(proto, 'response').get;
    const origResponseText = Object.getOwnPropertyDescriptor(proto, 'responseText').get;

    proto.setRequestHeader = function (name, value) {
        if (this._tmHeaders) this._tmHeaders[name] = String(value);
        return origSetRequestHeader.call(this, name, value);
    };

    proto.open = function (method, url, ...rest) {
        const s = String(url);
        delete this._tmResult;
        this._tmHeaders = {};
        this._tmUrl = s;
        this._tmBodyIntercept = false;
        // skip and take in the body: the page is worked out in send
        if (interceptFor(s)?.body) {
            this._tmPage = null;
            this._tmBodyIntercept = true;
            return origOpen.call(this, method, url, ...rest);
        }
        if (interceptFor(s)) {
            this._tmPage = rewriteUrl(s);
            if (this._tmPage.loads) {
                // Also when the app never reads the answer (error, abort):
                // let the waiting requests go
                this.addEventListener('loadend', () => getModified(this), { once: true });
            }
            return origOpen.call(this, method, this._tmPage.url, ...rest);
        }
        this._tmPage = null;
        // Listen once per request object; it may be opened again
        this._tmWatch = watchFor(s);
        if (this._tmWatch && !this._tmWatching) {
            this._tmWatching = true;
            this.addEventListener('load', () => {
                if (this._tmWatch && this.status >= 200 && this.status < 300) {
                    watched(this._tmWatch, origResponse.call(this));
                }
            });
        }
        return origOpen.call(this, method, url, ...rest);
    };

    // A request that is answered from the cache waits until the full data
    // is there
    proto.send = function (...args) {
        // Remember how HelloID talks to its API server
        const headers = this._tmHeaders ?? {};
        if (isGatewayUrl(this._tmUrl) && Object.keys(headers).some(h => /^authorization$/i.test(h))) {
            gateway = {
                origin: new URL(this._tmUrl, location.href).origin,
                headers: Object.fromEntries(Object.entries(headers).filter(([h]) => !/^content-type$/i.test(h))),
                withCredentials: this.withCredentials,
            };
        }

        if (this._tmBodyIntercept) {
            this._tmBodyIntercept = false;
            let body = null;
            try { body = typeof args[0] === 'string' ? JSON.parse(args[0]) : null; } catch { /* not JSON: as it is */ }
            if (isPlainObject(body)) {
                this._tmPage = rewriteUrl(this._tmUrl, body);
                args = [this._tmPage.body, ...args.slice(1)];
                if (this._tmPage.loads) {
                    // Also when the app never reads the answer (see open)
                    this.addEventListener('loadend', () => getModified(this), { once: true });
                }
            }
        }

        const page = this._tmPage;
        if (page && !page.loads && !page.entry.data) {
            page.entry.ready.then(() => origSend.apply(this, args));
            return;
        }
        return origSend.apply(this, args);
    };

    function getModified(xhr) {
        if (!('_tmResult' in xhr)) {
            const ok = xhr.status >= 200 && xhr.status < 300;
            xhr._tmResult = respond(origResponse.call(xhr), xhr._tmPage, ok);
        }
        return xhr._tmResult;
    }

    Object.defineProperty(proto, 'response', {
        configurable: true,
        get() {
            return this._tmPage && this.readyState === 4
                ? getModified(this)
                : origResponse.call(this);
        },
    });

    Object.defineProperty(proto, 'responseText', {
        configurable: true,
        get() {
            return this._tmPage && this.readyState === 4
                ? getModified(this)
                : origResponseText.call(this);
        },
    });

    // =====================================================================
    // Filter panels: show all items instead of the first 50
    // =====================================================================
    // The filter pop-up cards (helloid-filter-panels) render their items
    // with Angular's slice pipe: `filters | slice:0:50`. The pipe and the
    // component aren't reachable from here, but the pipe just calls
    // array.slice(0, 50). So catch exactly that call, when it comes from a
    // pipe's transform(), and return everything instead.

    const FILTER_PANEL_LIMIT = 50;
    const ArrayProto = pageWindow.Array.prototype;
    const origSlice = ArrayProto.slice;

    ArrayProto.slice = function (start, end) {
        if (start === 0 && end === FILTER_PANEL_LIMIT &&
            arguments.length === 2 &&
            Array.isArray(this) && this.length > FILTER_PANEL_LIMIT &&
            /\btransform\b/.test(new Error().stack)) {
            return origSlice.call(this);
        }
        return origSlice.apply(this, arguments);
    };

    // =====================================================================
    // UI
    // =====================================================================

    const FILTER_DIV_ID = 'tm-entitlement-filters';

    function isEntitlementsPage() {
        return location.href.includes('/target/systems/') &&
               location.href.includes('tab=Entitlements');
    }

    // Reload after a short pause, so you can click the buttons several times
    // to set the filters you want before the data is fetched again.
    // Every click (on any of the three buttons) restarts the timer.
    let reloadTimer;
    function scheduleReload() {
        clearTimeout(reloadTimer);
        reloadTimer = setTimeout(() => location.reload(), SETTINGS.filterReloadDelayMs);
    }

    function createFilterButton(filter) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-default btn-xs';
        btn.style.height = '35px';
        btn.title = filter.title;

        const icon = document.createElement('i');
        icon.className = `fa-solid ${filter.icon} fa-xl m-l-5 m-r-5`;
        btn.appendChild(icon);

        const render = () => {
            const on = isFilterOn(filter.key);
            icon.style.color = statusColor[on ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
        };
        render();

        btn.addEventListener('click', (e) => {
            // Keep the click away from the page's own handlers and forms
            e.preventDefault();
            e.stopPropagation();

            if (isFilterOn(filter.key)) delete filterState[filter.key];
            else filterState[filter.key] = true;
            saveState(filterState);
            render();
            scheduleReload();
        });

        return btn;
    }

    function addFilterOptions() {
        if (document.getElementById(FILTER_DIV_ID)) return;

        const searchBar = document.querySelector('input[placeholder="Search rules"]');
        if (!searchBar) return;

        console.log('Adding filter options');
        const filterDiv = document.createElement('div');
        filterDiv.id = FILTER_DIV_ID;
        FILTERS.forEach(f => filterDiv.appendChild(createFilterButton(f)));
        searchBar.parentElement.appendChild(filterDiv);
    }

    // =====================================================================
    // Filter panels: search, "selected only", per-list select buttons
    // =====================================================================
    // Each list (panel) gets a footer with its own controls, so they line
    // up with their column:
    //   large list (systems): [search box]
    //                         [Selected systems only]  [Select all systems]
    //   other lists (types):                           [Select all types]
    // The footers sit at the bottom of their panel, so the button rows
    // line up. HelloID's own "Select all" row (which (de)selects all lists
    // at once) is hidden. The large list's header shows how many items
    // are selected.

    const SEARCH_CLASS = 'tm-filter-search';
    const FOOTER_CLASS = 'tm-filter-footer';
    const TOGGLE_CLASS = 'tm-filter-checked-only';
    const SELECT_BTN_CLASS = 'tm-filter-select';
    const COUNT_CLASS = 'tm-filter-count';

    const panelItems = (panel) => [...panel.querySelectorAll('.filter-grid-column > .checkbox')];
    const itemCheckbox = (item) => item.querySelector('input[type="checkbox"]');
    const isShown = (item) => item.style.display !== 'none';
    const isSearchable = (panel) => panel.matches('.filter-panel-large');

    // Header text of a panel, without our count, e.g. "System"
    function panelName(panel) {
        const header = panel.querySelector('.card-header');
        if (!header) return '';
        return [...header.childNodes]
            .filter(n => n.nodeType === Node.TEXT_NODE)
            .map(n => n.textContent)
            .join('')
            .trim();
    }

    // "System" -> "systems", "Type" -> "types", "Category" -> "categories"
    function plural(word) {
        const w = word.toLowerCase();
        if (/s$/.test(w)) return w;
        if (/[^aeiou]y$/.test(w)) return w.slice(0, -1) + 'ies';
        return w + 's';
    }

    // Set text only when it changed; our MutationObserver would otherwise
    // see every write as a change and keep refreshing.
    function setText(el, text) {
        if (el.textContent !== text) el.textContent = text;
    }

    // Search: every word must appear in the name, in any order, ignoring case
    const toWords = (text) => (text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const matchesWords = (name, words) => {
        const n = name.toLowerCase();
        return words.every(w => n.includes(w));
    };

    function searchWords(host) {
        return toWords(host.querySelector(`.${SEARCH_CLASS}`)?.value);
    }

    function refreshFilterPanels(host) {
        const words = searchWords(host);
        const checkedOnly = host.dataset.tmCheckedOnly === '1';

        host.querySelectorAll('.filter-panel').forEach(panel => {
            const items = panelItems(panel);

            if (isSearchable(panel)) {
                // Show/hide items
                items.forEach(item => {
                    const show = matchesWords(item.title || item.textContent, words) &&
                                 (!checkedOnly || itemCheckbox(item)?.checked);
                    const display = show ? '' : 'none';
                    if (item.style.display !== display) item.style.display = display;
                });

                // Selected count in the header
                const header = panel.querySelector('.card-header');
                let count = header?.querySelector(`.${COUNT_CLASS}`);
                if (header && !count) {
                    count = document.createElement('span');
                    count.className = `${COUNT_CLASS} text-muted small m-l-5`;
                    count.style.fontWeight = 'normal';
                    header.appendChild(count);
                }
                if (count) {
                    const selected = items.filter(i => itemCheckbox(i)?.checked).length;
                    // e.g. "12 of 240 system(s) selected"
                    const noun = panelName(panel).toLowerCase();
                    setText(count, `${selected} of ${items.length} ${noun}(s) selected`);
                }
            }

            // Button label: "Deselect all" when any visible item is ticked
            const btn = panel.querySelector(`.${SELECT_BTN_CLASS}`);
            if (btn) {
                const visible = items.filter(isShown);
                const anyChecked = visible.some(i => itemCheckbox(i)?.checked);
                setText(btn.querySelector('span'),
                    `${anyChecked ? 'Deselect' : 'Select'} all ${plural(panelName(panel))}`);
                const icon = btn.querySelector('i');
                const iconClass = anyChecked ? 'fa-regular fa-square' : 'fa-solid fa-check-square';
                if (icon.className !== iconClass) icon.className = iconClass;
            }
        });

        // "Selected ... only" toggle look
        const toggle = host.querySelector(`.${TOGGLE_CLASS}`);
        if (toggle) {
            toggle.classList.toggle('btn-primary', checkedOnly);
            toggle.classList.toggle('btn-default', !checkedOnly);
        }
    }

    // Tick or untick the visible items of one panel, via their checkboxes,
    // so HelloID handles each change as if clicked by hand.
    function toggleVisible(host, panel) {
        const visible = panelItems(panel).filter(isShown);
        const anyChecked = visible.some(i => itemCheckbox(i)?.checked);
        visible.forEach(item => {
            const checkbox = itemCheckbox(item);
            if (checkbox && checkbox.checked === anyChecked) checkbox.click();
        });
        refreshFilterPanels(host);
    }

    function createSmallButton(iconClass, onClick) {
        const btn = document.createElement('a');
        btn.className = 'btn btn-xs btn-default m-t-10';
        const icon = document.createElement('i');
        icon.className = iconClass;
        const label = document.createElement('span');
        btn.append(icon, ' ', label);
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            onClick();
        });
        return btn;
    }

    // Search input in HelloID's own form style
    function createSearchInput(onInput) {
        const input = document.createElement('input');
        input.type = 'search';
        input.placeholder = 'Search...';
        input.className = 'form-control input-sm';
        input.style.height = '24px';
        input.addEventListener('input', onInput);
        // Keep typing away from the page's own key handlers
        input.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') e.stopPropagation();
        });
        return input;
    }

    function createSearchBox(host) {
        const input = createSearchInput(() => refreshFilterPanels(host));
        input.classList.add('m-t-10', SEARCH_CLASS);
        input.style.width = '100%';
        return input;
    }

    function createPanelFooter(host, panel) {
        const footer = document.createElement('div');
        footer.className = FOOTER_CLASS;
        // Pushed to the bottom of the panel (a flex column, see below)
        footer.style.marginTop = 'auto';

        // Buttons stay on one row; the row is never narrower than the
        // buttons, so the panel (min-width: min-content) grows to fit them
        const buttons = document.createElement('div');
        Object.assign(buttons.style, {
            display: 'flex',
            flexWrap: 'nowrap',
            gap: '5px',
            justifyContent: 'flex-end',
            minWidth: 'max-content',
        });

        if (isSearchable(panel)) {
            footer.appendChild(createSearchBox(host));

            const items = plural(panelName(panel));
            const toggle = createSmallButton('fa-solid fa-filter', () => {
                host.dataset.tmCheckedOnly = host.dataset.tmCheckedOnly === '1' ? '' : '1';
                refreshFilterPanels(host);
            });
            toggle.classList.add(TOGGLE_CLASS);
            toggle.title = `Only show the selected ${items}`;
            toggle.querySelector('span').textContent = `Selected ${items} only`;
            // margin-right: auto keeps it left, the select button right
            toggle.style.marginRight = 'auto';
            buttons.appendChild(toggle);
        }

        const selectBtn = createSmallButton('', () => toggleVisible(host, panel));
        selectBtn.classList.add(SELECT_BTN_CLASS);
        buttons.appendChild(selectBtn);

        footer.appendChild(buttons);
        return footer;
    }

    // Reserve room for the longest label, so the button keeps its width
    // when it switches between "Select all" and "Deselect all"
    function reserveLabelWidth(btn, longestLabel) {
        const span = btn.querySelector('span');
        const current = span.textContent;
        span.textContent = longestLabel;
        btn.style.minWidth = `${btn.offsetWidth}px`;
        span.textContent = current;
    }

    // Let the pop-up card grow to fit the panels: remove any max-width
    // between the panels and the card itself
    function uncapCardWidth(host) {
        for (let el = host; el && el !== document.body; el = el.parentElement) {
            el.style.setProperty('max-width', 'none', 'important');
            if (el.matches('popover-container, .popover')) break;
        }
    }

    function addFilterPanelSearch() {
        document.querySelectorAll('helloid-filter-panels').forEach(host => {
            if (!host.querySelector('.filter-panel-large')) return;

            // HelloID's "Select all" row: replaced by the per-list buttons
            const origSelectAll = [...host.querySelectorAll('a.btn')]
                .find(a => !a.closest(`.${FOOTER_CLASS}`) && /select all/i.test(a.textContent));
            if (origSelectAll?.parentElement) {
                origSelectAll.parentElement.style.display = 'none';
            }

            const newPanels = [];
            host.querySelectorAll('.filter-panel').forEach(panel => {
                // (not on panels of this script itself)
                if (panel.querySelector(`.${FOOTER_CLASS}`) || panel.dataset.tmOwn) return;

                // Flex column, so the footer can sit at the bottom and the
                // footers of all panels line up
                Object.assign(panel.style, { display: 'flex', flexDirection: 'column' });
                // At least as wide as its narrowest possible content, which
                // includes the footer button row. The item names don't
                // count: they are cut off with "..." anyway.
                panel.style.setProperty('min-width', 'min-content', 'important');
                // Keep the header as wide as its text, like before
                const header = panel.querySelector('.card-header');
                if (header) header.style.alignSelf = 'flex-start';

                panel.appendChild(createPanelFooter(host, panel));
                newPanels.push(panel);
            });

            if (!host.dataset.tmListening) {
                host.dataset.tmListening = '1';
                // Checkbox clicks change counts, labels and "Selected only"
                host.addEventListener('change', () => refreshFilterPanels(host));
            }

            // Re-apply after the page re-renders the lists
            refreshFilterPanels(host);

            if (newPanels.length) {
                uncapCardWidth(host);

                newPanels.forEach(panel => {
                    const selectBtn = panel.querySelector(`.${SELECT_BTN_CLASS}`);
                    if (selectBtn) {
                        reserveLabelWidth(selectBtn, `Deselect all ${plural(panelName(panel))}`);
                    }
                });

                host.querySelector(`.${SEARCH_CLASS}`)?.focus();
            }
        });
    }

    // =====================================================================
    // Target systems overview: copy system name
    // =====================================================================

    const COPY_BTN_CLASS = 'tm-copy-system-name';

    async function copyToClipboard(text) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fallback for when the Clipboard API is refused
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            return ok;
        }
    }

    // Generic copy button. getText is called at click time, so it always
    // copies what's shown right now (grid rows get recycled while scrolling).
    function createCopyButton(getText, className) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `${className} ${COPY_BTN_CLASS}`;
        btn.title = 'Copy name';

        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-copy';
        btn.appendChild(icon);

        // Keep the click away from the tile/grid row (open, select, focus)
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        btn.addEventListener('dblclick', (e) => e.stopPropagation());

        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();

            const text = getText(btn)?.trim();
            if (!text) {
                console.warn('Nothing to copy', btn);
                return;
            }

            const ok = await copyToClipboard(text);
            icon.className = ok ? 'fa-solid fa-check' : 'fa-solid fa-xmark';
            setTimeout(() => { icon.className = 'fa-solid fa-copy'; }, SETTINGS.copyFeedbackMs);
        });

        return btn;
    }

    // --- Buttons that open a page: as links ---
    // Some of HelloID's buttons open a page (Configure on a system's tile,
    // the wrench of a rule): as buttons, they can only do so in the same
    // tab. Ours is a link to that page, like HelloID's own links (e.g.
    // "Edit rule"), so the browser's own ways work on it: Ctrl+click, the
    // middle mouse button, and "Open in new tab" in its menu. A normal
    // click does what HelloID's button does (openHere), without loading
    // the page again. HelloID's button stays on the page, hidden.
    // The address of each page is built here, as a button doesn't have one:
    //   target system: #/target/systems/<type>/configuration/edit/<id>
    //   source system: #/source/systems/edit/<id>
    //   notification system: #/notifications/systems/edit/<id>
    //   business rule: #/business/rules/edit/<id>
    const PAGE_LINK_CLASS = 'tm-page-link';

    const systemUrl = (name) => {
        const system = systemEntries.get(name);
        return system?.systemId && system.templateIdentifier
            ? `#/target/systems/${encodeURIComponent(system.templateIdentifier)}/configuration/edit/` +
              encodeURIComponent(system.systemId)
            : null;
    };

    // Source systems and notification systems: their IDs by name, from
    // HelloID's own lists of them (see WATCHES). Each apart, and apart
    // from the target systems: systems of two kinds may have the same name.
    const sourceSystemIds = new Map();
    const notificationSystemIds = new Map();

    function rememberIds(ids, systems) {
        if (!Array.isArray(systems)) return;
        systems.forEach(s => {
            if (typeof s?.displayName === 'string' && s.systemId) ids.set(s.displayName.trim(), s.systemId);
        });
    }

    // The tiles of those systems, and the page Configure opens
    const TILE_LINKS = [
        { tile: 'helloid-source-system-tile', ids: sourceSystemIds, page: '#/source/systems/edit/' },
        { tile: 'helloid-notification-system-tile', ids: notificationSystemIds, page: '#/notifications/systems/edit/' },
    ];

    // getUrl is called when the link is about to be used: HelloID may
    // reuse a tile or a row for another item, and the IDs may come in
    // later. Without an address (yet), the link only does what the button did.
    function createPageLink(getUrl, className, openHere, title = 'Configure', iconClass = 'fa-solid fa-wrench') {
        const link = document.createElement('a');
        link.className = `${className} ${PAGE_LINK_CLASS}`;
        link.title = title;
        link.setAttribute('role', 'button');
        link.style.cursor = 'pointer';
        const icon = document.createElement('i');
        icon.setAttribute('aria-hidden', 'true');
        icon.className = iconClass;
        link.appendChild(icon);

        const setHref = () => {
            const url = getUrl();
            if (!url) link.removeAttribute('href');
            else if (link.getAttribute('href') !== url) link.setAttribute('href', url);
        };
        setHref();
        ['pointerenter', 'focus', 'mousedown', 'contextmenu'].forEach(type => link.addEventListener(type, setHref));
        // Keep the clicks away from the tile/row
        ['mousedown', 'auxclick'].forEach(type => link.addEventListener(type, (e) => e.stopPropagation()));
        link.addEventListener('click', (e) => {
            e.stopPropagation();
            // With a modifier key: the browser opens the link its own way
            if (link.hasAttribute('href') && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey)) return;
            e.preventDefault();
            openHere();
        });
        return link;
    }

    // Hides one of HelloID's buttons, and puts our link in its place
    function replaceWithPageLink(button, getUrl, title, iconClass) {
        button.style.display = 'none';
        button.after(createPageLink(getUrl, button.className, () => button.click(), title, iconClass));
    }

    // --- Target system > Audit Logs: Unmanage from the Person column ---
    // HelloID has Unmanage only on a person's Entitlements tab, and a
    // person who is no longer in the Persons list can't be opened there.
    // The audit log has the person's ID (see WATCHES); HelloID's list of
    // granted entitlements has the IDs that Unmanage needs. Unmanaging the
    // account also unmanages its access and permissions, as in HelloID.
    const AUDIT_SYSTEM_ROUTE = /^#\/target\/systems\/[^/]+\/configuration\/edit\/([^/?]+)\?(?:.*&)?tab=Audit/i;
    const ENFORCED_STATE_PATH = '/service/rule-enforcement/api/enforcedstate';
    const UNMANAGE_BTN_CLASS = 'tm-unmanage';
    const auditPersonIds = new Map(); // display name -> Set of person IDs

    function rememberAuditPersons(answer) {
        const rows = Array.isArray(answer) ? answer : Array.isArray(answer?.pageData) ? answer.pageData : [];
        rows.forEach(row => {
            const name = row?.person?.displayName;
            const id = row?.person?.personId;
            if (typeof name !== 'string' || !id) return;
            if (!auditPersonIds.has(name.trim())) auditPersonIds.set(name.trim(), new Set());
            auditPersonIds.get(name.trim()).add(id);
        });
    }

    const auditSystemId = () => {
        const match = location.hash.match(AUDIT_SYSTEM_ROUTE);
        return match ? decodeURIComponent(match[1]) : null;
    };

    function addUnmanageButtons() {
        if (!auditSystemId()) return;
        document.querySelectorAll('helloid-audit-log-overview ag-grid-angular').forEach(grid => {
            grid.querySelectorAll('div.ag-body-viewport div[role="row"] div[col-id="person.displayName"]').forEach(cell => {
                if (cell.querySelector(`.${UNMANAGE_BTN_CLASS}`)) return;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `btn btn-default btn-xs ${UNMANAGE_BTN_CLASS}`;
                btn.title = 'Unmanage this person\'s account, access and permissions on this system';
                const icon = document.createElement('i');
                icon.className = 'fa-solid fa-link-slash';
                btn.appendChild(icon);
                ['mousedown', 'dblclick'].forEach(type => btn.addEventListener(type, (e) => e.stopPropagation()));
                btn.addEventListener('click', async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (btn.disabled) return;
                    // The grid reuses its cells: the person of the row as it is now
                    const name = cellTextWithout(cell, btn.parentElement).trim();
                    btn.disabled = true;
                    icon.className = 'fa-solid fa-spinner fa-spin';
                    let result = 'fa-solid fa-link-slash';
                    try {
                        const done = await unmanagePerson(auditSystemId(), name);
                        if (done) result = 'fa-solid fa-check';
                    } catch (err) {
                        console.warn('[HelloID UX] Unmanage failed', err);
                        result = 'fa-solid fa-xmark';
                        await showDialog('Unmanage failed', error(String(err?.message ?? err)));
                    }
                    icon.className = result;
                    btn.disabled = false;
                    setTimeout(() => { icon.className = 'fa-solid fa-link-slash'; }, 3000);
                });
                cell.addEventListener('mouseenter', () => {
                    cell.title = cellTextWithout(cell, btn.parentElement).trim();
                });
                pinButtons(cell, btn);
            });
        });
    }

    // Asks first, with what will be unmanaged. True when it is done.
    async function unmanagePerson(systemId, name) {
        if (!gateway) throw new Error('No request of HelloID seen yet. Reload the page and try again.');
        if (!systemId || !name) throw new Error('Could not tell which person or system this row is about.');
        const ids = [...(auditPersonIds.get(name) ?? [])];
        if (ids.length > 1) {
            throw new Error(`There are ${ids.length} persons named "${name}" in this audit log. ` +
                'Unmanage them on the Entitlements tab of the person instead.');
        }
        // By ID; without one (not seen yet), by the name in the list of granted entitlements
        const query = new URLSearchParams({ skip: 0, take: SETTINGS.fetchAllTake, systems: systemId });
        if (ids.length) query.set('person', ids[0]);
        else query.set('search', name);
        const granted = (await fetchFromGateway(`${ENFORCED_STATE_PATH}/granted?${query}`))?.pageData ?? [];
        const states = granted.filter(s => s.systemId === systemId &&
            (ids.length ? s.personEntitlementId?.personId === ids[0] : (s.personName ?? '').trim() === name));
        const personIds = new Set(states.map(s => s.personEntitlementId?.personId));
        if (personIds.size > 1) {
            throw new Error(`There are ${personIds.size} persons named "${name}" with entitlements on this system. ` +
                'Unmanage them on the Entitlements tab of the person instead.');
        }
        if (!states.length) {
            await showDialog('Nothing to unmanage', `HelloID manages nothing for ${name} on this system (anymore).`);
            return false;
        }
        // The account covers its access and permissions; without one, each entitlement on its own
        const account = states.find(s => s.entitlement?.type === 'Account');
        const toUnmanage = account ? [account] : states;
        const list = states.map(s => `- ${s.entitlement?.type ?? '?'}: ${s.entitlementName ?? s.entitlement?.displayName ?? '?'}` +
            (s.entitlement?.permissionDefinitionDisplayName ? ` (${s.entitlement.permissionDefinitionDisplayName})` : '')).join('\n');
        const ok = await showDialog(`Unmanage ${name}`,
            `HelloID stops managing these entitlements of ${name} on this system:\n\n${list}\n\n` +
            'The account and what it has in the system stay as they are; HelloID no longer changes or removes them.' +
            (account ? '' : '\n\nThere is no account: each entitlement is unmanaged on its own.'),
            { confirm: true, confirmLabel: 'Unmanage', confirmClass: 'btn-warning', confirmIcon: 'fa-solid fa-link-slash' });
        if (!ok) return false;
        for (const state of toUnmanage) {
            await sendToGateway(`${ENFORCED_STATE_PATH}/unmanage/${encodeURIComponent(systemId)}/` +
                encodeURIComponent(state.enforcedStateId), 'POST', {});
        }
        return true;
    }

    // --- Entitlements > History: Unlink in each row ---
    // The same as Unmanage on the audit log, for the entitlement of one row
    // of the history: HelloID stops managing it for that person. For the
    // account, HelloID also unmanages its access and permissions. A row
    // whose entitlement HelloID no longer manages (e.g. after a revoke) has
    // the button disabled. What HelloID manages is read per person and
    // system, as the rows come into view, and again after an unlink.
    const UNLINK_BTN_CLASS = 'tm-unlink';
    const UNLINK_NAME_HEADERS = ['entitlement', 'entitlement name'];
    // Asked per system and person, the same way the click asks (the list of
    // all persons did not agree with it): the entitlement IDs HelloID manages
    const managed = new Map(); // "systemId|personId" -> { ids: Set | null, time, loading }
    const managedPair = (systemId, personId) => `${systemId}|${personId}`;
    const refreshUnlinkButtons = () => document.querySelectorAll(`.${UNLINK_BTN_CLASS}`).forEach(btn => btn.tmRefresh?.());

    async function loadManaged(systemId, personId) {
        const key = managedPair(systemId, personId);
        let entry = managed.get(key);
        if (!entry) managed.set(key, entry = { ids: null, time: 0, loading: false });
        if (!gateway || entry.loading || (entry.time && Date.now() - entry.time < CACHE_MAX_AGE_MS)) return;
        entry.loading = true;
        try {
            const query = new URLSearchParams({ skip: 0, take: SETTINGS.fetchAllTake, systems: systemId, person: personId });
            const granted = (await fetchFromGateway(`${ENFORCED_STATE_PATH}/granted?${query}`))?.pageData ?? [];
            entry.ids = new Set(granted.filter(s => s.systemId === systemId && s.personEntitlementId?.personId === personId)
                .map(s => s.personEntitlementId?.entitlementId));
        } catch (e) {
            console.warn('[HelloID UX] Could not read what HelloID manages', e);
        } finally {
            entry.time = Date.now(); // (also after a failure: not again right away)
            entry.loading = false;
        }
        refreshUnlinkButtons();
    }

    function addUnlinkButtons() {
        if (!location.hash.includes(HISTORY_ROUTE)) return;
        document.querySelectorAll(AG_GRIDS).forEach(grid => {
            if (!hasHeader(grid, HISTORY_GRID)) return;
            const nameId = [...grid.querySelectorAll('.ag-header-cell')]
                .find(h => UNLINK_NAME_HEADERS.includes(h.textContent.trim().toLowerCase()))?.getAttribute('col-id');
            if (!nameId) return;
            grid.querySelectorAll(`div.ag-body-viewport div[role="row"] div[col-id="${CSS.escape(nameId)}"]`).forEach(cell => {
                const group = cell.querySelector(`.${PINNED_CLASS}`); // (after the copy button)
                if (!group || group.querySelector(`.${UNLINK_BTN_CLASS}`)) return;
                // The row as it is now: the grid reuses its cells
                const rowOf = () => {
                    const index = parseInt(cell.closest('[role="row"]')?.getAttribute('row-index'), 10);
                    return Number.isNaN(index) ? null : findGridApi(grid)?.getDisplayedRowAtIndex?.(index)?.data ?? null;
                };
                const btn = createActionButton('fa-solid fa-link-slash', 'Unlink', async () => {
                    const row = rowOf();
                    if (!row) throw new Error('The action of this row could not be found.');
                    return unlinkEntitlement(row);
                });
                btn.classList.add(UNLINK_BTN_CLASS);
                btn.tmRefresh = () => {
                    const row = rowOf();
                    const personId = row?.personEntitlementId?.personId;
                    const entitlementId = row?.personEntitlementId?.entitlementId;
                    const systemId = row?.entitlement?.systemIdentifier;
                    if (systemId && personId) loadManaged(systemId, personId); // (once per person, then kept)
                    const ids = managed.get(managedPair(systemId, personId))?.ids;
                    const off = Boolean(ids && entitlementId) && !ids.has(entitlementId);
                    const title = off ? 'Unlink: HelloID does not manage this entitlement for this person (any more)'
                        : 'Unlink: stop HelloID managing this entitlement for this person';
                    const busy = btn.querySelector('.fa-spin, .fa-check'); // (the result stays as it is for a moment)
                    if (!busy) {
                        if (btn.disabled !== off) btn.disabled = off;
                        // (fully off: no background or border, grey, and no pointer)
                        const look = off ? '.3' : '';
                        if (btn.style.opacity !== look) btn.style.opacity = look;
                        const set = (prop, value) => { if (btn.style[prop] !== value) btn.style[prop] = value; };
                        set('filter', off ? 'grayscale(1)' : '');
                        set('cursor', off ? 'not-allowed' : '');
                        set('background', off ? 'transparent' : '');
                        set('borderColor', off ? 'transparent' : '');
                        set('boxShadow', off ? 'none' : '');
                    }
                    if (btn.title !== title) btn.title = title;
                };
                // (a click on a button that is busy is refused by createActionButton itself)
                cell.addEventListener('mouseenter', () => btn.tmRefresh());
                group.prepend(btn);
                cell.style.setProperty("padding-right", `${8 + 28 * group.children.length}px`, "important");
                btn.tmRefresh();
            });
        });
        document.querySelectorAll(`.${UNLINK_BTN_CLASS}`).forEach(btn => btn.tmRefresh?.());
    }

    // Asks first. True when it is done.
    async function unlinkEntitlement(row) {
        if (!gateway) throw new Error('No request of HelloID seen yet. Reload the page and try again.');
        const personId = row.personEntitlementId?.personId;
        const entitlementId = row.personEntitlementId?.entitlementId;
        const systemId = row.entitlement?.systemIdentifier;
        if (!personId || !entitlementId || !systemId) throw new Error('Could not tell which person, entitlement or system this row is about.');
        const query = new URLSearchParams({ skip: 0, take: SETTINGS.fetchAllTake, systems: systemId, person: personId });
        const granted = (await fetchFromGateway(`${ENFORCED_STATE_PATH}/granted?${query}`))?.pageData ?? [];
        const state = granted.find(s => s.systemId === systemId && s.personEntitlementId?.personId === personId &&
            s.personEntitlementId?.entitlementId === entitlementId);
        const name = row.personRef?.displayName ?? personId;
        if (!state) {
            managed.get(managedPair(systemId, personId))?.ids?.delete(entitlementId);
            await showDialog('Nothing to unlink', `HelloID does not manage this entitlement for ${name} (any more).`);
            refreshUnlinkButtons();
            return false;
        }
        const type = state.entitlement?.type ?? row.entitlement?.type ?? '?';
        const label = `${type}: ${state.entitlementName ?? state.entitlement?.displayName ?? row.entitlement?.displayName ?? '?'}` +
            (state.entitlement?.permissionDefinitionDisplayName ? ` (${state.entitlement.permissionDefinitionDisplayName})` : '');
        const ok = await showDialog(`Unlink ${name}`,
            `HelloID stops managing this entitlement of ${name}:\n\n- ${label}\n\n` +
            (type === 'Account' ? 'As this is the account, its access and permissions are unmanaged too.\n\n' : '') +
            'What it has in the system stays as it is; HelloID no longer changes or removes it.',
            { confirm: true, confirmLabel: 'Unlink', confirmClass: 'btn-warning', confirmIcon: 'fa-solid fa-link-slash' });
        if (!ok) return false;
        await sendToGateway(`${ENFORCED_STATE_PATH}/unmanage/${encodeURIComponent(systemId)}/` +
            encodeURIComponent(state.enforcedStateId), 'POST', {});
        // Disabled after its check mark; the account also covers its access and permissions: read again
        const known = managed.get(managedPair(systemId, personId));
        known?.ids?.delete(entitlementId);
        if (known) known.time = 0;
        loadManaged(systemId, personId);
        return true;
    }

    // --- Person column: persons no longer returned from the source system ---
    // A person that is no longer in HelloID's Persons list gets a warning
    // in the Person column of the Entitlements > History grid and of the
    // target system's Audit Logs grid. The History grid also gets a filter
    // for them. HelloID keeps no date for when a person went, so there is
    // no "since": the warning says only that the person is gone.
    const PERSONS_PATH = '/service/provisioning-integration/api/vault/latest/persons-overview';
    const GONE_WARNING_CLASS = 'tm-person-gone';
    const GONE_FILTER_CLASS = 'tm-person-gone-filter';
    const GONE_FILTER_KEY = 'tm-helloid-person-gone'; // in sessionStorage
    const GONE_TEXT = 'This person is no longer returned from the source system';
    const knownPersons = { ids: null, time: 0, loading: false }; // IDs of the persons in the Persons list

    const goneOnly = () => sessionGet(GONE_FILTER_KEY, false) === true;
    // Unknown (not loaded yet) counts as present
    const personGone = (personId) => Boolean(personId && knownPersons.ids && !knownPersons.ids.has(personId));

    async function loadKnownPersons() {
        if (!gateway || knownPersons.loading || (knownPersons.time && Date.now() - knownPersons.time < CACHE_MAX_AGE_MS)) return;
        knownPersons.loading = true;
        try {
            const query = new URLSearchParams({ skip: 0, take: SETTINGS.fetchAllTake, search: '', cachebust: Date.now() });
            const rows = (await fetchFromGateway(`${PERSONS_PATH}?${query}`))?.pageData;
            if (Array.isArray(rows)) knownPersons.ids = new Set(rows.map(p => p.personId));
        } catch (e) {
            console.warn('[HelloID UX] Could not read the Persons list', e);
        } finally {
            knownPersons.time = Date.now(); // (also after a failure: not again right away)
            knownPersons.loading = false;
        }
        if (knownPersons.ids && goneOnly()) reloadGoneGrids(); // the rows, through the filter
        addPersonGoneWarnings();
    }

    // The last activity of a person (the newest entry of their audit log),
    // as the best date there is: HelloID keeps no date for when the person went
    const PERSON_AUDIT_PATH = (id) => `/api/connectors/shared/audit/person/${encodeURIComponent(id)}?take=20`;
    const lastActivity = new Map(); // person ID -> { time (ms, or null), promise }

    function loadLastActivity(personId) {
        if (!personId || !gateway) return Promise.resolve();
        if (!lastActivity.has(personId)) {
            const entry = { time: null };
            entry.promise = fetchFromGateway(PERSON_AUDIT_PATH(personId)).then(answer => {
                const times = rowsOf(answer).map(row => Date.parse(row?.time)).filter(t => !Number.isNaN(t));
                entry.time = times.length ? Math.max(...times) : null;
            }, (e) => {
                console.warn('[HelloID UX] Could not read the last activity', e);
                lastActivity.delete(personId); // (tried again next time)
            });
            lastActivity.set(personId, entry);
        }
        return lastActivity.get(personId).promise;
    }

    function goneTitle(personId) {
        const time = lastActivity.get(personId)?.time;
        return time == null ? GONE_TEXT
            : `${GONE_TEXT}. Last activity: ${new Date(time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}`;
    }

    // Target system > Audit Logs, with the filter on: all rows, those of
    // persons no longer returned (the persons of the rows are remembered
    // for Unmanage, as the watch on this request is not used now)
    function filterAuditLog(all) {
        rememberAuditPersons(all);
        return knownPersons.ids ? all.filter(row => personGone(row?.person?.personId)) : all;
    }

    function reloadGoneGrids() {
        document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
            if (!GONE_GRIDS.some(c => c.test(gridEl))) return;
            const api = findGridApi(gridEl);
            if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
            else api?.refreshInfiniteCache?.();
        });
    }

    const GONE_GRIDS = [
        // History: header of the column, row -> person ID
        { test: (grid) => location.hash.includes(HISTORY_ROUTE) && hasHeader(grid, HISTORY_GRID), header: 'person',
          personId: (row) => row?.personEntitlementId?.personId },
        // Audit Logs of a target system
        { test: (grid) => Boolean(auditSystemId()) && grid.matches('helloid-audit-log-overview ag-grid-angular'),
          colId: 'person.displayName', personId: (row) => row?.person?.personId },
    ];

    function addPersonGoneWarnings() {
        const onGrid = location.hash.includes(HISTORY_ROUTE) || auditSystemId();
        if (!onGrid) return;
        document.querySelectorAll(AG_GRIDS).forEach(grid => {
            const config = GONE_GRIDS.find(c => c.test(grid));
            if (!config) return;
            const colId = config.colId ?? [...grid.querySelectorAll('.ag-header-cell')]
                .find(h => h.textContent.trim().toLowerCase() === config.header)?.getAttribute('col-id');
            if (!colId) return;
            loadKnownPersons();
            if (!knownPersons.ids) return;
            const api = findGridApi(grid);
            grid.querySelectorAll(`div.ag-body-viewport div[role="row"] div[col-id="${CSS.escape(colId)}"]`).forEach(cell => {
                const group = cell.querySelector(`.${PINNED_CLASS}`); // (after the copy button)
                if (!group) return;
                const index = parseInt(cell.closest('[role="row"]')?.getAttribute('row-index'), 10);
                const row = Number.isNaN(index) ? null : api?.getDisplayedRowAtIndex?.(index)?.data;
                const personId = config.personId(row);
                const gone = personGone(personId);
                let icon = cell.querySelector(`.${GONE_WARNING_CLASS}`);
                if (gone && !icon) {
                    icon = document.createElement('i');
                    icon.className = `fa-solid fa-warning ${GONE_WARNING_CLASS}`;
                    // The width of a button, so the room reserved for the group is right
                    Object.assign(icon.style, { color: '#f0ad4e', width: '26px', textAlign: 'center', alignSelf: 'center', cursor: 'help' });
                    // The last activity is looked up when the pointer comes
                    icon.addEventListener('mouseenter', async () => {
                        const id = icon.dataset.personId;
                        await loadLastActivity(id);
                        if (icon.dataset.personId === id) icon.title = goneTitle(id);
                    });
                    // In the button group, just before the copy button
                    const copy = group.querySelector(`.${COPY_BTN_CLASS}`);
                    if (copy) group.insertBefore(icon, copy);
                    else group.append(icon);
                } else if (!gone && icon) {
                    icon.remove();
                }
                if (gone && icon && icon.dataset.personId !== personId) {
                    icon.dataset.personId = personId;
                    icon.title = goneTitle(personId);
                }
                const width = group.children.length * 28;
                const padding = `${8 + width}px`;
                if (cell.style.getPropertyValue("padding-right") !== padding) cell.style.setProperty("padding-right", padding, "important");
            });
        });
    }

    function updateGoneFilterButtons() {
        const on = goneOnly();
        const color = statusColor[on ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
        const title = on ? `Showing only persons no longer returned from the source system. Click to show all.`
            : 'Show only persons that are no longer returned from the source system';
        document.querySelectorAll(`.${GONE_FILTER_CLASS}`).forEach(btn => {
            if (btn.style.color !== color) btn.style.color = color;
            if (btn.title !== title) btn.title = title;
        });
    }

    // The Person header of the History and Audit Logs grids: a filter button
    function addPersonGoneFilter() {
        if (!location.hash.includes(HISTORY_ROUTE) && !auditSystemId()) return;
        document.querySelectorAll(AG_GRIDS).forEach(grid => {
            const config = GONE_GRIDS.find(c => c.test(grid));
            if (!config || grid.querySelector(`.${GONE_FILTER_CLASS}`)) return;
            const header = [...grid.querySelectorAll('.ag-header-cell')]
                .find(h => (config.colId ? h.getAttribute('col-id') === config.colId
                    : h.textContent.trim().toLowerCase() === config.header));
            if (!header) return;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn btn-default btn-xs ${GONE_FILTER_CLASS}`;
            const icon = document.createElement('i');
            icon.className = 'fa-solid fa-warning';
            btn.appendChild(icon);
            Object.assign(btn.style, { flexShrink: '0', marginLeft: 'auto', order: '1' });
            btn.addEventListener('mousedown', (e) => e.stopPropagation());
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                sessionSet(GONE_FILTER_KEY, !goneOnly());
                updateGoneFilterButtons();
                loadKnownPersons();
                reloadGoneGrids(); // through the filter (or, once the Persons list is in, again)
            });
            (header.querySelector('.ag-header-cell-comp-wrapper') ?? header).appendChild(btn);
            updateGoneFilterButtons();
        });
    }

    // --- Business rules: Clone as a link ---
    // HelloID's Clone copies the rule (a request), then opens the copy.
    // Our link's address is that of the rules page with the rule to copy
    // in it (tm-clone); a page that opens with that address (e.g. in a new
    // tab) makes the copy and goes to it. A normal click is HelloID's own.
    const CLONE_PARAM = 'tm-clone';
    const COPY_RULE_PATH = (id) => `/service/rules/api/rules/copy/${encodeURIComponent(id)}`;

    function addCloneLinks() {
        document.querySelectorAll(`${AG_GRIDS} button[title="Clone rule"]`).forEach(button => {
            if (button.parentElement.querySelector(`.${PAGE_LINK_CLASS}[data-tm-clone]`)) return;
            replaceWithPageLink(button, () => {
                // The rule of the row, from its Edit link (rows are reused)
                const id = button.parentElement.querySelector('a[data-cy="edit-rule"]')
                    ?.getAttribute('href')?.match(/\/edit\/([^/?#]+)/)?.[1];
                return id ? `#/business/rules?${CLONE_PARAM}=${encodeURIComponent(id)}` : null;
            }, 'Clone rule', 'fa-regular fa-clone');
            button.nextElementSibling.dataset.tmClone = '1';
        });
    }

    // A page opened with a rule to copy: once HelloID's own requests are
    // seen (for the login), copy it and open the copy
    let cloning = false;
    async function openPendingClone() {
        const [route, query = ''] = location.hash.split('?');
        const ruleId = new URLSearchParams(query).get(CLONE_PARAM);
        if (!ruleId || !gateway || cloning) return;
        cloning = true;
        history.replaceState(null, '', route); // not again on a reload
        try {
            const answer = await sendToGateway(COPY_RULE_PATH(ruleId), 'PUT', {});
            const newId = typeof answer === 'string' ? answer : answer?.ruleId ?? answer?.id;
            if (!newId) throw new Error('HelloID made the copy, but did not say which rule it is. Find it in the list of rules.');
            location.hash = `#/business/rules/edit/${encodeURIComponent(newId)}`;
        } catch (e) {
            console.warn('[HelloID UX] Clone failed', e);
            await showDialog('Clone rule: failed', error(String(e?.message ?? e)));
        } finally {
            cloning = false;
        }
    }

    // Source and notification systems: Configure on the tiles
    function addTileLinks() {
        TILE_LINKS.forEach(({ tile: selector, ids, page }) => {
            document.querySelectorAll(selector).forEach(tile => {
                if (tile.querySelector(`.${PAGE_LINK_CLASS}`)) return;
                const configureBtn = tile.querySelector('button[title="configure" i]');
                if (!configureBtn) return;
                const name = () => {
                    const heading = tile.querySelector('h5.card-title');
                    return (heading?.title || heading?.textContent || '').trim();
                };
                replaceWithPageLink(configureBtn, () => {
                    const id = ids.get(name());
                    return id ? `${page}${encodeURIComponent(id)}` : null;
                });
            });
        });
    }

    // Target system > Entitlements tab and Persons > Rules tab: the wrench
    // of each rule. The rule of a row comes from the grid, at the moment
    // the link is used.
    function addRuleLinks() {
        const personRules = location.hash.includes(PERSON_RULES_ROUTE);
        if (!isEntitlementsPage() && !personRules) return;
        document.querySelectorAll(`${AG_GRIDS} helloid-ag-template-renderer button`).forEach(button => {
            if (!button.querySelector('i.fa-wrench') || button.parentElement.querySelector(`.${PAGE_LINK_CLASS}`)) return;
            // (Persons has more grids: only the one with the rules)
            if (personRules && !hasHeader(button.closest(AG_GRIDS), PERSON_RULES_GRID)) return;
            replaceWithPageLink(button, () => {
                const index = parseInt(button.closest('[role="row"]')?.getAttribute('row-index'), 10);
                const grid = button.closest(AG_GRIDS);
                const ruleId = Number.isNaN(index) || !grid ? null
                    : findGridApi(grid)?.getDisplayedRowAtIndex?.(index)?.data?.ruleId;
                return ruleId ? `#/business/rules/edit/${encodeURIComponent(ruleId)}` : null;
            }, 'Edit rule');
        });
    }

    function addPageLinks() {
        addTileLinks();
        addRuleLinks();
    }

    // --- Target systems overview: tiles (copy and export buttons) ---
    function addSystemTileCopyButtons() {
        document.querySelectorAll('helloid-provisioning-system-tile').forEach(tile => {
            const configureBtn = tile.querySelector('button[title="configure" i]');
            if (!configureBtn) return;

            // The name at click time: HelloID may reuse a tile for another system
            const name = () => tile.querySelector('h5')?.innerText.trim() ?? '';
            if (tile.querySelector(`.${COPY_BTN_CLASS}`)) {
                // Buttons of extensions that came after ours
                const present = [...tile.querySelectorAll('[data-tm-extension]')].map(el => el.dataset.tmExtension);
                configureBtn.before(...createExtensionButtons(name, configureBtn.className, present));
                return;
            }

            configureBtn.before(
                createCopyButton(name, configureBtn.className),
                createExportButton(name, configureBtn.className),
                createExportButton(name, configureBtn.className, EXPORT_KINDS.granted),
                createExportButton(name, configureBtn.className, EXPORT_KINDS.migration),
                ...createExtensionButtons(name, configureBtn.className),
            );
            // HelloID's own Configure button is hidden, and stands in for
            // a normal click on our link (see createPageLink)
            replaceWithPageLink(configureBtn, () => systemUrl(name()));
        });
        // (HelloID may have put another system in a tile)
        refreshExportButtons();
        updateRuleFlags();
    }

    // --- Business rules: name columns in grids ---
    // Grids (by their host element) and the column that gets a copy
    // button: by column ID, or by header text when the ID isn't known.
    // route: only on pages with this in their address (for hosts that
    // are used on many pages). Without host: any grid on that page.
    // requires: only grids that also have a column with this header.
    // columns: for a grid without headers, the columns by their place
    // (the first one is 1).
    const NAME_COLUMNS = [
        // Entitlements tab, of the selected entitlement: its rules (the
        // second and third column) and its persons (a single column)
        { host: 'helloid-rule-entitlement-grid', columns: [2, 3] },
        { host: 'helloid-persons-in-rule', header: null },
        // Entitlements tab: the entitlements themselves
        ...['System', 'Entitlement'].map(header => ({ host: 'helloid-entitlement-grid', header })),
        { host: 'helloid-rules-grid', colId: 'name' },          // Rules tab
        // Its persons: a single column without a header, so any column
        { host: 'helloid-stored-persons-in-rule', header: null },
        // Entitlements tab, details of the selected entitlement
        { host: 'helloid-entitlement-details', colId: 'name' }, // its Rules tab
        { host: 'helloid-entitlement-details', header: 'Person' }, // its Persons tab
        // Evaluations: actions of the selected evaluation
        ...['System', 'Person', 'Entitlement name'].map(header => (
            { host: 'helloid-tab-control', header, route: EVALUATIONS_ROUTE })),
        // Entitlements: Granted and History tabs (History calls it "Entitlement")
        ...['System', 'Person', 'Entitlement name', 'Entitlement'].map(header => (
            { header, route: ENTITLEMENTS_ROUTE })),
        // Persons > Audit logs
        ...['System', 'Message'].map(header => ({ header, route: AUDIT_LOGS_ROUTE })),
        // Notifications > Configurations
        ...['Name', 'System'].map(header => ({ header, route: NOTIFICATIONS_ROUTE })),
        // Persons > Rules
        { header: 'Name', route: PERSON_RULES_ROUTE, requires: PERSON_RULES_GRID },
        // Logging tab (Empty, Origin, Time, Message): the message of each row
        { header: 'Message', route: 'tab=Logging', requires: 'Origin' },
    ];

    const headerTexts = (grid) => [...grid.querySelectorAll('.ag-header-cell')]
        .map(h => h.textContent.trim().toLowerCase());
    const hasHeader = (grid, header) => !header || headerTexts(grid).includes(header.toLowerCase());

    // Body cells of the name columns, in all grids on the page
    function nameCells() {
        const here = NAME_COLUMNS.filter(c => !c.route || location.hash.includes(c.route));
        return here.flatMap(({ host, colId, header, requires, columns }) =>
            [...document.querySelectorAll(`${host ?? ''} ag-grid-angular`)].flatMap(grid => {
                if (!hasHeader(grid, requires)) return [];
                const rows = 'div.ag-body-viewport div[role="row"]';
                // By place: as the grid numbers its cells, or else in
                // the order they are in the row
                if (columns) {
                    return [...grid.querySelectorAll(rows)].flatMap(row => {
                        const cells = [...row.querySelectorAll('div[col-id]')];
                        const numbered = cells.some(c => c.hasAttribute('aria-colindex'));
                        return columns.map(n => (numbered
                            ? cells.find(c => c.getAttribute('aria-colindex') === String(n))
                            : cells[n - 1])).filter(Boolean);
                    });
                }
                // Any column: the grid may have no header at all
                if (!colId && header == null) return [...grid.querySelectorAll(`${rows} div[col-id]`)];
                const ids = colId ? [colId]
                    : [...grid.querySelectorAll('.ag-header-cell')]
                        .filter(h => h.textContent.trim().toLowerCase() === header.toLowerCase())
                        .map(h => h.getAttribute('col-id'));
                return ids.flatMap(id => [...grid.querySelectorAll(
                    `${rows} div[col-id="${CSS.escape(id)}"]`)]);
            }));
    }

    // Text of the cell without our own button. Cells with a second,
    // smaller line (a description under the name): only the first line.
    // A person shown with a circle of initials in front: only the name.
    function cellTextWithout(cell, btn) {
        const username = cell.querySelector('.username-with-icon .username');
        if (username) return username.innerText ?? username.textContent;
        const firstLine = cell.querySelector('.truncate-ellipse');
        if (firstLine) return firstLine.innerText ?? firstLine.textContent;
        return [...cell.childNodes]
            .filter(n => n !== btn)
            .map(n => n.innerText ?? n.textContent)
            .join('');
    }

    function addRuleGridCopyButtons() {
        nameCells().forEach(cell => {
            if (cell.querySelector(`.${COPY_BTN_CLASS}`)) return;

            const btn = createCopyButton(
                (b) => cellTextWithout(cell, b),
                'btn btn-default btn-xs'
            );

            // Show the full name on hover. Set at hover time, since the
            // grid recycles cells while scrolling.
            cell.addEventListener('mouseenter', () => {
                cell.title = cellTextWithout(cell, btn).trim();
            });

            pinButtons(cell, btn);
        });
    }

    const PINNED_CLASS = 'tm-pinned-buttons';

    // Pin one or more small buttons to the right edge of a cell
    function pinButtons(cell, ...buttons) {
        const group = document.createElement('span');
        group.className = PINNED_CLASS;
        Object.assign(group.style, {
            position: 'absolute',
            right: '4px',
            top: '50%',
            transform: 'translateY(-50%)',
            display: 'flex',
            gap: '2px',
        });
        group.append(...buttons);

        // Positioning context for the buttons, unless the cell already is
        // one (AG Grid cells; sticky list headers). The list's own cells
        // get it from the CSS, as they aren't on the page yet here.
        if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';

        // Reserve room so long names end in "..." before the buttons
        cell.style.setProperty("padding-right", `${8 + 28 * buttons.length}px`, "important");

        cell.appendChild(group);
    }

    function addCopyButtons() {
        addSystemTileCopyButtons();
        addRuleGridCopyButtons();
    }

    // =====================================================================
    // Target systems overview: list view
    // =====================================================================
    // Shows the target system tiles as a table: one row per system, with
    // resizable columns and a search on name. The tiles stay on the page
    // (hidden) and are the data source: the list is rebuilt whenever
    // HelloID updates them, and the list's Configure button clicks the
    // tile's own button. A toggle switches back to the tiles.

    const SYSTEM_TILE = 'helloid-provisioning-system-tile';
    const SYSTEM_LIST_CLASS = 'tm-system-list';
    const RESIZE_HANDLE_CLASS = 'tm-col-resize';
    const VIEW_KEY = 'systemsView'; // 'list' or 'tiles'

    // Shorter column headers for some of the tile's labels
    const LABEL_RENAMES = {};

    // Labels of the tile that get no column: "Actions completed" is the
    // same number as the total of the recent actions (the (i) column)
    const HIDDEN_LABELS = new Set(['Actions completed']);

    // Starting widths (px); the name column takes the remaining space,
    // but never less than nameMin. The info columns (Summary since, ...)
    // start small and grow to their widest header or value.
    const COLUMN_WIDTHS = { nameMin: 250, info: 40, progress: 120, action: 45 };

    // Info columns shown centered, without "..." (after LABEL_RENAMES)
    const CENTERED_LABELS = new Set();

    // Recent action columns: order and header icon. The tiles use the same
    // icon for several actions; these tell them apart. Actions not listed
    // here come after these, with the tile's own icon.
    const ACTION_COLUMNS = [
        { name: 'Grant account',     icon: 'fa-solid fa-user-plus' },
        { name: 'Update account',    icon: 'fa-solid fa-user-pen' },
        { name: 'Revoke account',    icon: 'fa-solid fa-user-xmark' },
        { name: 'Enable account',    icon: 'fa-solid fa-unlock' },
        { name: 'Disable account',   icon: 'fa-solid fa-lock' },
        { name: 'Grant permission',  icon: 'fa-regular fa-square-check' },
        { name: 'Update permission', icon: 'fa-regular fa-pen-to-square' },
        { name: 'Revoke permission', icon: 'fa-regular fa-square-xmark' },
    ];

    const FIT_CLASS = 'tm-fit'; // header of a column that fits its content

    // Symbols HelloID shows next to a system's name. Each gets a filter
    // button in the Name header: grey = off, black = only systems with
    // that symbol (same colors as the Entitlements filters). With several
    // on, a system needs any of them.
    // The last two are our own symbols (see "Warnings about business
    // rules"): text instead of an icon class. Extensions add theirs after
    // these, with titleFor (see "Extensions").
    const SYSTEM_FLAGS = [
        { key: 'warning',  icon: 'fa-solid fa-warning',   match: '.fa-warning',   label: 'systems with warnings' },
        { key: 'v1',       text: '⛓️‍💥', match: '.tm-flag-v1',
            label: 'PowerShell v1 systems that business rules still use' },
        { key: 'unused',   text: '🏁', match: '.tm-flag-unused',
            label: 'enabled systems that no business rule uses' },
        { key: 'disabled', icon: 'fa-solid fa-power-off', match: '.fa-power-off', label: 'disabled systems' },
    ];
    const FLAG_FILTERS_KEY = 'tm-helloid-system-flags'; // in sessionStorage

    const activeFlags = () => {
        const flags = sessionGet(FLAG_FILTERS_KEY, []);
        return Array.isArray(flags) ? flags : [];
    };

    // Keys of the SYSTEM_FLAGS shown on a tile
    function tileFlags(tile) {
        const extras = tile.querySelector('h5.system-header')?.parentElement?.nextElementSibling;
        return SYSTEM_FLAGS.filter(f => extras?.querySelector(f.match)).map(f => f.key);
    }

    const matchesFlags = (flags, active) => !active.length || active.some(k => flags.includes(k));

    // Sortable columns: the name, and these info columns (dates). Each has
    // a sort button in its header: an up-down arrows icon (not sorted on this column), ▼ or ▲.
    // HelloID's own order is by name, ascending: that's the default.
    const SORTABLE_LABELS = new Set(['Summary since', 'Last updated']);
    const NAME_SORT_KEY = 'name';
    const DEFAULT_SORT = Object.freeze({ column: NAME_SORT_KEY, dir: 'asc' });
    const SORT_KEY = 'tm-helloid-system-sort'; // in sessionStorage: { column, dir }, null = default

    const getSort = () => {
        const sort = sessionGet(SORT_KEY, null);
        return isPlainObject(sort) && sort.column && sort.dir ? sort : null;
    };
    const effectiveSort = () => getSort() ?? DEFAULT_SORT;

    // Dates like "04/09/2026, 7:26" or "4/9/26 7:26 PM" (or year first)
    const DATE_RE = /(\d{1,4})\D(\d{1,2})\D(\d{2,4})(?:\D+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap])?\.?m?\.?)?/i;

    // Day-month or month-day: from the dates themselves when one gives it
    // away (a number above 12), otherwise from the browser's locale
    function detectDateOrder(values) {
        for (const value of values) {
            const m = value.match(DATE_RE);
            if (!m || m[1].length === 4) continue;
            if (+m[1] > 12) return 'dmy';
            if (+m[2] > 12) return 'mdy';
        }
        const parts = new Intl.DateTimeFormat().formatToParts(new Date(2000, 11, 31))
            .map(p => p.type).filter(t => t === 'day' || t === 'month');
        return parts[0] === 'month' ? 'mdy' : 'dmy';
    }

    // Timestamp, or null for no date (e.g. "-")
    function parseDate(text, order) {
        const m = text.match(DATE_RE);
        if (!m) return null;
        const [, a, b, c, hour = '0', minute = '0', second = '0', ampm] = m;
        let [year, month, day] = a.length === 4 ? [a, b, c]
            : order === 'mdy' ? [c, a, b]
            : [c, b, a];
        year = +year < 100 ? 2000 + +year : +year;
        let h = +hour;
        if (ampm) h = (h % 12) + (/p/i.test(ampm) ? 12 : 0);
        return new Date(year, month - 1, +day, h, +minute, +second).getTime();
    }

    // Sort button. The first click on a date sorts descending, on the name
    // ascending (the default); every next click reverses the direction.
    // Back to the default: sort on the name. The look is updated in
    // applySystemsView().
    function createSortButton(key) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-default btn-xs';
        btn.dataset.sort = key;
        // Fixed width: the icon and ▲/▼ differ in width
        Object.assign(btn.style, {
            width: '22px',
            paddingLeft: '0',
            paddingRight: '0',
            textAlign: 'center',
        });
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const current = effectiveSort();
            let next = current.column !== key
                ? { column: key, dir: key === NAME_SORT_KEY ? 'asc' : 'desc' }
                : { column: key, dir: current.dir === 'desc' ? 'asc' : 'desc' };
            // Name ascending is the default; stored as "no sort"
            if (next?.column === DEFAULT_SORT.column && next.dir === DEFAULT_SORT.dir) next = null;
            sessionSet(SORT_KEY, next);
            applySystemsView();
        });
        return btn;
    }

    // What a sort button shows: the up-down arrows icon. Not sorted on its
    // column: both arrows the same. Sorted: the duotone version, with the
    // arrow of the direction dark and the other one light. Without the
    // duotone font on the page: ▲ or ▼ instead.
    const SORT_ICON = 'fa-arrow-down-arrow-up';
    // The direction of the arrow that the duotone icon shows dark by
    // default (its "primary" layer); fa-swap-opacity shows the other dark
    const SORT_ICON_PRIMARY = 'asc';

    let duotoneFont; // is there a Font Awesome duotone font? Remembered once found
    const hasDuotoneFont = () =>
        duotoneFont ||= [...document.fonts].some(f => /duotone/i.test(f.family));

    function setSortIndicator(btn, dir) {
        if (dir && !hasDuotoneFont()) {
            setText(btn, dir === 'asc' ? '▲' : '▼');
            return;
        }
        const className = !dir ? `fa-solid ${SORT_ICON}`
            : `fa-duotone ${SORT_ICON}${dir === SORT_ICON_PRIMARY ? '' : ' fa-swap-opacity'}`;
        let icon = btn.querySelector('i');
        if (!icon) {
            icon = document.createElement('i');
            btn.replaceChildren(icon);
        }
        if (icon.className !== className) icon.className = className;
    }

    // Put the rows in the chosen order. By name: HelloID's order (which is
    // by name), or exactly that reversed. By date: empty values (no date)
    // always last, ties in HelloID's order. Only touches the DOM when the
    // order changes.
    function sortSystemRows(table) {
        const tbody = table.querySelector('tbody');
        const rows = [...tbody.children];
        const sort = effectiveSort();
        const byName = sort.column === NAME_SORT_KEY;
        const column = byName ? -1
            : [...table.querySelectorAll('thead th')].findIndex(th => th.dataset.sortKey === sort.column);

        const sorted = [...rows].sort((a, b) => {
            const ia = +a.dataset.index;
            const ib = +b.dataset.index;
            if (byName) return sort.dir === 'desc' ? ib - ia : ia - ib;
            if (column >= 0) {
                const va = a.children[column]?.dataset.sortValue ?? '';
                const vb = b.children[column]?.dataset.sortValue ?? '';
                if (!va !== !vb) return va ? -1 : 1;
                if (va) {
                    const c = Number(va) - Number(vb);
                    if (c) return sort.dir === 'desc' ? -c : c;
                }
            }
            return ia - ib;
        });

        if (sorted.some((tr, i) => tr !== rows[i])) tbody.append(...sorted);
    }

    let systemList = null; // { container, wrapper, table, search, count, observer, signature, headSignature }

    const isListView = () => GM_getValue(VIEW_KEY, 'list') === 'list';
    const uniqueBy = (arr, key) => [...new Map(arr.map(x => [key(x), x])).values()];

    // --- Warnings about business rules ---
    // Two symbols of our own next to a system's name, where HelloID shows
    // its warnings:
    //   v1:     a PowerShell v1 system (deprecated) that business rules
    //           still have entitlements of: those rules need another system
    //   unused: an enabled system that no business rule has an entitlement
    //           of: it can be disabled or removed
    // They are put on the tiles; the list copies the symbols of the tiles,
    // and the filter buttons find them there (see SYSTEM_FLAGS).
    // The number of rules comes from HelloID's overview of the rules of a
    // system: one request per system, a few at a time, in the background.
    // The numbers are kept as long as the grids' cache, also when going
    // to other pages and back.
    const RULE_FLAG_CLASS = 'tm-system-flag';
    const systemRules = new Map(); // system ID -> { count (null: could not be read), time }
    const rulesProgress = { loading: false, pending: 0 };

    const tileName = (tile) => tile.querySelector('h5.system-header')?.textContent.trim() ?? '';
    const tileExtras = (tile) => tile.querySelector('h5.system-header')?.parentElement?.nextElementSibling;

    // Reads the numbers that are missing or old, for the systems on the page
    async function loadSystemRules() {
        if (!gateway || rulesProgress.loading) return;
        rulesProgress.loading = true;
        try {
            // Until nothing is left: HelloID may add tiles meanwhile
            while (await loadSystemRulesOnce());
        } finally {
            rulesProgress.loading = false;
            rulesProgress.pending = 0;
            updateRulesInfo();
        }
    }

    let systemsListRead = 0; // when we last read the list of systems ourselves

    // false: nothing to read (any more)
    async function loadSystemRulesOnce() {
        const isOld = (system) => {
            const known = systemRules.get(system.systemId);
            return !known || Date.now() - known.time > CACHE_MAX_AGE_MS;
        };
        const names = [...document.querySelectorAll(SYSTEM_TILE)].map(tileName).filter(Boolean);
        // Systems on the page that HelloID's own list of systems didn't
        // have (it may come in parts): read the whole list
        if (names.some(name => !systemEntries.has(name)) && Date.now() - systemsListRead > CACHE_MAX_AGE_MS) {
            systemsListRead = Date.now();
            await fetchSystems().catch(e => console.warn('[HelloID UX] Could not read the list of systems', e));
        }
        const systems = uniqueBy(names.map(name => systemEntries.get(name)).filter(s => s?.systemId), s => s.systemId)
            .filter(isOld);
        if (!systems.length) return false;

        rulesProgress.pending = systems.length;
        updateRulesInfo();
        for (let i = 0; i < systems.length; i += USED_BY_BATCH) {
            await Promise.all(systems.slice(i, i + USED_BY_BATCH).map(async (system) => {
                let count = null;
                try {
                    const overview = await fetchFromGateway(
                        `/api/connectors/shared/rules/published/${encodeURIComponent(system.systemId)}` +
                        `/entitlements-overview?skip=0&take=${SETTINGS.fetchAllTake}`);
                    // Only the rules that have an entitlement for this system
                    count = (overview.pageData ?? [])
                        .filter(r => RULE_ENTITLEMENT_FIELDS.some(f => r[f] === true)).length;
                } catch (e) {
                    console.warn(`[HelloID UX] Could not read the business rules of "${system.displayName}"`, e);
                }
                systemRules.set(system.systemId, { count, time: Date.now() });
                rulesProgress.pending--;
            }));
            updateRulesInfo();
            updateRuleFlags(); // the list follows the tiles
        }
        return true;
    }

    // Next to the number of systems: how many are still being checked
    function updateRulesInfo() {
        if (!systemList) return;
        const { pending } = rulesProgress;
        setText(systemList.checking, pending > 0
            ? `Checking the business rules of ${pending} more system${pending === 1 ? '' : 's'}...` : '');
    }

    // Which of our symbols a tile should have: key -> text on hover
    function ruleFlagsFor(tile) {
        const system = systemEntries.get(tileName(tile));
        const count = systemRules.get(system?.systemId)?.count;
        if (typeof count !== 'number') return {};
        if (count > 0) {
            return system.templateIdentifier !== POWERSHELL_V1 ? {} : {
                v1: `PowerShell v1 system (deprecated) that ${count} business rule${count === 1 ? ' still has' : 's still have'} ` +
                    'entitlements of. Migrate it to PowerShell v2, or take it out of those rules.',
            };
        }
        const disabled = tileExtras(tile)?.querySelector('.fa-power-off');
        return disabled ? {} : {
            unused: 'No business rule has an entitlement of this system. Disable or remove it when it is no longer needed.',
        };
    }

    // Which symbols of extensions a tile should have: key -> text on hover
    function extensionFlagsFor(tile) {
        const system = systemEntries.get(tileName(tile));
        return Object.fromEntries(SYSTEM_FLAGS.filter(f => f.titleFor).map(flag => {
            try {
                return [flag.key, flag.titleFor(system)];
            } catch (e) {
                console.warn(`[HelloID UX] Extension symbol "${flag.key}" failed`, e);
                return [flag.key, null];
            }
        }));
    }

    // Puts our symbols (and those of extensions) on the tiles, and takes
    // away the ones that no longer apply. Only touches the page when
    // something differs.
    function updateRuleFlags() {
        document.querySelectorAll(SYSTEM_TILE).forEach(tile => {
            const extras = tileExtras(tile);
            if (!extras) return;
            const wanted = { ...ruleFlagsFor(tile), ...extensionFlagsFor(tile) };
            SYSTEM_FLAGS.filter(f => f.text).forEach(flag => {
                let symbol = extras.querySelector(flag.match);
                const title = wanted[flag.key];
                if (!title) {
                    symbol?.remove();
                    return;
                }
                if (!symbol) {
                    symbol = document.createElement('span');
                    symbol.className = `${RULE_FLAG_CLASS} ${flag.match.slice(1)}`;
                    symbol.textContent = flag.text;
                    symbol.style.cursor = 'default';
                    extras.appendChild(symbol);
                }
                if (symbol.title !== title) symbol.title = title;
            });
        });
    }

    // Everything shown on a tile, read from its DOM
    function readTile(tile) {
        const nameEl = tile.querySelector('h5.system-header');

        // "Summary since:", "Last updated:", ... label/value pairs
        const info = [];
        tile.querySelectorAll('.card-body small').forEach(label => {
            const text = label.textContent.trim();
            const value = label.nextElementSibling;
            if (text.endsWith(':') && value?.tagName === 'SMALL') {
                info.push({ label: text.slice(0, -1), value: value.textContent.trim() });
            }
        });

        const actions = [...tile.querySelectorAll('.recent-actions .badge')].map(badge => {
            const texts = badge.querySelector('.flex-col')?.children ?? [];
            // Status icon on the right of the badge, e.g. the green check
            // "Action(s) are completed"
            const status = badge.querySelector('.justify-end i');
            return {
                name: texts[0]?.textContent.trim() ?? '',
                count: texts[1]?.textContent.trim() ?? '',
                icon: badge.querySelector('i.fa-fw')?.className ?? '',
                statusTitle: status?.title ?? '',
                // Its color (text-success, ...), used for the number
                statusClass: [...(status?.classList ?? [])].filter(c => c.startsWith('text-')).join(' '),
            };
        });

        return {
            name: nameEl?.textContent.trim() ?? '',
            // Extra symbols next to the name (warning, disabled)
            extras: nameEl?.parentElement?.nextElementSibling ?? null,
            flags: tileFlags(tile),
            icon: tile.querySelector('helloid-connector-icon img')?.src ?? '',
            info,
            progress: tile.querySelector('circle-progress tspan')?.textContent.trim() ?? '',
            progressColor: tile.querySelector('circle-progress path')?.getAttribute('stroke') ?? '',
            actions,
            // "Recent actions" and the explanation behind its (i) icon
            recentLabel: tile.querySelector('.recent-actions > span strong')?.textContent.trim() ?? '',
            recentInfo: tile.querySelector('.recent-actions > span i')?.title ?? '',
        };
    }

    // Changes when anything shown in the list changes
    function systemsSignature(rows) {
        return JSON.stringify(rows.map(r => [
            r.name, r.icon, r.info, r.progress, r.progressColor, r.extras?.innerHTML, r.actions,
        ]));
    }

    function columnModel(rows) {
        const withRecent = rows.find(r => r.recentLabel);
        const position = (name) => {
            const i = ACTION_COLUMNS.findIndex(c => c.name === name);
            return i === -1 ? ACTION_COLUMNS.length : i;
        };
        return {
            infoLabels: [...new Set(rows.flatMap(r => r.info.map(i => i.label)))]
                .filter(label => !HIDDEN_LABELS.has(label)),
            // Sorted like ACTION_COLUMNS (stable, so unknown actions keep
            // the tiles' order), with our icons
            actions: uniqueBy(rows.flatMap(r => r.actions), a => a.name)
                .sort((a, b) => position(a.name) - position(b.name))
                .map(a => ({
                    name: a.name,
                    icon: ACTION_COLUMNS.find(c => c.name === a.name)?.icon ?? a.icon,
                })),
            recentLabel: withRecent?.recentLabel || 'Recent actions',
            recentInfo: withRecent?.recentInfo ?? '',
            dateOrder: detectDateOrder(rows.flatMap(r => r.info
                .filter(i => SORTABLE_LABELS.has(i.label)).map(i => i.value))),
        };
    }

    // --- Column resizing ---

    // Before the first resize: fix every column at its current width, so
    // dragging one column doesn't redistribute the others
    function freezeColumnWidths(table) {
        if (table.dataset.frozen) return;
        const cols = [...table.querySelectorAll('col')];
        const ths = [...table.querySelectorAll('thead th')];
        cols.forEach((col, i) => { col.style.width = `${ths[i].offsetWidth}px`; });
        table.dataset.frozen = '1';
        // From now on the column widths decide
        updateTableWidth(table);
    }

    function updateTableWidth(table) {
        const total = [...table.querySelectorAll('col')]
            .reduce((sum, col) => sum + parseFloat(col.style.width || 0), 0);
        table.style.width = `${total}px`;
    }

    // Until the first resize: full width, but always room for the names;
    // on narrow screens the table scrolls sideways. (min-width doesn't
    // work reliably on tables, so this goes in width itself.)
    function setAutoTableWidth(table) {
        const fixed = [...table.querySelectorAll('col')].slice(1) // all but the name
            .reduce((sum, col) => sum + parseFloat(col.style.width || 0), 0);
        table.style.width = `max(100%, ${fixed + COLUMN_WIDTHS.nameMin}px)`;
    }

    // Width a cell needs for its text on one line, plus its padding (which
    // includes the room reserved for pinned buttons). The text is measured
    // as laid out in the cell: the "..." is only drawn over that, so this is
    // the full width, also when cut off. (scrollWidth leaves out the right
    // padding then.)
    const measureRange = document.createRange();

    function neededWidth(cell) {
        let textWidth = 0;
        cell.childNodes.forEach(n => {
            if (n.nodeType !== Node.TEXT_NODE || !n.textContent.trim()) return;
            measureRange.selectNodeContents(n);
            textWidth += measureRange.getBoundingClientRect().width;
        });
        const style = getComputedStyle(cell);
        const extra = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth']
            .reduce((sum, p) => sum + (parseFloat(style[p]) || 0), 0);
        return Math.ceil(textWidth + extra) + 2; // +2: rounding
    }

    // Line the header buttons up with the header text: the text doesn't sit
    // in the middle of the cell, so centering the buttons on the cell puts
    // them off. Measure where the buttons actually are and move them by the
    // difference, which also covers any margins HelloID's button styles add.
    function alignHeaderButtons(table) {
        table.querySelectorAll('thead th').forEach(th => {
            const group = th.querySelector(`.${PINNED_CLASS}`);
            const button = group?.querySelector('button');
            const text = [...th.childNodes]
                .find(n => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
            if (!button || !text) return;
            measureRange.selectNodeContents(text);
            const textRect = measureRange.getBoundingClientRect();
            const buttonRect = button.getBoundingClientRect();
            if (!textRect.height || !buttonRect.height) return; // not visible
            const delta = (textRect.top + textRect.height / 2) - (buttonRect.top + buttonRect.height / 2);
            if (Math.abs(delta) < 0.5) return;
            // offsetTop: the current "top" in px (transforms not included)
            group.style.top = `${Math.round((group.offsetTop + delta) * 2) / 2}px`;
        });
    }

    // Widen the fit-to-content columns to their widest header or value.
    // Skipped once the user resized a column, and while the list is hidden
    // (nothing to measure).
    function fitColumnsToContent(table) {
        if (table.dataset.frozen || !table.offsetParent) return;
        const cols = [...table.querySelectorAll('col')];
        const rows = [...table.querySelectorAll('tbody tr')];
        let changed = false;
        table.querySelectorAll('thead th').forEach((th, i) => {
            if (!th.classList.contains(FIT_CLASS)) return;
            const cells = [th, ...rows.map(r => r.children[i]).filter(Boolean)];
            const needed = Math.max(...cells.map(neededWidth));
            if (!needed) return;
            if (needed > (parseFloat(cols[i].style.width) || 0)) {
                cols[i].style.width = `${needed}px`;
                changed = true;
            }
        });
        if (changed) setAutoTableWidth(table);
    }

    function addResizeHandle(table, th, index) {
        const handle = document.createElement('div');
        handle.className = RESIZE_HANDLE_CLASS;
        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            freezeColumnWidths(table);
            const col = table.querySelectorAll('col')[index];
            const startX = e.clientX;
            const startWidth = parseFloat(col.style.width);

            const onMove = (ev) => {
                col.style.width = `${Math.max(30, startWidth + ev.clientX - startX)}px`;
                updateTableWidth(table);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', () => {
                document.removeEventListener('mousemove', onMove);
            }, { once: true });
        });
        th.appendChild(handle);
    }

    // --- Table ---

    function buildSystemsHead(table, model) {
        table.querySelector('colgroup')?.remove();
        table.querySelector('thead')?.remove();
        delete table.dataset.frozen;

        // Column widths
        const colgroup = document.createElement('colgroup');
        const hasActions = model.actions.length > 0;
        const widths = [
            ...model.infoLabels.map(() => COLUMN_WIDTHS.info),
            COLUMN_WIDTHS.progress,
            ...(hasActions ? [COLUMN_WIDTHS.action] : []), // recent actions total
            ...model.actions.map(() => COLUMN_WIDTHS.action),
        ];
        [null, ...widths].forEach(w => { // null: name, takes the remaining space
            const col = document.createElement('col');
            if (w) col.style.width = `${w}px`;
            colgroup.appendChild(col);
        });
        const th = (content, title) => {
            const cell = document.createElement('th');
            if (content instanceof Node) cell.appendChild(content);
            else cell.textContent = content ?? '';
            if (title) cell.title = title;
            return cell;
        };
        // Header with only an icon; the title shows on hover
        const iconTh = (iconClass, title) => {
            const icon = document.createElement('i');
            icon.className = iconClass;
            const cell = th(icon, title);
            cell.classList.add('tm-center');
            return cell;
        };

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');

        // Name, with the symbol filter and sort buttons pinned right
        const nameTh = th('Name');
        nameTh.dataset.sortKey = NAME_SORT_KEY;
        pinButtons(nameTh, ...SYSTEM_FLAGS.map(createFlagButton), createSortButton(NAME_SORT_KEY));
        nameTh.style.paddingRight = '140px'; // room for the buttons; set to what they need in applySystemsView()
        headRow.appendChild(nameTh);
        model.infoLabels.forEach(l => {
            const label = LABEL_RENAMES[l] ?? l;
            const cell = th(label, l);
            cell.classList.add(FIT_CLASS);
            if (CENTERED_LABELS.has(label)) cell.classList.add('tm-center');
            if (SORTABLE_LABELS.has(l)) {
                // The button's room is reserved as padding, so fitting the
                // column to its header makes room for the button too
                cell.dataset.sortKey = l;
                pinButtons(cell, createSortButton(l));
            }
            headRow.appendChild(cell);
        });
        headRow.appendChild(th('Progress'));
        if (hasActions) {
            // Recent actions: (i) icon, with the tile's explanation on hover
            const info = [model.recentLabel, model.recentInfo].filter(Boolean).join('\n\n');
            headRow.appendChild(iconTh('fa-solid fa-info-circle', info));
        }
        model.actions.forEach(a => headRow.appendChild(iconTh(a.icon, a.name)));
        thead.appendChild(headRow);

        [...headRow.children].forEach((cell, i) => addResizeHandle(table, cell, i));

        table.prepend(colgroup, thead);
        setAutoTableWidth(table);
    }

    // Filter button for one of the SYSTEM_FLAGS; its look and count are
    // updated in applySystemsView()
    function createFlagButton(flag) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-default btn-xs';
        btn.dataset.flag = flag.key;
        const icon = document.createElement('i');
        if (flag.icon) icon.className = flag.icon;
        else Object.assign(icon, { textContent: flag.text }).style.fontStyle = 'normal';
        btn.append(icon, ' ', document.createElement('span'));
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const active = activeFlags();
            sessionSet(FLAG_FILTERS_KEY, active.includes(flag.key)
                ? active.filter(k => k !== flag.key)
                : [...active, flag.key]);
            applySystemsView();
        });
        return btn;
    }

    // --- Export of a system's configuration ---
    // The Export button (list and tiles) saves what HelloID knows about one
    // target system in a single JSON file: its configuration, what its
    // type adds to that (e.g. the scripts of a PowerShell system), and the
    // business rules that have an entitlement for it. The data comes
    // straight from HelloID's API, with the login headers of HelloID's own
    // requests (see "gateway").

    // All target systems, with their general configuration (mapping,
    // correlation, thresholds, ...)
    const SYSTEMS_PATH = '/service/provisioning-api/api/target-systems?showReferenceSystems=true';

    // What else to fetch per type of target system (templateIdentifier):
    // name in the export -> path. "configuration" replaces the system's
    // entry from SYSTEMS_PATH (it has the same, and more). Other types
    // are exported with what all types have.
    const POWERSHELL_RESOURCES_PATH = (id) => `/connector/powershell-target/api/resources/${id}`;
    const powershellExport = (id) => ({
        configuration: `/connector/powershell-target/api/configuration/${id}`,
        defaultScripts: `/connector/powershell-target/api/configuration/${id}/default`,
        resources: POWERSHELL_RESOURCES_PATH(id),
    });
    // Parts that may fail to load without stopping the export: the file
    // then says which ones are missing (couldNotRead)
    const OPTIONAL_EXPORTS = new Set(['resources']);
    // PowerShell systems come in two types that work the same
    const CONNECTOR_EXPORTS = {
        'powershell-onpremise': powershellExport,
        'powershell-target': powershellExport,
        // Built-in Azure AD: its mapping, correlation and settings
        'azuread': (id) => ({
            configuration: `/connector/azure-active-directory/api/configuration/${id}`,
        }),
        // Built-in Active Directory: its containers, directories, Exchange
        // and other settings
        'activedirectory': (id) => ({
            configuration: `/connector/active-directory/api/configuration/${id}`,
        }),
    };

    // Message shown after saving the export, per type of target system
    const DEPRECATED_NOTICE = 'This system type is deprecated.\n\n' +
        'Recommendation: Migrate to a PowerShell v2 connector.';
    const EXPORT_NOTICES = {
        'azuread': 'This system type is deprecated. Its configuration was exported in full, but the file ' +
                   'cannot be imported.\n\nRecommendation: Migrate to a PowerShell v2 connector.',
        'activedirectory': DEPRECATED_NOTICE,
    };

    // The tags and agent pools whose agents run a system's on-premises
    // actions: read with GET, stored with POST
    const AGENT_SELECTION_PATH = (id) => `/service/agent-repository/api/agents/selected-agents/${id}`;
    // Two selections with the same tags and pools?
    const sameAgentSelection = (a, b) => {
        const keys = (selection) => (selection ?? []).map(s => `${s?.type}:${s?.value}`).sort().join();
        return keys(a) === keys(b);
    };

    const EXPORT_MASK = '***'; // instead of a secret, when not exported

    const RULE_ENTITLEMENT_FIELDS = FILTERS.map(f => f.field);

    // Values that are secrets: the password fields of the configuration
    // form, and any value whose name says so. The latter also covers
    // values of fields that are no longer in the form, which HelloID keeps.
    const SECRET_NAME = /secret|passw|pwd|token|api[-_]?key|private[-_]?key|certificate|credential/i;

    // The names of the values that are secrets
    function secretKeys(configuration) {
        if (!isPlainObject(configuration.scriptConfiguration)) return [];
        const passwordKeys = new Set((configuration.scriptConfigurationForm?.fields ?? [])
            .filter(f => f.templateOptions?.type === 'password')
            .map(f => f.key));
        return Object.keys(configuration.scriptConfiguration)
            .filter(key => passwordKeys.has(key) || SECRET_NAME.test(key));
    }

    const isFilled = (value) => typeof value === 'string' && value !== '';

    // Built-in types (e.g. Azure AD) have their settings in the
    // configuration itself, or in a group in it (exchangeConfiguration):
    // there, the texts (or empty values) whose name says they are secrets.
    // As [group, key]; group is null for the configuration itself.
    function settingSecretKeys(configuration) {
        const secretsOf = (values) => Object.keys(values)
            .filter(key => SECRET_NAME.test(key) && (values[key] === null || typeof values[key] === 'string'));
        return [
            ...secretsOf(configuration).map(key => [null, key]),
            ...Object.keys(configuration)
                // scriptConfiguration: see secretKeys
                .filter(group => group !== 'scriptConfiguration' && isPlainObject(configuration[group]))
                .flatMap(group => secretsOf(configuration[group]).map(key => [group, key])),
        ];
    }

    // The groups of a configuration that have values (not those that
    // describe something: scripts, forms, mappings, permissions and such)
    const METADATA_GROUP = /script|form|mapping|permission|resource|threshold|correlation|migration|metadata/i;
    const valueGroups = (configuration) => Object.keys(configuration).filter(group => isPlainObject(configuration[group]) &&
        (group === 'scriptConfiguration' || !METADATA_GROUP.test(group)));

    function maskSecrets(configuration) {
        const masked = { ...configuration };
        settingSecretKeys(configuration).forEach(([group, key]) => {
            if (group) {
                if (!isFilled(masked[group][key])) return;
                masked[group] = { ...masked[group], [key]: EXPORT_MASK };
            } else if (isFilled(masked[key])) {
                masked[key] = EXPORT_MASK;
            }
        });
        const keys = secretKeys(configuration);
        if (keys.length) {
            masked.scriptConfiguration = { ...configuration.scriptConfiguration };
            keys.forEach(key => {
                if (isFilled(masked.scriptConfiguration[key])) masked.scriptConfiguration[key] = EXPORT_MASK;
            });
        }
        // Also deeper in those values, and in lists. Elsewhere: only what
        // is marked as a secret.
        const groups = valueGroups(configuration);
        return Object.fromEntries(Object.entries(masked).map(([key, value]) => {
            if (SECRET_NAME.test(key) && !NOT_A_VALUE.test(key) && isTextList(value)) return [key, value.map(() => EXPORT_MASK)];
            const names = groups.includes(key) || (Array.isArray(value) && !METADATA_GROUP.test(key));
            return [key, maskValues(value, null, { names })];
        }));
    }

    // Which values are secrets, and whether HelloID returned one: also in
    // a file without the secrets themselves
    const listSecrets = (configuration) => [
        ...settingSecretKeys(configuration).map(([group, key]) => (group
            ? { key: `${group}.${key}`, hasValue: isFilled(configuration[group][key]) }
            : { key, hasValue: isFilled(configuration[key]) })),
        ...secretKeys(configuration)
            .map(key => ({ key, hasValue: isFilled(configuration.scriptConfiguration[key]) })),
    ];

    // --- Other systems that use the exported one ---
    // A system is used by another one that depends on it ("Depends on
    // systems"), or that names its accounts in a mapping or a script:
    // Person.Accounts._<system ID without dashes>. A replacement of the
    // system has another ID, so those have to be changed along.

    const accountsReference = (systemId) => `_${String(systemId).replace(/-/g, '')}`;

    // Where a text is found in a configuration, as paths; list items by
    // their name, when they have one ("mappingConfiguration.fields[mail]")
    function findText(value, text, path = '') {
        if (typeof value === 'string') return value.toLowerCase().includes(text) ? [path] : [];
        if (Array.isArray(value)) {
            return value.flatMap((v, i) => findText(v, text, `${path}[${v?.name ?? v?.displayName ?? i}]`));
        }
        if (isPlainObject(value)) {
            return Object.entries(value).flatMap(([k, v]) => findText(v, text, path ? `${path}.${k}` : k));
        }
        return [];
    }

    const USED_BY_BATCH = 6; // configurations fetched at the same time

    // The other systems that use this one. Systems of a type with a
    // configuration of its own (CONNECTOR_EXPORTS) are read in full: their
    // scripts or mappings aren't in the list of systems. Other types with
    // what the list has.
    // onCount(done, total): called as the systems are read; the same
    // for the other collectors
    async function collectUsedBy(system, systems, onCount = () => {}) {
        const text = accountsReference(system.systemId).toLowerCase();
        const others = systems.filter(o => o?.systemId && o.systemId !== system.systemId);
        const usedBy = [];
        let count = 0;
        onCount(count, others.length);
        for (let i = 0; i < others.length; i += USED_BY_BATCH) {
            await Promise.all(others.slice(i, i + USED_BY_BATCH).map(async (other) => {
                const path = CONNECTOR_EXPORTS[other.templateIdentifier]
                    ?.(encodeURIComponent(other.systemId)).configuration;
                let configuration = other;
                let couldNotRead = false;
                if (path) {
                    try {
                        configuration = await fetchFromGateway(path);
                    } catch (e) {
                        console.warn(`[HelloID UX] Export: could not read "${other.displayName}"`, e);
                        couldNotRead = true;
                    }
                }
                const dependsOnThisSystem = (configuration.dependOnSystems ?? other.dependOnSystems ?? [])
                    .some(d => d?.systemId === system.systemId);
                const references = findText(configuration, text);
                onCount(++count, others.length);
                if (!dependsOnThisSystem && !references.length && !couldNotRead) return;
                usedBy.push({
                    systemId: other.systemId,
                    displayName: other.displayName,
                    templateIdentifier: other.templateIdentifier,
                    dependsOnThisSystem,
                    references,
                    // Its scripts were not searched
                    ...(couldNotRead ? { couldNotRead } : {}),
                });
            }));
        }
        return usedBy.sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    }

    // --- The business rules of the exported system, in full ---
    // The overview only says that a rule has entitlements for the system.
    // The rule itself has the rest: its conditions, and which entitlements
    // (of them, the ones for this system are exported).
    const RULE_PATH = (ruleId) => `/service/rules/api/rules/${encodeURIComponent(ruleId)}`;

    async function collectRules(rows, system, onCount = () => {}) {
        const rules = [];
        let count = 0;
        onCount(count, rows.length);
        const counted = (rule) => {
            onCount(++count, rows.length);
            return rule;
        };
        for (let i = 0; i < rows.length; i += USED_BY_BATCH) {
            rules.push(...await Promise.all(rows.slice(i, i + USED_BY_BATCH).map(async (row) => {
                try {
                    const { description, categories, published, hasDraft, condition, entitlements } =
                        await fetchFromGateway(RULE_PATH(row.ruleId));
                    return counted({
                        ...row,
                        description,
                        categories,
                        published,
                        hasDraft,
                        condition,
                        entitlements: (entitlements ?? []).filter(e => e?.systemIdentifier === system.systemId),
                    });
                } catch (e) {
                    console.warn(`[HelloID UX] Export: could not read rule "${row.ruleName}"`, e);
                    return counted({ ...row, couldNotRead: true });
                }
            })));
        }
        return rules;
    }

    // --- Notifications ---
    // The notifications of the exported system, in full, and those of
    // other systems that use its data (their dataReferences name it): a
    // replacement of the system has another ID. Which ones use it is only
    // in the notification itself, so all of them are read.
    const NOTIFICATIONS_PATH = '/service/notifications/api/notifications';

    // What sends the notifications (e.g. the built-in "Email"): the ones
    // these notifications use, in full. A notification only has the ID,
    // which may be another one in another environment.
    const NOTIFICATION_SYSTEMS_PATH = '/service/notifications/api/notification/systems';

    async function collectNotificationSystems(notifications) {
        const ids = [...new Set(notifications.map(n => n.notificationSystemId).filter(Boolean))];
        return Promise.all(ids.map(async (systemId) => {
            try {
                // Its settings may hold secrets, like those of a target system
                // (see maskNotificationSystem)
                return maskNotificationSystem(
                    await fetchFromGateway(`${NOTIFICATION_SYSTEMS_PATH}/${encodeURIComponent(systemId)}`));
            } catch (e) {
                console.warn(`[HelloID UX] Export: could not read notification system ${systemId}`, e);
                return { systemId, couldNotRead: true };
            }
        }));
    }

    async function collectNotifications(system, onCount = () => {}) {
        const list = await fetchFromGateway(`${NOTIFICATIONS_PATH}?skip=0&take=${SETTINGS.fetchAllTake}` +
                                            '&enabled=false&disabled=false'); // no filter: both
        const rows = list.pageData ?? [];
        const notifications = [];
        const notificationsUsingThisSystem = [];
        let events = null; // the custom events, once one is needed
        const named = async (notification) => {
            if (!notification?.customEventId) return notification;
            events ??= await readCustomEvents();
            return withCustomEventName(notification, events);
        };
        let count = 0;
        onCount(count, rows.length);
        for (let i = 0; i < rows.length; i += USED_BY_BATCH) {
            await Promise.all(rows.slice(i, i + USED_BY_BATCH).map(async (row) => {
                const own = row.systemId === system.systemId;
                let notification;
                try {
                    notification = await fetchFromGateway(`${NOTIFICATIONS_PATH}/${encodeURIComponent(row.identifier)}`);
                } catch (e) {
                    onCount(++count, rows.length);
                    console.warn(`[HelloID UX] Export: could not read notification "${row.name}"`, e);
                    (own ? notifications : notificationsUsingThisSystem).push({ ...row, couldNotRead: true });
                    return;
                }
                onCount(++count, rows.length);
                if (own) {
                    notifications.push(await named(notification));
                    return;
                }
                const dataReferences = (notification.dataReferences ?? [])
                    .filter(r => r?.systemId === system.systemId);
                if (!dataReferences.length) return;
                const { identifier, systemId, event, name, enabled } = notification;
                notificationsUsingThisSystem.push({ identifier, systemId, event, name, enabled, dataReferences });
            }));
        }
        const byName = (a, b) => String(a.name).localeCompare(String(b.name));
        const notificationSystems = await collectNotificationSystems(notifications);
        // The secrets of their template data as "***", as in the export of
        // notifications: the password fields of their template
        const masked = notifications.map(n => {
            if (n.couldNotRead) return n;
            const template = (notificationSystems.find(s => s.systemId === n.notificationSystemId)?.notificationTemplates ?? [])
                .find(t => t.templateId === n.notificationTemplateId);
            return { ...n, notificationTemplateData: maskValues(n.notificationTemplateData, template?.fields) };
        });
        return {
            notifications: masked.sort(byName),
            notificationSystems,
            notificationsUsingThisSystem: notificationsUsingThisSystem.sort(byName),
        };
    }

    async function fetchFromGateway(path) {
        const response = await origFetch.call(pageWindow, gateway.origin + path, {
            cache: 'no-store', // always HelloID's current state
            headers: gateway.headers,
            credentials: gateway.withCredentials ? 'include' : 'same-origin',
        });
        if (!response.ok) throw new Error(`HelloID answered ${response.status} for ${path}`);
        return response.json();
    }

    // HelloID's list of target systems
    async function fetchSystems() {
        if (!gateway) throw new Error('No request of HelloID seen yet. Reload the page and try again.');
        const systems = await fetchFromGateway(SYSTEMS_PATH);
        rememberSystemIds(systems);
        return Array.isArray(systems) ? systems : [];
    }

    // The IDs of the systems by name, from the last list of systems that
    // came by (HelloID's own or ours): for the name of the export file,
    // which is needed before anything can be fetched
    const systemIds = new Map();
    // Their entries in that list, also by name: for the buttons that are
    // only for some systems (see appliesTo in EXPORT_KINDS)
    const systemEntries = new Map();

    function rememberSystemIds(systems) {
        if (!Array.isArray(systems)) return;
        systems.forEach(s => {
            if (typeof s?.displayName !== 'string' || !s.systemId) return;
            systemIds.set(s.displayName.trim(), s.systemId);
            systemEntries.set(s.displayName.trim(), s);
        });
        refreshExportButtons();
        systemsListeners.forEach(listener => {
            try { listener(); } catch (e) { console.warn('[HelloID UX] Extension failed on the list of systems', e); }
        });
    }

    // The steps of the export, for its progress: report(key, state, detail)
    // is called as they go (see showProgress for the states)
    const CONFIGURATION_STEPS = [
        { key: 'systems', label: 'List of target systems' },
        { key: 'configuration', label: 'Configuration' },
        { key: 'agents', label: 'Agents' },
        { key: 'rules', label: 'Business rules' },
        { key: 'notifications', label: 'Notifications' },
        { key: 'usedBy', label: 'Other systems that use this one' },
    ];

    // Reports a step as busy, and as done or failed when its work is over
    const tracked = (report, key, work) => {
        report(key, 'busy');
        return work().then(
            result => { report(key, 'done'); return result; },
            e => { report(key, 'failed'); throw e; },
        );
    };
    const counter = (report, key) => (done, total) => report(key, 'busy', `${done}/${total}`);

    async function collectSystemExport(name, report = () => {}) {
        const systems = await tracked(report, 'systems', fetchSystems);
        const system = systems
            .find(s => typeof s?.displayName === 'string' && s.displayName.trim() === name);
        if (!system) throw new Error(`"${name}" was not found in HelloID's list of target systems.`);

        const id = encodeURIComponent(system.systemId);
        const paths = CONNECTOR_EXPORTS[system.templateIdentifier]?.(id) ?? {};
        const names = Object.keys(paths);
        const couldNotRead = [];
        // The agents that run the system's on-premises actions: which
        // ones are selected (by tag or agent pool, never a single agent),
        // and how many that are.
        // Not all systems may have this, so no message when it fails.
        const agentPaths = {
            selected: AGENT_SELECTION_PATH(id),
            summary: `/service/agent-repository/api/agents/selections/summary/${id}`,
        };
        const collectAgents = async () => {
            const parts = await Promise.all(Object.values(agentPaths).map(path => fetchFromGateway(path)));
            const agents = Object.fromEntries(Object.keys(agentPaths).map((key, i) => [key, parts[i]]));
            // The agents that selection stands for right now. HelloID
            // answers with all agents, marking the selected ones (a POST,
            // but it only looks them up).
            if (Array.isArray(agents.selected) && agents.selected.length) {
                const all = await sendToGateway('/service/agent-repository/api/agents', 'POST', agents.selected);
                if (Array.isArray(all)) agents.selectedAgents = all.filter(a => a?.selected === true);
            }
            return agents;
        };
        const [agents, notifications, rules, usedBy, answers] = await Promise.all([
            tracked(report, 'agents', collectAgents).catch(e => {
                console.warn('[HelloID UX] Export: could not read "agents"', e);
                return { couldNotRead: true };
            }),
            tracked(report, 'notifications',
                () => collectNotifications(system, counter(report, 'notifications'))).catch(e => {
                console.warn('[HelloID UX] Export: could not read "notifications"', e);
                couldNotRead.push('notifications');
                return {};
            }),
            // Only the rules that have an entitlement for this system
            tracked(report, 'rules', () => fetchFromGateway(
                `/api/connectors/shared/rules/published/${id}/entitlements-overview` +
                `?skip=0&take=${SETTINGS.fetchAllTake}`)
                .then(overview => collectRules((overview.pageData ?? [])
                    .filter(r => RULE_ENTITLEMENT_FIELDS.some(f => r[f] === true)), system, counter(report, 'rules')))),
            tracked(report, 'usedBy', () => collectUsedBy(system, systems, counter(report, 'usedBy'))),
            tracked(report, 'configuration', () => Promise.all(names.map(n => fetchFromGateway(paths[n]).catch(e => {
                if (!OPTIONAL_EXPORTS.has(n)) throw e;
                console.warn(`[HelloID UX] Export: could not read "${n}"`, e);
                couldNotRead.push(n);
            })))),
        ]);
        const { configuration: read = system, ...others } = Object.fromEntries(names.map((n, i) => [n, answers[i]]));
        // The systems it depends on, with their names: HelloID only gives
        // their IDs, which mean nothing in another environment
        const configuration = !Array.isArray(read.dependOnSystems) ? read : {
            ...read,
            dependOnSystems: read.dependOnSystems.map(d => {
                const displayName = systems.find(o => o?.systemId === d.systemId)?.displayName;
                return displayName === undefined ? d : { ...d, displayName };
            }),
        };
        // What the list of systems has about it that the configuration
        // of its type doesn't
        const listEntry = Object.fromEntries(Object.entries(system).filter(([key]) => !(key in read)));

        return {
            exportedAt: new Date().toISOString(),
            exportedFrom: location.origin,
            exportedBy: `HelloID UX improvements ${typeof GM_info !== 'undefined' ? GM_info.script.version : ''}`.trim(),
            secretsIncluded: SETTINGS.exportSecrets,
            systemId: system.systemId,
            displayName: system.displayName,
            templateIdentifier: system.templateIdentifier,
            configuration: SETTINGS.exportSecrets ? configuration : maskSecrets(configuration),
            secrets: listSecrets(configuration),
            ...(Object.keys(listEntry).length ? { listEntry } : {}),
            agents,
            ...others,
            // How its accounts are named in mappings and scripts, and the
            // other systems that do so or depend on it
            accountsReference: `Person.Accounts.${accountsReference(system.systemId)}`,
            usedBy,
            ...notifications,
            ...(couldNotRead.length ? { couldNotRead } : {}),
            rules,
        };
    }

    // With the system's ID, when known: a copied or migrated system has
    // the name of the original. forName: the system, when name says more
    // than that.
    const exportFileName = (name, forName = name) => {
        const id = systemIds.get(forName);
        return `${name.replace(/[\\/:*?"<>|]+/g, '_').trim()}${id ? ` - ${id}` : ''} - ` +
               `${new Date().toISOString().slice(0, 10)}.json`;
    };

    // Saves a text as a file, as a normal download
    function downloadFile(text, fileName, type = 'application/json') {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([text], { type }));
        link.download = fileName;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    }

    // The files that go with an export (extraFiles) that were saved during
    // this visit of the page, by name; emptied on another page (see
    // syncFiltersWithPage)
    const extraFilesSaved = new Set();

    // The save dialog has to open right at the click, so first ask where
    // to save, then collect, then write. Browsers without that dialog get
    // a normal download.
    // kind: which export (see EXPORT_KINDS)
    async function exportSystem(name, kind) {
        const fileName = () => exportFileName(`${name}${kind.suffix}`, name);
        const extrasNow = []; // the extra files this export saved
        let handle = null;
        if (typeof pageWindow.showSaveFilePicker === 'function') {
            try {
                handle = await pageWindow.showSaveFilePicker({
                    suggestedName: fileName(),
                    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
                });
            } catch (e) {
                if (e?.name === 'AbortError') return false; // cancelled
                throw e;
            }
        }

        // The progress, in a card: the steps of this export, then the file
        const steps = [...kind.steps, { key: 'save', label: 'Save the file' }];
        const progress = showProgress(`Export: ${name}`, steps.map(step => step.label));
        const report = (key, state, detail) => progress.set(steps.findIndex(step => step.key === key), state, detail);
        let data;
        try {
            data = await kind.collect(name, report);
            const json = JSON.stringify(data, null, 2);

            report('save', 'busy');
            if (handle) {
                const writable = await handle.createWritable();
                await writable.write(json);
                await writable.close();
            } else {
                downloadFile(json, fileName());
            }
            // The files that go with it (no save dialog: that needs a
            // click of its own). Once per visit of the page: they are the
            // same for every system.
            (kind.extraFiles ?? []).filter(file => !extraFilesSaved.has(file.name)).forEach(file => {
                downloadFile(file.text, file.name, file.type);
                extraFilesSaved.add(file.name);
                extrasNow.push(file.name);
            });
            report('save', 'done');
        } catch (e) {
            console.warn('[HelloID UX] Export failed', e);
            progress.failBusy();
            await progress.finish(error(`Export failed: ${e?.message ?? e}`));
            // Already shown to the user
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }

        // The card stays only when there is something to tell
        const notice = kind.notice(data, { extrasNow });
        if (notice) await progress.finish(`Export finished.\n\n${notice}`);
        else progress.close();
        return true;
    }

    function configurationNotice(data) {
        const notSearched = data.usedBy.filter(u => u.couldNotRead).map(u => u.displayName);
        return data.couldNotRead
            ? warn(`The file was saved without: ${data.couldNotRead.join(', ')}. HelloID did not return that part.`)
            : notSearched.length
                ? warn('The file was saved, but these systems could not be read, so it is not known whether they ' +
                       `use this system (usedBy in the file): ${notSearched.join(', ')}.`)
                : EXPORT_NOTICES[data.templateIdentifier];
    }

    // --- Export of a system's granted entitlements ---
    // What the persons have in the system right now, per person: data, not
    // configuration, so a file of its own. For comparing before and after
    // a change (e.g. against the system that replaces this one).
    // HelloID has no request for one system: all granted entitlements are
    // fetched, and those of the system are kept.
    const GRANTED_PATH = '/service/rule-enforcement/api/enforcedstate/granted';

    const GRANTED_STEPS = [
        { key: 'systems', label: 'List of target systems' },
        { key: 'granted', label: 'Granted entitlements (of all systems)' },
    ];

    async function collectGrantedExport(name, report = () => {}) {
        const system = (await tracked(report, 'systems', fetchSystems))
            .find(s => typeof s?.displayName === 'string' && s.displayName.trim() === name);
        if (!system) throw new Error(`"${name}" was not found in HelloID's list of target systems.`);

        const granted = await tracked(report, 'granted',
            () => fetchFromGateway(`${GRANTED_PATH}?take=${SETTINGS.fetchAllTake}&skip=0`));
        const all = granted.pageData ?? [];
        const persons = new Map(); // personId -> person
        all.filter(row => row?.systemId === system.systemId).forEach(row => {
            const personId = row.personEntitlementId?.personId;
            if (!persons.has(personId)) {
                persons.set(personId, { personId, personName: row.personName, entitlements: [] });
            }
            const { entitlementId, type, displayName, permissionDefinitionDisplayName } = row.entitlement ?? {};
            persons.get(personId).entitlements.push({
                entitlementId,
                type,
                displayName: displayName ?? row.entitlementName,
                permissionDefinitionDisplayName,
                subPermissionCount: row.subPermissionCount,
                lastChangedOnUtc: row.lastChangedOnUtc,
                hasOpenActions: row.hasOpenActions,
            });
        });
        // In a fixed order, so two files can be compared
        const text = (v) => String(v ?? '');
        const result = [...persons.values()].sort((a, b) =>
            text(a.personName).localeCompare(text(b.personName)) || text(a.personId).localeCompare(text(b.personId)));
        result.forEach(p => p.entitlements.sort((a, b) =>
            text(a.type).localeCompare(text(b.type)) || text(a.displayName).localeCompare(text(b.displayName)) ||
            text(a.entitlementId).localeCompare(text(b.entitlementId))));

        return {
            exportedAt: new Date().toISOString(),
            exportedFrom: location.origin,
            exportedBy: `HelloID UX improvements ${typeof GM_info !== 'undefined' ? GM_info.script.version : ''}`.trim(),
            contents: 'grantedEntitlements',
            systemId: system.systemId,
            displayName: system.displayName,
            templateIdentifier: system.templateIdentifier,
            // False: HelloID returned as many rows as were asked for, so
            // there may be more (setting "Grids: max rows to fetch")
            complete: all.length < SETTINGS.fetchAllTake,
            // For checking that: the rows HelloID returned, of all systems
            // together, and what it said about its own limit
            rowsOfAllSystems: all.length,
            exceededTotalRowCountLimit: granted.exceededTotalRowCountLimit,
            personCount: result.length,
            entitlementCount: result.reduce((n, p) => n + p.entitlements.length, 0),
            persons: result,
        };
    }

    // --- Export for the migration from PowerShell v1 to PowerShell v2 ---
    // The scripts and the mapping of a PowerShell v1 system have to be
    // converted by hand in HelloID's migration to PowerShell v2. This
    // export is for having a Claude agent do that: it saves the
    // configuration, like the normal export, and with it the handoff
    // that tells the agent what to do with it, and the tool the agent
    // does it with. The agent answers with a file for the Import button.
    // The handoff and the tool are the same for every system, so the
    // exports of several systems can be given to the agent with one copy
    // of them.
    const POWERSHELL_V1 = 'powershell-onpremise';
    const POWERSHELL_V2 = 'powershell-target';
    // The version of this script is in the names of the handoff and the
    // tool, and at the top of each, so a download shows which one it is
    const SCRIPT_VERSION = typeof GM_info !== 'undefined' ? GM_info.script.version : 'unknown';
    const HANDOFF_FILE_NAME = `HelloID PowerShell v2 migration - handoff for Claude - ${SCRIPT_VERSION}.md`;
    const MIGRATION_TOOL_FILE_NAME = `HelloID-Migration-Tool-${SCRIPT_VERSION}.ps1`;
    const HANDOFF = [
        `<!-- Made by HelloID UX improvements ${SCRIPT_VERSION} -->`,
        '# HelloID: migrate PowerShell v1 target systems to PowerShell v2',
        '',
        'You are given this file together with `HelloID-Migration-Tool.ps1` and one or more JSON files.',
        'Each JSON file is the export of one HelloID Provisioning target system whose scripts are written',
        'for PowerShell v1. For each export, produce an import file in which the scripts and the field',
        'mapping are converted to PowerShell v2. A person then imports your file into HelloID, tests it',
        'there and completes the migration.',
        '',
        'Work through every export you were given. "How to work" below gives the order that takes the',
        'least effort.',
        '',
        '## Background',
        '',
        'HelloID has a built-in migration from PowerShell v1 to v2. Starting it cannot be undone: the',
        'system becomes a v2 system under the same ID, it is disabled, and it cannot be enabled again until',
        'the migration is completed. HelloID converts nothing itself. The scripts stay v1 scripts, and ten',
        'placeholder mapping fields are added (DisplayName, NickName, FamilyName, UserName, Title,',
        'Department, StartDate, EndDate, Manager, ExternalId) that have nothing to do with the scripts.',
        '',
        'HelloID then shows a checklist that a person has to work through before the migration can be',
        'completed:',
        '',
        '- the field configuration (the mapping);',
        '- the account create, enable, update, disable and delete scripts;',
        '- every permission set;',
        '- every resource script.',
        '',
        'Your import file is what gets those items done. The system is out of use for as long as that',
        'takes, so the file has to be as right as you can make it, and you have to say plainly what you',
        'were not sure of. You cannot run or test anything against HelloID: the person who imports the',
        'file does that.',
        '',
        '## What you get',
        '',
        'An export is one JSON object. The parts that matter here:',
        '',
        '- `systemId`, `displayName`, `templateIdentifier`: which system this is. The type is',
        '  `powershell-onpremise` for a v1 system and `powershell-target` for a v2 system.',
        '- `configuration.scripts`: the account scripts `accountCreate`, `accountEnable`, `accountUpdate`,',
        '  `accountDisable` and `accountDelete`, each a string or null. (`accountImport` exists in v2 only.)',
        '- `configuration.permissions`: the permission sets. Each has a `displayName`, an `identification`',
        '  and the scripts `retrievePermissionsScript`, `grantPermissionScript`, `updatePermissionScript`,',
        '  `revokePermissionScript` and `permissionActionScript`. When `useSeparateScriptForEachAction` is',
        '  true the grant, update and revoke scripts are used; otherwise `permissionActionScript` is.',
        '- `resources`: the resources, with their scripts.',
        '- `configuration.mappingConfiguration.fields`: the mapping (see "The mapping").',
        '- `configuration.correlationConfiguration`: correlation on a mapping field.',
        '- `configuration.scriptConfigurationForm` and `configuration.scriptConfiguration`: the settings',
        '  the scripts read (`$c.someSetting`). Secrets are `"***"` or null.',
        '- `configuration.migrationStatus`: null, or the open migration with its `checklist`.',
        '- `defaultScripts`: HelloID\'s default scripts for the type of the system.',
        '- `usedBy`: the other target systems that depend on this one, or that use its accounts',
        '  (`Person.Accounts._<system ID without dashes>`) in a mapping or a script.',
        '- `accountsReference`, `rules`, `notifications`, `agents`, `secrets`: leave these as they are.',
        '',
        'An export is in one of two states:',
        '',
        '1. **Taken before the migration was started.** The type is `powershell-onpremise`,',
        '   `migrationStatus` is null, and the mapping is usually empty. `defaultScripts` has the v1',
        '   defaults.',
        '2. **Taken after the migration was started.** The type is `powershell-target`,',
        '   `migrationStatus.checklist` lists the open tasks, and the mapping has the ten placeholder',
        '   fields. `defaultScripts` has HelloID\'s v2 defaults: use them as a reference for how a v2',
        '   script is written.',
        '',
        'Handle both the same way. In the second state, the checklist tells you which tasks are still open',
        '(`false`); convert everything all the same, so no v1 code is left behind. If the mapping is',
        'something other than the ten placeholders, a person has worked on it: keep those fields, add what',
        'is missing, and say so in your report.',
        '',
        'A script that is identical to its counterpart in the v1 `defaultScripts` was never edited. Convert',
        'it like any other.',
        '',
        '## What to produce',
        '',
        'For every export, one file next to it, named after the export with ` - v2 import` added before',
        '`.json`. It is a copy of the export in which only this is changed:',
        '',
        '- `templateIdentifier` and `configuration.templateIdentifier` are `powershell-target`;',
        '- the scripts in `configuration.scripts`, in every permission set and in every resource are v2',
        '  scripts;',
        '- `configuration.mappingConfiguration.fields` is the mapping the v2 scripts need;',
        '- a top-level `migration` object is added, with your report (see "Report").',
        '',
        'Everything else stays exactly as it is: the names and IDs of permission sets and resources, the',
        'settings, the thresholds, the rules, the notifications. Scripts that are null stay null. Leave',
        '`"***"` where it is.',
        '',
        'Above all, do not change the ID or the name of the system: `systemId`, `displayName`,',
        '`configuration.systemId` and `configuration.displayName` stay what they are in the export. The',
        'import finds the system to write to by its ID, and your file is meant to overwrite the scripts and',
        'the mapping of that existing system. Under another ID it would not belong to any system, and with',
        'another name the system would be renamed. Do not put "v2" in the name either.',
        '',
        '## How to work',
        '',
        '`HelloID-Migration-Tool.ps1` does the handling of the files, so you only convert. It needs',
        'PowerShell 7.2 or later (`pwsh`). The file came from a browser, so run it like this:',
        '',
        '```',
        'pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 extract -Export "<export>.json"',
        'pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 build   -Export "<export>.json"',
        'pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 verify  -Export "<export>.json"',
        '```',
        '',
        '- `extract` writes every script of the export to a file of its own, in a folder named after the',
        '  export. It lists them with a hash per script and per function, says which are identical to one',
        '  it listed before, which are HelloID\'s default script that was never edited, and which connector',
        '  the comment at the top names.',
        '- `build` makes the import file from the export and that folder: the scripts as they are in the',
        '  folder now, the type of a v2 system, the mapping fields from `mapping.json` in the folder (an',
        '  array of mapping fields, see "The mapping") and the report from `migration.json` in the folder',
        '  (see "Report"). Everything else is written back exactly as it was in the export.',
        '- `verify` checks the import file against the export, and lists what is wrong.',
        '',
        'Do not read or edit the JSON files yourself: the scripts are long strings in them, and the tool',
        'keeps the rest of the file intact, line endings of the scripts included.',
        '',
        'Work in this order:',
        '',
        '1. Run `extract` on every export before you convert anything.',
        '2. Group the exports by connector, from the names in the comments at the top and the hashes.',
        '   Scripts with the same hash are the same script: convert it once, and copy the result to the',
        '   other folders. The same goes for functions. The scripts of one system usually carry the same',
        '   block of functions each: read it once.',
        '3. Per group, download the supplier\'s scripts (see below) once.',
        '4. Convert the scripts in the folders in place, and write `mapping.json` and `migration.json`',
        '   per system.',
        '5. Run `build`, then `verify`, per export. Fix what `verify` lists in the folder, and run both',
        '   again until it lists no problems.',
        '',
        '## How the import treats your file',
        '',
        'Knowing this tells you what you may and may not change.',
        '',
        '- The system is found by `systemId`. A file with a `migration` object never makes a new system:',
        '  when no system has that ID, the import stops.',
        '- The file\'s type has to be the type of the system, which is `powershell-target` once the',
        '  migration is started. That is why the type has to be changed, also in an export that was taken',
        '  before the migration. When the system is still a v1 system, the import asks the person whether',
        '  to start the migration, with HelloID\'s own warning, and goes on when that is confirmed.',
        '- Each part of the file is compared with the system, and only what differs is written, after the',
        '  person has seen the list and confirmed it. Anything you change by accident shows up there as a',
        '  change, and gets written.',
        '- The mapping is replaced as a whole: all fields of the system are deleted, then those of the',
        '  file are added. So the file needs the complete mapping, and the placeholder fields go away by',
        '  not being in it. Fields are matched by name.',
        '- Every mapping field needs an `identifier` and every mapping action a `mappingActionId`: any new',
        '  UUID, each one different.',
        '- When `correlationConfiguration.enabled` is true, its `accountFieldId` has to be the',
        '  `identifier` of a field in the file. Leave correlation as it is unless you have a reason to',
        '  change it, and then say so.',
        '- A system whose scripts find the account themselves has no correlation in HelloID: `enabled` is',
        '  false and `accountFieldId` is null. That is right, and stays that way. HelloID does not accept',
        '  correlation settings without a field, so the import sends none for such a file. Do not fill in',
        '  a field to make it look complete, and do not see the null as something to repair.',
        '- A secret that is `"***"` keeps the value the system has.',
        '- After everything is written, the import ticks off tasks in HelloID\'s migration checklist. It',
        '  ticks a task off when your `migration.checklist` says true for it, none of its scripts in your',
        '  file still has a v1 variable in it (comments and strings included), and HelloID has that part',
        '  as it is in your file.',
        '- When every task of the checklist is ticked off after that, the import completes the migration',
        '  and disables the system, so nothing runs before the person has tested it. When a task is left',
        '  open, the migration stays open, for the person to finish in HelloID.',
        '',
        '## The supplier\'s scripts are the model',
        '',
        'Tools4ever, the supplier of HelloID, publishes PowerShell v2 connectors on GitHub under',
        '`Tools4everBV`. Most v1 scripts started as an older version of one of them: the comment at the top',
        'of a script usually names it (for example `HelloID-Conn-Prov-Target-Azure-...`).',
        '',
        'Write each v2 script the way the supplier\'s v2 script for the same target system is written. Use',
        'as much of its naming and its functions as you can: its variable names, its function names and',
        'their code, its layout in regions, its way of deciding what to do and then doing it, its messages',
        'and its logging. A person who knows the supplier\'s connector should recognize yours, and the next',
        'update of that connector should be easy to bring in.',
        '',
        'For Microsoft Entra ID (Azure AD) systems, the connector is',
        '`https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online`.',
        'Download these before you convert anything, and read them:',
        '',
        '| Script in the export | Supplier\'s script |',
        '|---|---|',
        '| `accountCreate` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/create.ps1` |',
        '| `accountDelete` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/delete.ps1` |',
        '| `accountDisable` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/disable.ps1` |',
        '| `accountEnable` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/enable.ps1` |',
        '| `accountUpdate` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/update.ps1` |',
        '| `retrievePermissionsScript` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/permissions/groups/permissions.ps1` |',
        '| `grantPermissionScript` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/permissions/groups/grantPermission.ps1` |',
        '| `revokePermissionScript` | `https://github.com/Tools4everBV/HelloID-Conn-Prov-Target-Microsoft-Entra-ID-Exchange-Online/raw/fd3e2ca69ac2097c96f76061ff106f8d3c7af367/permissions/groups/revokePermission.ps1` |',
        '',
        'These addresses are of one fixed version of the connector (2 October 2026), so every run works',
        'from the same scripts. The functions `Get-MSEntraCertificate` and `Get-MSEntraAccessToken` are',
        'identical in all eight, and `Resolve-MS-Entra-ExoError` comes in two versions: read each once.',
        '',
        'The repository has more (other kinds of permissions, the field mapping, the configuration form):',
        'look there, at the same version, for a script of the export that is not in this table. For a',
        'system of another kind, find its connector under `Tools4everBV` in the same way, use that one as',
        'the model, and name the version you used in your report.',
        '',
        'The supplier\'s script is the model for how the script is written. What the script does stays',
        'that of the system you are converting. These three rules decide, in this order:',
        '',
        '1. **The system keeps doing what it does.** The target system ends up the same as it did with the',
        '   v1 scripts, for every person and in every case. Whatever the v1 script does that the supplier\'s',
        '   script does not',
        '   (its own way of finding an account, an invitation instead of a new user, an extra call, a value',
        '   that is worked out in its own way) is carried over into the supplier\'s structure. Whatever the',
        '   supplier\'s script does that the v1 script does not (Exchange Online, setting the manager, a',
        '   property the system never sent) is left out. Do not add it.',
        '2. **The system keeps its settings.** The scripts read the settings of this system',
        '   (`$actionContext.Configuration.<key>`), under the keys they have in the export, and',
        '   authenticate the way they did. The supplier\'s script may use other keys, or a certificate where',
        '   this system uses a secret: adapt the supplier\'s function to the settings of the system, or keep',
        '   the function of the v1 script under the supplier\'s name for it. A secret cannot move to another',
        '   key: the import can only keep it under the key it has. Moving a system from a secret to a',
        '   certificate is done separately, and is not part of this migration.',
        '3. **Everything else is the supplier\'s.** Names, functions, structure, error handling, logging',
        '   (the supplier uses `Write-Information` and `Write-Warning`), the texts of audit logs where they',
        '   say the same thing.',
        '',
        'Where rule 1 or 2 kept you from following the supplier, say so in your report, per script.',
        '',
        'If you cannot download the supplier\'s scripts, do not guess at them. Convert each script by the',
        'tables below, keeping its own names and functions, and say in your report that it was done',
        'without the model.',
        '',
        '### Decisions that are made',
        '',
        'These came up in earlier runs. They are decided, so do not weigh them again:',
        '',
        '- **A bug in a v1 script.** Follow what the script does, not what it seems to intend, and report',
        '  each one: a migration is not the moment to change behaviour unnoticed. There is one exception.',
        '  Where the bug makes an action fail every time, and the supplier\'s script handles that case,',
        '  follow the supplier and report it. The known case: the account is no longer there on disable,',
        '  delete or revoke. The v1 scripts log "possibly already deleted, skipping action" and then send',
        '  the request anyway, without an ID, so the action fails. The supplier\'s scripts end such an',
        '  action as done, with a message: do that.',
        '- **What is reported after an action.** The values in `$outputContext.Data` are those of the',
        '  account after the action, as in the supplier\'s scripts. Some v1 update scripts reported the',
        '  values the account had before the update (in `ExportData`): report the new ones, and note it.',
        '- **Fixed values.** Do not put a fixed value in a script or in the mapping that is not already',
        '  in the scripts of the export or in the supplier\'s script you are following: no domain, tenant,',
        '  address, ID or name of an organization. This document and the tool are used in many',
        '  environments, and what is right in one is wrong in the next. A fixed value that the v1 script',
        '  already has stays as it is, also when it looks as if it should have been a setting: note it,',
        '  and do not turn it into something else.',
        '- **References to another system.** A script or mapping can read the account a person has in',
        '  another target system, as `Person.Accounts._<ID of that system, without dashes>.<property>`.',
        '  Take such a reference from the scripts of the export, exactly as it is there. Never write one',
        '  from memory, from an example or from another export: the ID is that of a system in this',
        '  environment, and the export is where it is kept up to date. In the mapping, such a reference',
        '  goes in a complex mapping (mode 3), never in mode 2: see "The mapping".',
        '- **Comparing before an update.** Follow the supplier: read the account, and send only what',
        '  differs. The v1 scripts always sent everything; the target system ends up the same.',
        '- **"The same" request.** What has to stay the same is the method, the address and the values',
        '  that are sent. Headers, the encoding of the body and what is asked back (`$select`) follow the',
        '  supplier.',
        '- **Names that differ only in capitals** (`DisplayName` in one place, `displayName` in another):',
        '  one field, spelled the way the target system spells it. If `usedBy` shows another system',
        '  reading the other spelling, report it.',
        '- **`Account` and `ExportData` with different values for the same property.** Both end up in',
        '  `$outputContext.Data`, which has room for one: the value of `ExportData`, as that is what other',
        '  systems were reading. Report it.',
        '- **A setting the v2 script no longer uses** (such as `isDebug`). The setting stays in the',
        '  export, the script follows the supplier, and you note that the setting does nothing any more.',
        '- **A script that is not in use** (`permissionActionScript` when',
        '  `useSeparateScriptForEachAction` is true, and the other way around). Convert it by the tables',
        '  only, as little as it takes to have no v1 left in it, without the supplier as a model. Do not',
        '  make it null.',
        '- **Retrieving the permissions fails.** Throw, as the v1 script did. The supplier\'s script only',
        '  writes a warning, which leaves HelloID with an incomplete list.',
        '- **`PreviousData`.** As in the supplier\'s scripts: the update, enable, disable and delete',
        '  scripts set `$outputContext.PreviousData` to the account as it was read.',
        '- **`Action` in an audit log.** As in the supplier\'s scripts: left out, except `CorrelateAccount`',
        '  where the create script correlates.',
        '- **The account reference in a dry run.** As in the supplier\'s create script: it sets',
        '  `$outputContext.AccountReference` to `\'Currently not available\'` at the start, and to the real',
        '  reference once it has one.',
        '',
        '## Converting a script',
        '',
        'In v1, HelloID hands a script its input as JSON strings in separate variables, and the script',
        'answers by writing one JSON object to the output. In v2, the input is in objects that are ready',
        'to use, and the script answers by setting properties of `$outputContext`. These tables are what',
        'that comes down to; the supplier\'s scripts show it in use.',
        '',
        '### Input',
        '',
        '| PowerShell v1 | PowerShell v2 |',
        '|---|---|',
        '| `$configuration \\| ConvertFrom-Json` | `$actionContext.Configuration` |',
        '| `$person \\| ConvertFrom-Json` | `$personContext.Person` |',
        '| `$manager \\| ConvertFrom-Json` | `$personContext.Manager` |',
        '| `$accountReference \\| ConvertFrom-Json` | `$actionContext.References.Account` |',
        '| `$managerAccountReference \\| ConvertFrom-Json` | `$actionContext.References.ManagerAccount` |',
        '| `$permissionReference \\| ConvertFrom-Json` | `$actionContext.References.Permission` |',
        '| `$operation \\| ConvertFrom-Json` | `$actionContext.Operation` |',
        '| `($entitlementContext \\| ConvertFrom-Json).CurrentPermissions` | `$actionContext.CurrentPermissions` |',
        '| `$resourceContext \\| ConvertFrom-Json` | `$resourceContext` (the data is in `.SourceData`) |',
        '| `$dryRun` | `$actionContext.DryRun` |',
        '| the account object the script builds itself | `$actionContext.Data`, filled by the mapping |',
        '',
        'The v2 values are objects already: there is no `ConvertFrom-Json`. The supplier\'s scripts use',
        'them where they are needed (`$actionContext.References.Account`,',
        '`$actionContext.Configuration.<key>`) instead of copying them to short variables like `$p`, `$c`',
        'and `$aRef` first: do the same.',
        '',
        'A v1 variable inside a double-quoted string needs `$( )` around its replacement:',
        '`"$dryRun"` becomes `"$($actionContext.DryRun)"`.',
        '',
        '### Output',
        '',
        '| PowerShell v1, in the result object | PowerShell v2 |',
        '|---|---|',
        '| `Success = $success` | `$outputContext.Success = $success` |',
        '| `AuditLogs = $auditLogs` | `$outputContext.AuditLogs.Add(...)` for each one |',
        '| `AccountReference = $aRef` | `$outputContext.AccountReference = $aRef` |',
        '| `Account = $account` | `$outputContext.Data = $account` |',
        '| `PreviousAccount = $previousAccount` | `$outputContext.PreviousData = $previousAccount` |',
        '| `SubPermissions = $subPermissions` | `$outputContext.SubPermissions.Add(...)` for each one |',
        '| `ExportData = $exportData` | no counterpart: see "ExportData" |',
        '| a permission written as JSON (retrieve script) | `$outputContext.Permissions.Add(...)` |',
        '',
        'There is no result object, and no `Write-Output ... | ConvertTo-Json` that sends it. As in the',
        'supplier\'s scripts, audit logs are added to `$outputContext.AuditLogs` where they arise, and',
        '`$outputContext.Success` is set where the script knows how it went, without variables like',
        '`$success` and `$auditLogs` in between.',
        '',
        'Leave no other line behind that writes to the output only for HelloID to read. Functions that',
        'return a value with `Write-Output` are fine, as their caller takes the value.',
        '',
        '### How sure these are',
        '',
        'Everything in the tables is used by HelloID\'s own v2 default scripts or by the supplier\'s scripts',
        'above, except `$personContext.Manager`, which was written down from knowledge of v2. The',
        'supplier\'s scripts also use `$actionContext.CorrelationConfiguration` (`.Enabled`,',
        '`.AccountField`, `.PersonFieldValue`), `$actionContext.Origin` and',
        '`$actionContext.PermissionDisplayName`.',
        '',
        'Do not use a property of these objects that you have not seen in the default scripts, the',
        'supplier\'s scripts or HelloID\'s documentation',
        '(`https://docs.helloid.com/en/index-en.html?contextId=migrationpsv2`). If a script needs one that',
        'you could not check, use it and list it in your report.',
        '',
        '### What the scripts run in',
        '',
        '- The scripts run in PowerShell 7 (7.5, Core, when this was checked in October 2026). Do not use',
        '  what only Windows PowerShell 5.1 has.',
        '- Complex mappings are JavaScript. Which engine runs them is not known: keep to plain JavaScript',
        '  of the kind the placeholder field `UserName` uses (functions, `const` and `let`, string',
        '  methods, regular expressions), and nothing newer.',
        '',
        'What the two `Data` objects hold was checked in HelloID, in a create script:',
        '',
        '- `$actionContext.Data` has the mapping fields of the action that have a mode other than 0. A',
        '  field whose value came out empty is there, as `$null`. A field with mode 0 is not there at',
        '  all: reading it gives `$null`, and assigning to it fails, as the property does not exist. So',
        '  do not set the mode 0 values on `$actionContext.Data`. Build the object the script sends',
        '  from it (or add to it with `Add-Member`), the way the supplier\'s script does.',
        '- `$outputContext.Data` is filled before the script starts, with all mapping fields of the',
        '  action: the values of `$actionContext.Data`, and the fields with mode 0 as `$null`. So a',
        '  script that sets nothing there still reports the mapped values, and a mode 0 value can be set',
        '  directly (`$outputContext.Data.<field> = ...`). Replacing it as a whole, as the supplier\'s',
        '  create script does with the account it made, works as well.',
        '- Dates of the person arrive as text, like `09/19/2023 00:00:00`.',
        '',
        '### Per kind of script',
        '',
        '**Account create.** It sets `$outputContext.AccountReference` and `$outputContext.Data`. When',
        'the script finds an existing account and takes that instead of making one (it "correlates"), it',
        'also sets `$outputContext.AccountCorrelated = $true` at that point, as the supplier\'s script',
        'does.',
        '',
        'The supplier\'s script finds the account with HelloID\'s correlation configuration',
        '(`$actionContext.CorrelationConfiguration`). Do it that way when the v1 script looks for the',
        'account by one value of the person in one property of the account: make that property a mapping',
        'field, and set `correlationConfiguration` in the file to it (`enabled` true, `accountFieldId` the',
        '`identifier` of the field, `personPropertyPath` the value of the person, like',
        '`Person.ExternalId`). When the v1 script looks for the account by a value it works out itself,',
        'keep its own way of finding it, in the supplier\'s structure, and leave `correlationConfiguration`',
        'as it is, also when its `accountFieldId` is null. Say in your report which of the two you did.',
        '',
        '**Account update, enable, disable, delete.** They read the reference from',
        '`$actionContext.References.Account`, and do not set it again: in the supplier\'s connector only',
        'the create script sets `$outputContext.AccountReference`. If a v1 script changes the reference,',
        'say so in your report. The update script also sets `$outputContext.PreviousData`, the way the',
        'supplier\'s does.',
        '',
        '**Retrieve permissions.** Each permission the v1 script wrote as JSON is added instead:',
        '`$outputContext.Permissions.Add($permission)`. A permission keeps its `DisplayName` and',
        '`Identification`.',
        '',
        '**Grant, update, revoke permission.** `$actionContext.References.Permission` is the',
        '`Identification` of the permission, with the properties the retrieve script gave it. Keep those',
        'properties as the v1 retrieve script named them, also where the supplier\'s script names them',
        'otherwise: HelloID has stored them for the permissions that persons already have. They set',
        '`Success` and the audit logs.',
        '',
        '**Permission script for all actions** (`permissionActionScript`). The action is in',
        '`$actionContext.Operation` ("grant", "update" or "revoke"), and the sub-permissions the person',
        'has are in `$actionContext.CurrentPermissions`.',
        '',
        '**Resource scripts.** The data is in `$resourceContext.SourceData`. They set `Success` and the',
        'audit logs.',
        '',
        '## The mapping',
        '',
        'In v1 a script builds its account object itself, usually as',
        '`$account = [PSCustomObject]@{ ... }`. In v2 that belongs in the mapping: HelloID works out the',
        'values per person and hands them to the script as `$actionContext.Data`. The supplier\'s scripts',
        'take everything about the person from there, and do not read the person at all.',
        '',
        'The supplier\'s repository usually has its own mapping, as `fieldMapping.json`. Use its field',
        'names for the properties that this system sends too, so the scripts can stay close to the',
        'supplier\'s. Do not take over its other fields, or its values: the values are those of the v1',
        'scripts.',
        '',
        'A mapping field:',
        '',
        '```json',
        '{',
        '  "identifier": "<new UUID>",',
        '  "name": "givenName",',
        '  "description": "",',
        '  "type": 1,',
        '  "mappingActions": [',
        '    {',
        '      "mappingActionId": "<new UUID>",',
        '      "entitlementActions": [1, 3],',
        '      "mode": 2,',
        '      "value": "Person.Name.NickName",',
        '      "usedInNotifications": false,',
        '      "storeInAccountData": false',
        '    }',
        '  ]',
        '}',
        '```',
        '',
        '- `type`: 1 is text, 2 is an array.',
        '- `entitlementActions`: the account scripts the mapping action is for. 1 is create, 2 is enable,',
        '  3 is update, 4 is disable, 5 is delete. A field can have several mapping actions, for different',
        '  scripts; give a script at most one per field.',
        '- `mode` and `value`:',
        '  - 0, none: `value` is `""`. The field exists, and the script sets it.',
        '  - 1, fixed: `value` is the text.',
        '  - 2, field: `value` is the path of a property of the person itself, like',
        '    `Person.Name.NickName`. HelloID has a fixed list of these, and the account a person has in',
        '    another system (`Person.Accounts...`) is not in it: HelloID throws such a value away when',
        '    the file is imported, and the field ends up empty. Use mode 3 for those.',
        '  - 3, complex: `value` is JavaScript that ends with the expression to use. It has `Person` and',
        '    `Iteration`, and helpers like `deleteDiacriticalMarks`. The placeholder field `UserName` in',
        '    an export taken after the migration was started is an example. This is also how a mapping',
        '    reads the account a person has in another system, with the reference as it is in the scripts',
        '    of the export, and without failing for a person who has no such account:',
        '',
        '    ```',
        '    function getValue() {',
        '        const account = Person.Accounts._<ID of that system, without dashes>;',
        '        if (typeof account === \'undefined\' || account === null) { return null; }',
        '        return account.userPrincipalName;',
        '    }',
        '',
        '    getValue();',
        '    ```',
        '- A dot in a field name makes a nested object in `$actionContext.Data`.',
        '',
        'Make the mapping from the account objects of the account scripts: a field for each property, with',
        'a mapping action for each script that has it.',
        '',
        '- A property that is just a value of the person (`$p.Name.NickName`) gets mode 2.',
        '- A property that is a value of the account the person has in another system',
        '  (`$p.Accounts._<ID>.userPrincipalName`) gets mode 3, as shown above. Mode 2 cannot read it.',
        '- A property that is an expression gets mode 3 only when the JavaScript is certain to give the',
        '  same value for every person. Otherwise it gets mode 0 and stays in the script.',
        '- A property that is not text (`$true`, a number, a nested object) gets mode 0 and stays in the',
        '  script: a fixed value is text, and the target system may refuse it.',
        '',
        'Then have the script take the mapped values from `$actionContext.Data`, as the supplier\'s',
        'script does, and set the mode 0 ones itself. What goes to the target system has to be the same as',
        'before. If you cannot be sure of that for a script, have it work the values out itself as the v1',
        'script did, give its fields mode 0, and say so in your report: a script that still works matters',
        'more than a mapping that decides everything.',
        '',
        'Every property a script puts in `$outputContext.Data` should be a mapping field for that script.',
        '',
        '### ExportData',
        '',
        'In v1, `ExportData` was what other systems could read of an account, as',
        '`Person.Accounts._<system ID without dashes>.<property>`. In v2, they read the fields of',
        '`$outputContext.Data` that have `storeInAccountData` set to true.',
        '',
        'For every property of a script\'s `ExportData`: make it a mapping field with mode 0 and',
        '`storeInAccountData` true for that script (or set that on the field if it exists already), and',
        'have the script set it in `$outputContext.Data` with the value it had. Keep the names exactly,',
        'capitals included.',
        '',
        'Look at `usedBy` in the export. It lists the systems that read this system\'s accounts, and where.',
        'If any of them reads a property that your file no longer provides, that system breaks: name it',
        'in your report.',
        '',
        '## What not to do',
        '',
        '- Do not run the scripts. They hold the addresses and settings of real systems, and running one',
        '  can change real accounts. Checking their syntax is fine.',
        '- Do not print, copy elsewhere or put in your report the values in `scriptConfiguration` or',
        '  anything that looks like a password, key or token.',
        '- Do not change what the system does: no features it did not have, also not when the supplier\'s',
        '  script has them, and no other API versions for the calls it makes. Each change in behaviour is',
        '  one the person has to find and test with the system switched off.',
        '- Do not change the settings form, the thresholds, the rules, the notifications or the name of',
        '  the system.',
        '- Do not guess silently. Where a script does something this file does not cover, convert it as',
        '  well as you can and put it in your report.',
        '',
        '## Check your work',
        '',
        'Run `verify` on every import file. It checks that:',
        '',
        '- the file differs from the export only in the type, the scripts, the mapping fields and the',
        '  `migration` object, so also that the ID and the name of the system are those of the export;',
        '- no script still has a v1 variable in it, or writes its result as JSON. The pattern is the one',
        '  the import uses: `$configuration`, `$person`, `$manager`, `$accountReference`,',
        '  `$managerAccountReference`, `$permissionReference`, `$operation`, `$entitlementContext` and',
        '  `$dryRun`, each as a whole word and in any capitals. `$personContext` and `$actionContext` are',
        '  other words, and do not match. Comments and strings count: a comment that names `$dryRun` keeps',
        '  its task from being ticked off, so reword it;',
        '- every script parses, and has the line endings it had;',
        '- every mapping field and mapping action has an ID of its own, and valid numbers, and no',
        '  mapping action in mode 2 reads the account in another system;',
        '- the report has HelloID\'s checklist in it.',
        '',
        'It lists as "CHECK" what may be right but deserves a look, like a script that is identical to the',
        'export.',
        '',
        'What it cannot check is yours to check:',
        '',
        '- Next to the supplier\'s script, each of yours differs only where the system does something else',
        '  or has other settings. Compare them to be sure.',
        '- Go over each v1 script once more for anything it does that yours no longer does.',
        '- Every property a script reads from `$actionContext.Data` is a mapping field for that script.',
        '',
        '## Report',
        '',
        'Write this as `migration.json` in the folder of each system. `build` puts it in the import file',
        'as the top-level `migration` object:',
        '',
        '```json',
        '{',
        '  "convertedFrom": "<name of the export file>",',
        '  "checklist": {',
        '    "isMappingConfigConverted": true,',
        '    "isCreateAccountScriptConverted": true,',
        '    "isEnableAccountScriptConverted": true,',
        '    "isUpdateAccountScriptConverted": true,',
        '    "isDisableAccountScriptConverted": true,',
        '    "isDeleteAccountScriptConverted": true,',
        '    "convertedPermissionDefinitions": { "<name of the permission set>": true },',
        '    "convertedResourceScripts": { "<name of the resource>": true }',
        '  },',
        '  "notes": [',
        '    { "where": "accountCreate", "text": "..." }',
        '  ]',
        '}',
        '```',
        '',
        '`checklist` has the shape of HelloID\'s own. Use the keys of `migrationStatus.checklist` when the',
        'export has it; otherwise the names of the permission sets and of the resources.',
        '',
        'The import acts on it: a task that is true here gets ticked off in HelloID once your file is',
        'imported, and when all of them are true the import completes the migration, which cannot be',
        'undone. So true means that no person has to convert anything more for that task, and that you',
        'would let it run as it is. Set a task to false when a part of it is left for a person, or when',
        'you had to guess at something that decides whether it works, and say in a note what is left:',
        'one false task keeps the migration open until a person has looked at it.',
        'A task with nothing to convert (a script that is null) is true.',
        '',
        '`notes` is what the person has to know before trusting the file: which supplier\'s script each',
        'script was modelled on, what of the v1 script was carried over into it, what of the supplier\'s',
        'script was left out, where you could not follow the supplier, what you were not sure of or could',
        'not check, and other systems that may be affected. No note for what simply went by the tables',
        'above.',
        '',
        'The notes are written once, in the file. Do not repeat them in your answer. Your answer has,',
        'per system:',
        '',
        '- the name of the import file, and whether `verify` found no problems;',
        '- the tasks you set to false, and why;',
        '- what the system will do differently from before, if anything;',
        '- the questions that are still open, for the person to answer.',
        '',
        'Systems that came out the same can share one entry.',
        '',
        'End your answer with what the person does next, in this order:',
        '',
        '1. Import your file with the import button of the HelloID UX improvements userscript. When the',
        '   migration of the system is not started yet, the import asks whether to start it: that cannot',
        '   be undone, and from then on the system is disabled until the migration is completed.',
        '2. Read the list of differences before confirming it. The import ticks off the tasks of',
        '   HelloID\'s checklist that your file converts. When that is all of them, it completes the',
        '   migration and leaves the system disabled.',
        '3. If tasks are left open: do those by hand, tick them off in HelloID and complete the',
        '   migration there.',
        '4. Test each script in HelloID with its preview, which runs it as a dry run, and only then',
        '   enable the system.',
    ].join('\n').replaceAll('HelloID-Migration-Tool.ps1', MIGRATION_TOOL_FILE_NAME) + '\n';

    // What the handoff has the agent work with: writes the scripts of an
    // export to files, puts them back into an import file, and checks
    // that file. PowerShell, as the agents run on Windows.
    const MIGRATION_TOOL = [
        '#Requires -Version 7.2',
        `# Made by HelloID UX improvements ${SCRIPT_VERSION}`,
        '<#',
        '.SYNOPSIS',
        '    Helper for migrating HelloID PowerShell v1 target systems to PowerShell v2.',
        `    It goes with "${HANDOFF_FILE_NAME}".`,
        '',
        '.DESCRIPTION',
        '    extract  Writes the scripts of an export to a folder, one file each, and',
        '             lists them with a hash per script and per function, so identical',
        '             ones are converted once.',
        '    build    Makes the import file: the export with the scripts of that folder,',
        '             the type of a PowerShell v2 system and, when the folder has them,',
        '             mapping.json (the mapping fields) and migration.json (the report).',
        '    verify   Checks an import file against its export.',
        '',
        '    The JSON is never read into PowerShell objects: only the parts named above',
        '    are replaced, and everything else is written back as it was.',
        '',
        '.EXAMPLE',
        '    pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 extract -Export \'System - id - date.json\'',
        '    pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 build -Export \'System - id - date.json\'',
        '    pwsh -ExecutionPolicy Bypass -File HelloID-Migration-Tool.ps1 verify -Export \'System - id - date.json\'',
        '#>',
        '[CmdletBinding()]',
        'param(',
        '    [Parameter(Mandatory, Position = 0)]',
        '    [ValidateSet(\'extract\', \'build\', \'verify\')]',
        '    [string]$Command,',
        '',
        '    # The export of the system',
        '    [Parameter(Mandatory)]',
        '    [string]$Export,',
        '',
        '    # The folder with the scripts. Default: the export\'s name without ".json"',
        '    [string]$Folder,',
        '',
        '    # The import file. Default: the export\'s name with " - v2 import" before ".json"',
        '    [string]$Import',
        ')',
        '',
        '$ErrorActionPreference = \'Stop\'',
        'Set-StrictMode -Version 3',
        '',
        '$exportPath = (Resolve-Path -LiteralPath $Export).Path',
        '$baseName = [System.IO.Path]::GetFileNameWithoutExtension($exportPath)',
        '$directory = [System.IO.Path]::GetDirectoryName($exportPath)',
        'if (-not $Folder) { $Folder = Join-Path $directory $baseName }',
        'if (-not $Import) { $Import = Join-Path $directory "$baseName - v2 import.json" }',
        '',
        '$v2Type = \'powershell-target\'',
        '# What HelloID hands a v1 script. The import uses the same pattern: it does not match the v2',
        '# names ($personContext is not $person followed by the end of a word).',
        '$v1Variable = [regex]::new(\'\\$(configuration|person|manager|accountReference|managerAccountReference|\' +',
        '    \'permissionReference|operation|entitlementContext|dryRun)\\b\', \'IgnoreCase\')',
        '$writesResult = [regex]::new(\'Write-Output[^\\r\\n|]*\\|\\s*ConvertTo-Json\', \'IgnoreCase\')',
        '$checklistScripts = [ordered]@{',
        '    isCreateAccountScriptConverted  = \'accountCreate\'',
        '    isEnableAccountScriptConverted  = \'accountEnable\'',
        '    isUpdateAccountScriptConverted  = \'accountUpdate\'',
        '    isDisableAccountScriptConverted = \'accountDisable\'',
        '    isDeleteAccountScriptConverted  = \'accountDelete\'',
        '}',
        '',
        'function Read-Json([string]$Path) {',
        '    $text = [System.IO.File]::ReadAllText($Path).TrimStart([char]0xFEFF)',
        '    # (the comma keeps PowerShell from taking the node apart)',
        '    return , [System.Text.Json.Nodes.JsonNode]::Parse($text)',
        '}',
        '',
        'function Write-Json([System.Text.Json.Nodes.JsonNode]$Node, [string]$Path) {',
        '    $options = [System.Text.Json.JsonSerializerOptions]::new()',
        '    $options.WriteIndented = $true',
        '    $options.Encoder = [System.Text.Encodings.Web.JavaScriptEncoder]::UnsafeRelaxedJsonEscaping',
        '    [System.IO.File]::WriteAllText($Path, $Node.ToJsonString($options), [System.Text.UTF8Encoding]::new($false))',
        '}',
        '',
        'function Get-SafeName([string]$Name) {',
        '    return ($Name -replace \'[\\\\/:*?"<>|]+\', \'_\').Trim()',
        '}',
        '',
        'function Get-Hash([string]$Text) {',
        '    $bytes = [System.Text.Encoding]::UTF8.GetBytes(($Text -replace "`r", \'\'))',
        '    return [System.Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($bytes)).Substring(0, 8)',
        '}',
        '',
        '# The scripts of an export or import file: where each one is in the JSON, and the file it is',
        '# kept in. Scripts that are null are listed too, without text.',
        'function Get-Scripts([System.Text.Json.Nodes.JsonNode]$Data) {',
        '    $scripts = [System.Collections.Generic.List[object]]::new()',
        '    $add = {',
        '        param($Owner, $Key, $Name, $File, $Kind)',
        '        $node = $Owner[$Key]',
        '        $scripts.Add([PSCustomObject]@{',
        '                Owner = $Owner',
        '                Key   = $Key',
        '                Name  = $Name',
        '                File  = $File',
        '                Kind  = $Kind',
        '                Text  = if ($null -eq $node) { $null } else { $node.ToString() }',
        '            })',
        '    }',
        '    $configuration = $Data[\'configuration\']',
        '    if ($null -ne $configuration[\'scripts\']) {',
        '        foreach ($entry in @($configuration[\'scripts\'])) {',
        '            & $add $configuration[\'scripts\'] $entry.Key $entry.Key "$($entry.Key).ps1" \'account\'',
        '        }',
        '    }',
        '    if ($null -ne $configuration[\'permissions\']) {',
        '        foreach ($set in $configuration[\'permissions\']) {',
        '            $setName = $set[\'displayName\'].ToString()',
        '            foreach ($entry in @($set)) {',
        '                if ($entry.Key -notmatch \'Script$\') { continue }',
        '                & $add $set $entry.Key "permission set `"$setName`", $($entry.Key)" `',
        '                (Join-Path \'permissions\' (Get-SafeName $setName) "$($entry.Key).ps1") \'permission\'',
        '            }',
        '        }',
        '    }',
        '    if ($Data[\'resources\'] -is [System.Text.Json.Nodes.JsonArray]) {',
        '        foreach ($resource in $Data[\'resources\']) {',
        '            $resourceName = $resource[\'displayName\'].ToString()',
        '            foreach ($entry in @($resource)) {',
        '                if ($entry.Key -notmatch \'script$\' -or $entry.Value -isnot [System.Text.Json.Nodes.JsonValue]) { continue }',
        '                & $add $resource $entry.Key "resource `"$resourceName`", $($entry.Key)" `',
        '                (Join-Path \'resources\' (Get-SafeName $resourceName) "$($entry.Key).ps1") \'resource\'',
        '            }',
        '        }',
        '    }',
        '    return $scripts',
        '}',
        '',
        'function Get-Functions([string]$Script) {',
        '    $tokens = $null',
        '    $errors = $null',
        '    $ast = [System.Management.Automation.Language.Parser]::ParseInput($Script, [ref]$tokens, [ref]$errors)',
        '    return $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) |',
        '        ForEach-Object { [PSCustomObject]@{ Name = $_.Name; Hash = Get-Hash $_.Extent.Text; Lines = ($_.Extent.EndLineNumber - $_.Extent.StartLineNumber + 1) } }',
        '}',
        '',
        'function Get-ParseErrors([string]$Script) {',
        '    $tokens = $null',
        '    $errors = $null',
        '    $null = [System.Management.Automation.Language.Parser]::ParseInput($Script, [ref]$tokens, [ref]$errors)',
        '    return $errors',
        '}',
        '',
        '# The paths at which two JSON values differ',
        'function Compare-Json($Left, $Right, [string]$Path = \'\') {',
        '    if ($Left -is [System.Text.Json.Nodes.JsonObject] -and $Right -is [System.Text.Json.Nodes.JsonObject]) {',
        '        $keys = [System.Collections.Generic.List[string]]::new()',
        '        foreach ($entry in @($Left)) { $keys.Add($entry.Key) }',
        '        foreach ($entry in @($Right)) { if (-not $keys.Contains($entry.Key)) { $keys.Add($entry.Key) } }',
        '        foreach ($key in $keys) {',
        '            $child = if ($Path) { "$Path.$key" } else { $key }',
        '            if (-not $Left.ContainsKey($key)) { "$child (added)" }',
        '            elseif (-not $Right.ContainsKey($key)) { "$child (removed)" }',
        '            else { Compare-Json $Left[$key] $Right[$key] $child }',
        '        }',
        '        return',
        '    }',
        '    if ($Left -is [System.Text.Json.Nodes.JsonArray] -and $Right -is [System.Text.Json.Nodes.JsonArray] -and',
        '        $Left.Count -eq $Right.Count) {',
        '        for ($i = 0; $i -lt $Left.Count; $i++) { Compare-Json $Left[$i] $Right[$i] "$Path[$i]" }',
        '        return',
        '    }',
        '    $leftText = if ($null -eq $Left) { \'null\' } else { $Left.ToJsonString() }',
        '    $rightText = if ($null -eq $Right) { \'null\' } else { $Right.ToJsonString() }',
        '    if ($leftText -cne $rightText) { $Path }',
        '}',
        '',
        'switch ($Command) {',
        '    \'extract\' {',
        '        $data = Read-Json $exportPath',
        '        $scripts = Get-Scripts $data',
        '        $defaults = $data[\'defaultScripts\']',
        '        $seenScripts = @{}',
        '        $seenFunctions = @{}',
        '        Write-Output "System: $($data[\'displayName\']) ($($data[\'systemId\'])), type $($data[\'templateIdentifier\'])"',
        '        Write-Output "Folder: $Folder"',
        '        Write-Output \'\'',
        '        foreach ($script in $scripts) {',
        '            if ([string]::IsNullOrWhiteSpace($script.Text)) {',
        '                Write-Output "$($script.Name): null, nothing to convert"',
        '                continue',
        '            }',
        '            $path = Join-Path $Folder $script.File',
        '            $null = New-Item -ItemType Directory -Force -Path ([System.IO.Path]::GetDirectoryName($path))',
        '            [System.IO.File]::WriteAllText($path, $script.Text, [System.Text.UTF8Encoding]::new($false))',
        '',
        '            $hash = Get-Hash $script.Text',
        '            $lines = ($script.Text -split "`n").Count',
        '            $notes = @()',
        '            if ($seenScripts.ContainsKey($hash)) { $notes += "IDENTICAL to $($seenScripts[$hash])" } else { $seenScripts[$hash] = $script.Name }',
        '            if ($null -ne $defaults -and $null -ne $defaults[$script.Key] -and',
        '                (Get-Hash $defaults[$script.Key].ToString()) -eq $hash) { $notes += "HelloID\'s default script, never edited" }',
        '            if ($script.Text -match \'(?m)^#\\s*(HelloID-Conn-\\S+)\') { $notes += "header: $($Matches[1])" }',
        '            Write-Output "$($script.Name): $($script.File), $lines lines, hash $hash$(if ($notes) { \' [\' + ($notes -join \'; \') + \']\' })"',
        '            foreach ($function in Get-Functions $script.Text) {',
        '                $key = "$($function.Name):$($function.Hash)"',
        '                $same = if ($seenFunctions.ContainsKey($key)) { " [same as in $($seenFunctions[$key])]" } else { $seenFunctions[$key] = $script.Name; \'\' }',
        '                Write-Output "    function $($function.Name): $($function.Lines) lines, hash $($function.Hash)$same"',
        '            }',
        '        }',
        '        Write-Output \'\'',
        '        Write-Output \'Convert the files in the folder in place. Add mapping.json (the array of mapping fields) and\'',
        '        Write-Output \'migration.json (the report) to the folder, then run "build" and "verify".\'',
        '    }',
        '',
        '    \'build\' {',
        '        $data = Read-Json $exportPath',
        '        foreach ($script in Get-Scripts $data) {',
        '            $path = Join-Path $Folder $script.File',
        '            if (-not (Test-Path -LiteralPath $path)) {',
        '                if (-not [string]::IsNullOrWhiteSpace($script.Text)) { throw "Missing in the folder: $($script.File). Run `"extract`" first." }',
        '                continue',
        '            }',
        '            $text = [System.IO.File]::ReadAllText($path).TrimStart([char]0xFEFF)',
        '            # The line endings the script had in the export',
        '            if ($null -ne $script.Text -and $script.Text.Contains("`r`n")) { $text = ($text -replace "`r?`n", "`r`n") }',
        '            $script.Owner[$script.Key] = [System.Text.Json.Nodes.JsonValue]::Create([string]$text)',
        '        }',
        '        $data[\'templateIdentifier\'] = [System.Text.Json.Nodes.JsonValue]::Create([string]$v2Type)',
        '        $data[\'configuration\'][\'templateIdentifier\'] = [System.Text.Json.Nodes.JsonValue]::Create([string]$v2Type)',
        '',
        '        $mappingPath = Join-Path $Folder \'mapping.json\'',
        '        if (Test-Path -LiteralPath $mappingPath) {',
        '            $fields = Read-Json $mappingPath',
        '            if ($fields -isnot [System.Text.Json.Nodes.JsonArray]) { throw \'mapping.json has to be an array of mapping fields.\' }',
        '            if ($null -eq $data[\'configuration\'][\'mappingConfiguration\']) {',
        '                $data[\'configuration\'][\'mappingConfiguration\'] = [System.Text.Json.Nodes.JsonObject]::new()',
        '            }',
        '            $data[\'configuration\'][\'mappingConfiguration\'][\'fields\'] = $fields',
        '        }',
        '        else { Write-Warning \'No mapping.json in the folder: the mapping is that of the export.\' }',
        '',
        '        $migrationPath = Join-Path $Folder \'migration.json\'',
        '        if (Test-Path -LiteralPath $migrationPath) { $data[\'migration\'] = Read-Json $migrationPath }',
        '        else { Write-Warning \'No migration.json in the folder: the import file has no report, and the import ticks nothing off.\' }',
        '',
        '        Write-Json $data $Import',
        '        Write-Output "Written: $Import"',
        '        Write-Output \'Run "verify" next.\'',
        '    }',
        '',
        '    \'verify\' {',
        '        $original = Read-Json $exportPath',
        '        $data = Read-Json (Resolve-Path -LiteralPath $Import).Path',
        '        $problems = [System.Collections.Generic.List[string]]::new()',
        '        $warnings = [System.Collections.Generic.List[string]]::new()',
        '',
        '        # Only the type, the scripts, the mapping fields and the report may differ',
        '        $scripts = Get-Scripts $data',
        '        $allowed = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)',
        '        foreach ($path in \'templateIdentifier\', \'configuration.templateIdentifier\', \'migration (added)\') { $null = $allowed.Add($path) }',
        '        foreach ($difference in Compare-Json $original $data) {',
        '            if ($allowed.Contains($difference)) { continue }',
        '            if ($difference -match \'^configuration\\.mappingConfiguration\\.fields(\\[|$)\') { continue }',
        '            if ($difference -match \'^configuration\\.scripts\\.\\w+$\') { continue }',
        '            if ($difference -match \'^configuration\\.permissions\\[\\d+\\]\\.\\w+Script$\') { continue }',
        '            if ($difference -match \'^resources\\[\\d+\\]\\.\\w*[sS]cript$\') { continue }',
        '            $problems.Add("Differs from the export, and should not: $difference")',
        '        }',
        '        foreach ($path in \'templateIdentifier\', \'configuration.templateIdentifier\') {',
        '            $node = $data; foreach ($part in $path.Split(\'.\')) { $node = $node[$part] }',
        '            if ("$node" -ne $v2Type) { $problems.Add("$path is `"$node`", not `"$v2Type`"") }',
        '        }',
        '',
        '        # The scripts',
        '        foreach ($script in $scripts) {',
        '            if ([string]::IsNullOrWhiteSpace($script.Text)) { continue }',
        '            $lineNumber = 0',
        '            foreach ($line in ($script.Text -split "`r?`n")) {',
        '                $lineNumber++',
        '                foreach ($match in $v1Variable.Matches($line)) {',
        '                    $problems.Add("$($script.Name), line ${lineNumber}: v1 variable $($match.Value) (comments and strings count: the import leaves the task open)")',
        '                }',
        '                if ($writesResult.IsMatch($line)) { $problems.Add("$($script.Name), line ${lineNumber}: still writes a result as JSON") }',
        '            }',
        '            foreach ($parseError in Get-ParseErrors $script.Text) {',
        '                $problems.Add("$($script.Name), line $($parseError.Extent.StartLineNumber): does not parse: $($parseError.Message)")',
        '            }',
        '            $before = Get-Scripts $original | Where-Object { $_.Name -eq $script.Name } | Select-Object -First 1',
        '            if ($null -ne $before -and $null -ne $before.Text) {',
        '                if ($before.Text.Contains("`r`n") -and $script.Text -match "(?<!`r)`n") { $problems.Add("$($script.Name): has lines that end without a carriage return, unlike the export") }',
        '                if ($before.Text -ceq $script.Text) { $warnings.Add("$($script.Name): identical to the export (not converted?)") }',
        '            }',
        '            if ($script.Text -notmatch \'\\$outputContext\\b\') { $warnings.Add("$($script.Name): never uses `$outputContext") }',
        '        }',
        '',
        '        # The mapping',
        '        $ids = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)',
        '        $names = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)',
        '        $fieldIds = @()',
        '        $guid = [guid]::Empty',
        '        $fields = $data[\'configuration\'][\'mappingConfiguration\']?[\'fields\']',
        '        if ($null -eq $fields -or $fields.Count -eq 0) { $warnings.Add(\'The mapping has no fields.\') }',
        '        else {',
        '            foreach ($field in $fields) {',
        '                $name = "$($field[\'name\'])"',
        '                $id = "$($field[\'identifier\'])"',
        '                $fieldIds += $id',
        '                if (-not $name) { $problems.Add(\'A mapping field has no name.\') }',
        '                if (-not $names.Add($name)) { $problems.Add("Mapping field `"$name`": the name is used twice (capitals do not count).") }',
        '                if (-not [guid]::TryParse($id, [ref]$guid) -or -not $ids.Add($id)) { $problems.Add("Mapping field `"$name`": identifier `"$id`" is not a UUID of its own.") }',
        '                if ("$($field[\'type\'])" -notin \'1\', \'2\') { $problems.Add("Mapping field `"$name`": type $($field[\'type\']) is not 1 or 2.") }',
        '                $actionsSeen = @{}',
        '                if ($null -eq $field[\'mappingActions\'] -or $field[\'mappingActions\'].Count -eq 0) { $problems.Add("Mapping field `"$name`": no mapping actions.") ; continue }',
        '                foreach ($action in $field[\'mappingActions\']) {',
        '                    $actionId = "$($action[\'mappingActionId\'])"',
        '                    if (-not [guid]::TryParse($actionId, [ref]$guid) -or -not $ids.Add($actionId)) { $problems.Add("Mapping field `"$name`": mappingActionId `"$actionId`" is not a UUID of its own.") }',
        '                    if ("$($action[\'mode\'])" -notin \'0\', \'1\', \'2\', \'3\') { $problems.Add("Mapping field `"$name`": mode $($action[\'mode\']) is not 0, 1, 2 or 3.") }',
        '                    if ("$($action[\'mode\'])" -eq \'2\' -and "$($action[\'value\'])" -match \'^\\s*Person\\.Accounts\\.\') { $problems.Add("Mapping field `"$name`": mode 2 (field) cannot read the account in another system: HelloID throws the value away. Use mode 3 (complex), with the reference in its expression.") }',
        '                    if ($action[\'value\'] -isnot [System.Text.Json.Nodes.JsonValue]) { $problems.Add("Mapping field `"$name`": value has to be a text (`"`" for mode 0).") }',
        '                    foreach ($flag in \'usedInNotifications\', \'storeInAccountData\') {',
        '                        if ("$($action[$flag])" -notin \'true\', \'false\') { $problems.Add("Mapping field `"$name`": $flag has to be true or false.") }',
        '                    }',
        '                    foreach ($number in $action[\'entitlementActions\']) {',
        '                        if ("$number" -notin \'1\', \'2\', \'3\', \'4\', \'5\') { $problems.Add("Mapping field `"$name`": action $number is not 1 to 5.") }',
        '                        if ($actionsSeen.ContainsKey("$number")) { $problems.Add("Mapping field `"$name`": action $number is in more than one mapping action.") }',
        '                        $actionsSeen["$number"] = $true',
        '                    }',
        '                }',
        '            }',
        '        }',
        '        $correlation = $data[\'configuration\'][\'correlationConfiguration\']',
        '        if ($null -ne $correlation -and "$($correlation[\'enabled\'])" -eq \'true\' -and "$($correlation[\'accountFieldId\'])" -notin $fieldIds) {',
        '            $problems.Add(\'Correlation is on, but its accountFieldId is not the identifier of a mapping field in the file.\')',
        '        }',
        '',
        '        # The report',
        '        $checklist = $data[\'migration\']?[\'checklist\']',
        '        if ($null -eq $checklist) { $problems.Add(\'No migration.checklist: the import ticks nothing off.\') }',
        '        else {',
        '            $expected = @(\'isMappingConfigConverted\') + @($checklistScripts.Keys)',
        '            foreach ($key in $expected) { if ("$($checklist[$key])" -notin \'true\', \'false\') { $problems.Add("migration.checklist.$key has to be true or false.") } }',
        '            foreach ($set in $data[\'configuration\'][\'permissions\']) {',
        '                $setName = "$($set[\'displayName\'])"',
        '                if ("$($checklist[\'convertedPermissionDefinitions\']?[$setName])" -notin \'true\', \'false\') { $problems.Add("migration.checklist.convertedPermissionDefinitions has no true or false for `"$setName`".") }',
        '            }',
        '            if ($null -eq $checklist[\'convertedResourceScripts\']) { $problems.Add(\'migration.checklist.convertedResourceScripts is missing ({} when there are no resources).\') }',
        '            $open = $original[\'configuration\'][\'migrationStatus\']?[\'checklist\']',
        '            if ($null -ne $open) {',
        '                foreach ($difference in Compare-Json $open $checklist) {',
        '                    if ($difference -match \'\\((added|removed)\\)$\') { $problems.Add("migration.checklist does not have the keys of HelloID\'s checklist: $difference") }',
        '                }',
        '            }',
        '        }',
        '        if ($data[\'migration\']?[\'notes\'] -isnot [System.Text.Json.Nodes.JsonArray]) { $problems.Add(\'migration.notes has to be an array.\') }',
        '',
        '        foreach ($warning in $warnings) { Write-Output "CHECK   $warning" }',
        '        foreach ($problem in $problems) { Write-Output "PROBLEM $problem" }',
        '        Write-Output \'\'',
        '        if ($problems.Count) {',
        '            Write-Output "$($problems.Count) problem(s). Fix them in the folder, then run `"build`" and `"verify`" again."',
        '            exit 1',
        '        }',
        '        Write-Output "No problems found in $([System.IO.Path]::GetFileName($Import))$(if ($warnings.Count) { " ($($warnings.Count) to check)" })."',
        '        Write-Output \'Not checked here: whether each script still does what the v1 script did.\'',
        '    }',
        '}',
    ].join('\r\n').replaceAll('HelloID-Migration-Tool.ps1', MIGRATION_TOOL_FILE_NAME) + '\r\n';

    // Only PowerShell v1 systems are to be migrated
    const canMigrate = (entry) => entry.templateIdentifier === POWERSHELL_V1;

    async function collectMigrationExport(name, report) {
        const data = await collectSystemExport(name, report);
        const open = isPlainObject(data.configuration.migrationStatus);
        if (data.templateIdentifier !== POWERSHELL_V1 && !(data.templateIdentifier === POWERSHELL_V2 && open)) {
            throw new Error(data.templateIdentifier === POWERSHELL_V2
                ? `"${name}" is a PowerShell v2 system without an open migration: there is nothing to convert.`
                : `"${name}" is of type "${data.templateIdentifier}": only PowerShell v1 systems are migrated.`);
        }
        return data;
    }

    // extrasNow: the handoff and the tool, when this export saved them
    // (once per visit of the page)
    function migrationNotice(data, { extrasNow = [] } = {}) {
        const started = data.templateIdentifier === POWERSHELL_V2;
        return (extrasNow.length
            ? `Three files were saved: the export of "${data.displayName}", and in your downloads folder ` +
              `"${HANDOFF_FILE_NAME}" and "${MIGRATION_TOOL_FILE_NAME}" (your browser may ask whether this site ` +
              'may download more than one file, and whether to keep a PowerShell file).\n\n'
            : `The export of "${data.displayName}" was saved. "${HANDOFF_FILE_NAME}" and ` +
              `"${MIGRATION_TOOL_FILE_NAME}" were saved earlier during this visit of the page, so not again ` +
              '(they are the same for every system).\n\n') +
               'Give the handoff, the tool and the exports of the systems to migrate to a Claude agent: the ' +
               'handoff and the tool are the same for all of them. The agent answers with a file per system ' +
               'for the Import button.\n\n' +
               (started
                   ? 'The migration of this system is started, so the file of the agent can be imported right away.'
                   : 'The migration of this system is not started yet. The import of the file of the agent ' +
                     'asks whether to start it: from then on the system is disabled until the migration is ' +
                     'completed.') +
               warn(data.secretsIncluded ? '\n\nThe export has the SECRETS of the system in it.' : '') +
               warn(data.couldNotRead ? `\n\nThe export was saved without: ${data.couldNotRead.join(', ')}.` : '');
    }

    // appliesTo: (the system in HelloID's list) -> has the button a use
    // for it? The button is only shown for the systems it is for.
    // extraFiles: { name, text, type } of what is saved with the export
    const EXPORT_KINDS = {
        migration: {
            title: 'Export for the migration to PowerShell v2: the configuration, and the handoff and tool for a ' +
                   'Claude agent',
            icon: 'fa-solid fa-wand-magic-sparkles',
            suffix: ' - PowerShell v1 to v2',
            steps: CONFIGURATION_STEPS,
            collect: collectMigrationExport,
            notice: migrationNotice,
            appliesTo: canMigrate,
            extraFiles: [
                { name: HANDOFF_FILE_NAME, text: HANDOFF, type: 'text/markdown' },
                { name: MIGRATION_TOOL_FILE_NAME, text: MIGRATION_TOOL, type: 'text/plain' },
            ],
        },
        configuration: {
            title: 'Export the configuration to a JSON file',
            icon: 'fa-solid fa-download',
            suffix: '',
            steps: CONFIGURATION_STEPS,
            collect: collectSystemExport,
            notice: configurationNotice,
        },
        granted: {
            title: 'Export the granted entitlements (per person) to a JSON file',
            icon: 'fa-solid fa-list-check',
            suffix: ' - granted entitlements',
            steps: GRANTED_STEPS,
            collect: collectGrantedExport,
            notice: (data) => (data.complete ? ''
                : warn('The file may not have all granted entitlements: HelloID returned as many rows as were ' +
                       'asked for. Raise the setting "Grids: max rows to fetch" and export again.')),
        },
    };

    // The export buttons that are only for some systems, with the name
    // of their system (see refreshExportButtons)
    const LIMITED_EXPORT_CLASS = 'tm-export-limited';
    const limitedExports = new WeakMap(); // button -> { getName, kind }

    // Shows those buttons for the systems they are for, and only for
    // those: a system that isn't known (yet) doesn't have them
    function refreshExportButtons() {
        document.querySelectorAll(`.${LIMITED_EXPORT_CLASS}`).forEach(btn => {
            const { getName, kind } = limitedExports.get(btn) ?? {};
            const entry = systemEntries.get(getName?.());
            const display = entry && kind?.appliesTo(entry) ? '' : 'none';
            if (btn.style.display !== display) btn.style.display = display;
        });
        // The same for the buttons of extensions
        extensionButtons.forEach(button => button.refresh?.());
    }

    // getName is called at click time
    function createExportButton(getName, className = 'btn btn-default btn-xs', kind = EXPORT_KINDS.configuration) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = className;
        btn.title = kind.title;
        if (kind.appliesTo) {
            btn.classList.add(LIMITED_EXPORT_CLASS);
            limitedExports.set(btn, { getName, kind });
            const entry = systemEntries.get(getName());
            if (!entry || !kind.appliesTo(entry)) btn.style.display = 'none';
        }
        const icon = document.createElement('i');
        icon.className = kind.icon;
        btn.appendChild(icon);

        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            btn.disabled = true;
            icon.className = 'fa-solid fa-spinner fa-spin';
            let result = kind.icon;
            try {
                if (await exportSystem(getName(), kind)) result = 'fa-solid fa-check';
            } catch (err) {
                result = 'fa-solid fa-xmark';
                if (!err?.shown) {
                    console.warn('[HelloID UX] Export failed', err);
                    alert(`Export failed.\n\n${err?.message ?? err}`);
                }
            }
            icon.className = result;
            btn.disabled = false;
            setTimeout(() => { icon.className = kind.icon; }, SETTINGS.copyFeedbackMs);
        });
        return btn;
    }

    // --- Dialog ---
    // A message in a card on top of the page, in HelloID's own styles: it
    // scrolls when the text is long, and the text can be selected and
    // copied (the browser's own alert/confirm cut long texts off).
    // With confirm: Cancel and Continue; resolves to true for Continue.
    // With alternative (a label): a button in between, for another way to
    // continue; resolves to 'alternative' for that one.
    // With content (an element): that is shown instead of the text, which
    // is then only what the Copy button copies.
    // With confirmLabel, confirmClass and confirmIcon: another Continue
    // button (e.g. HelloID's yellow Confirm).
    // Errors and warnings in the text (see error and warn) are shown
    // bold, errors red; with any, the buttons that go on are disabled for
    // the first seconds.
    const DIALOG_CLASS = 'tm-dialog';

    function showDialog(title, text, {
        confirm = false, alternative = null, content = null,
        confirmLabel = 'Continue', confirmClass = 'btn-primary', confirmIcon = null,
    } = {}) {
        return new Promise(resolve => {
            const dialog = document.createElement('dialog');
            dialog.className = DIALOG_CLASS;

            const heading = document.createElement('h5');
            heading.textContent = title;

            const body = content ?? document.createElement('pre');
            if (content) content.classList.add('tm-dialog-content');
            else renderMessage(body, text);
            body.tabIndex = 0; // can take the focus, so the keyboard scrolls it

            const footer = document.createElement('div');
            footer.className = 'tm-dialog-footer';
            const button = (label, className, onClick, iconClass = null) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = `btn btn-sm ${className}`;
                btn.textContent = label;
                if (iconClass) {
                    const icon = document.createElement('i');
                    icon.className = iconClass;
                    btn.prepend(icon, ' ');
                }
                btn.addEventListener('click', onClick);
                footer.appendChild(btn);
                return btn;
            };
            const copy = button('Copy text', 'btn-primary tm-dialog-copy', async () => {
                copy.textContent = await copyToClipboard(withoutMarks(text)) ? 'Copied' : 'Copy failed';
                setTimeout(() => { copy.textContent = 'Copy text'; }, SETTINGS.copyFeedbackMs);
            });
            copy.style.marginRight = 'auto'; // on the left, the others on the right
            if (confirm) {
                button('Cancel', 'btn-default', () => dialog.close('cancel'), confirmIcon && 'fa-solid fa-xmark');
            }
            // (as valid a choice as Continue: the same color)
            const other = alternative ? button(alternative, 'btn-primary', () => dialog.close('alternative')) : null;
            const ok = confirm ? button(confirmLabel, confirmClass, () => dialog.close('ok'), confirmIcon)
                : button('Close', 'btn-primary', () => dialog.close('ok'));
            if (!content && hasWarnings(text)) holdButtons([other, ok].filter(Boolean));
            // (Escape is Cancel in a confirmation, and Close otherwise)
            dialog.addEventListener('cancel', (e) => { if (!confirm && ok.disabled) e.preventDefault(); });

            // Also closed with Escape: that counts as Cancel
            dialog.addEventListener('close', () => {
                dialog.remove();
                resolve(dialog.returnValue === 'alternative' ? 'alternative' : dialog.returnValue === 'ok');
            });
            // Keep typing away from the page's own key handlers
            dialog.addEventListener('keydown', (e) => e.stopPropagation());

            dialog.append(heading, body, footer);
            addStyles();
            document.body.appendChild(dialog);
            dialog.showModal();
            // Not the primary button for a confirmation: Enter shouldn't
            // start an import by accident
            (confirm || ok.disabled ? body : ok).focus();
        });
    }

    // The same card for a job in steps: lists the steps with their state,
    // updated while they run. It can't be closed until the job is over.
    //   set(index, state, detail): waiting, busy, done, failed or skipped;
    //                    detail: shown behind the step ("12/40"), kept
    //                    until another one is given
    //   failBusy():      the job stopped: its busy steps failed
    //   close():         closes the card, without the user
    //   finish(message): adds the closing text, lets the user close the
    //                    card (some seconds later, when a step failed or
    //                    the text has warnings); resolves when that happens
    const PROGRESS_ICONS = { waiting: '•', busy: '⏳', done: '✅', failed: '❌', skipped: '–' };

    function showProgress(title, names) {
        const states = names.map(() => 'waiting');
        const details = names.map(() => '');
        let closing = '';
        const text = () => names.map((name, i) => {
            const line = `${PROGRESS_ICONS[states[i]]} ${name}${details[i] ? ` (${details[i]})` : ''}`;
            return states[i] === 'failed' ? error(line) : line;
        }).join('\n') + closing;

        const dialog = document.createElement('dialog');
        dialog.className = DIALOG_CLASS;
        const heading = document.createElement('h5');
        heading.textContent = title;
        const body = document.createElement('pre');
        body.tabIndex = 0;
        const render = () => renderMessage(body, text());

        const footer = document.createElement('div');
        footer.className = 'tm-dialog-footer';
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'btn btn-sm btn-primary tm-dialog-copy';
        copy.textContent = 'Copy text';
        copy.style.marginRight = 'auto';
        copy.addEventListener('click', async () => {
            copy.textContent = await copyToClipboard(withoutMarks(text())) ? 'Copied' : 'Copy failed';
            setTimeout(() => { copy.textContent = 'Copy text'; }, SETTINGS.copyFeedbackMs);
        });
        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'btn btn-sm btn-primary';
        close.textContent = 'Close';
        close.disabled = true; // until the job is over
        close.addEventListener('click', () => dialog.close());
        footer.append(copy, close);

        // Escape closes a dialog: not while the job runs
        dialog.addEventListener('cancel', (e) => { if (close.disabled) e.preventDefault(); });
        dialog.addEventListener('keydown', (e) => e.stopPropagation());
        const closed = new Promise(resolve => dialog.addEventListener('close', () => {
            dialog.remove();
            resolve();
        }));

        dialog.append(heading, body, footer);
        render();
        addStyles();
        document.body.appendChild(dialog);
        dialog.showModal();
        body.focus();

        return {
            set(index, state, detail) {
                states[index] = state;
                if (detail !== undefined) details[index] = detail;
                render();
            },
            failBusy() {
                states.forEach((state, i) => { if (state === 'busy') states[i] = 'failed'; });
                render();
            },
            close() {
                dialog.close();
            },
            finish(message) {
                closing = `\n\n${message}`;
                render();
                // The job is over. With warnings or a failed step: Close
                // only some seconds after that.
                if (hasWarnings(text())) {
                    holdButtons([close]);
                    body.focus();
                } else {
                    close.disabled = false;
                    close.focus();
                }
                return closed;
            },
        };
    }

    // --- Import: what to import ---
    // Before an import writes anything, the user chooses what it does:
    // overwrite what matches or make something new (with a name of its
    // own), which parts of the file to import, and which links to other
    // things to make.
    //   intro:  text above the choices (marks as in showDialog)
    //   modes:  [{ value, label, parts }]; the first one is chosen. With fewer
    //           than two there is nothing to choose. With two or more, the
    //           groups are on a page of their own, after Next; a mode with
    //           parts: false has no such page (it is chosen with none).
    //   name:   { label, value, when: (mode) -> is it asked? }
    //   groups: [{ title, items: [{ key, label, detail, checked, fixed }] }];
    //           a fixed item is always imported (its box can't be cleared)
    // Resolves to { mode, name, chosen: Set of keys }, or null (cancelled).
    function chooseImport(title, { intro = '', modes = [], name = null, groups = [] } = {}) {
        return new Promise(resolve => {
            addStyles();
            const dialog = make('dialog', { className: `${DIALOG_CLASS} tm-choose` });
            const body = make('div', { className: 'tm-dialog-content' });
            if (intro) {
                const text = make('pre');
                renderMessage(text, intro);
                body.appendChild(text);
            }
            // With modes to choose from, two pages: first what to do (and
            // the name), then, for a mode with parts, what to import
            const first = [];  // the elements of the first page
            const second = []; // and of the second
            let mode = modes[0]?.value;
            const modeOf = () => modes.find(option => option.value === mode);
            const nameInput = name ? make('input', { type: 'text', className: 'form-control', value: name.value ?? '' }) : null;
            const nameRow = name ? make('label', { className: 'tm-choose-name' }, name.label, nameInput) : null;
            const showName = () => { if (nameRow) nameRow.hidden = name.when ? !name.when(mode) : false; };
            if (modes.length > 1) {
                const box = make('div', { className: 'tm-choose-group' }, make('strong', {}, 'What to do'));
                const radioName = `tm-mode-${Math.random().toString(36).slice(2)}`;
                modes.forEach((option, i) => {
                    const radio = make('input', { type: 'radio', name: radioName, checked: i === 0 });
                    radio.addEventListener('change', () => { mode = option.value; showName(); });
                    box.appendChild(make('label', { className: 'tm-choose-item' }, radio, ` ${option.label}`));
                });
                body.appendChild(box);
                first.push(box);
            }
            if (nameRow) {
                body.appendChild(nameRow);
                first.push(nameRow);
            }
            showName();
            const boxes = [];
            groups.filter(group => group.items.length).forEach(group => {
                const box = make('div', { className: 'tm-choose-group' }, make('strong', {}, group.title));
                group.items.forEach(item => {
                    const check = make('input', { type: 'checkbox', checked: item.fixed || item.checked !== false,
                        disabled: Boolean(item.fixed) });
                    boxes.push([item.key, check]);
                    box.appendChild(make('label', { className: 'tm-choose-item' }, check, ` ${item.label}`,
                        item.detail ? make('small', { className: 'text-muted' }, ` (${item.detail})`) : null));
                });
                body.appendChild(box);
                second.push(box);
            });

            const problem = make('small', { className: 'text-danger tm-choose-problem' });
            const cancel = make('button', { type: 'button', className: 'btn btn-sm btn-default' }, 'Cancel');
            const back = make('button', { type: 'button', className: 'btn btn-sm btn-default', hidden: true }, 'Back');
            const next = make('button', { type: 'button', className: 'btn btn-sm btn-primary' }, 'Next');
            const paged = modes.length > 1;
            let page = paged ? 1 : 2; // (without modes: everything on one page)
            const showPage = (number) => {
                page = number;
                problem.textContent = '';
                if (paged) {
                    first.forEach(el => { el.hidden = page !== 1; });
                    if (page === 1) showName();
                    second.forEach(el => { el.hidden = page !== 2; });
                    back.hidden = page !== 2;
                }
                body.focus();
            };
            showPage(page);
            let answer = null;
            cancel.addEventListener('click', () => dialog.close());
            back.addEventListener('click', () => showPage(1));
            next.addEventListener('click', () => {
                const asked = nameRow && (paged ? name.when?.(mode) ?? true : !nameRow.hidden);
                if ((page === 1 || !paged) && asked && !nameInput.value.trim()) {
                    problem.textContent = 'Give it a name.';
                    nameInput.focus();
                    return;
                }
                // A mode without parts (e.g. a new system, which asks for
                // them itself) goes on without the second page
                const withParts = boxes.length && modeOf()?.parts !== false;
                if (page === 1 && withParts) {
                    showPage(2);
                    return;
                }
                const chosen = new Set(withParts ? boxes.filter(([, check]) => check.checked).map(([key]) => key) : []);
                if (withParts && !chosen.size) {
                    problem.textContent = 'Choose at least one thing to import.';
                    return;
                }
                answer = { mode, name: asked ? nameInput.value.trim() : null, chosen };
                dialog.close();
            });
            dialog.addEventListener('close', () => {
                dialog.remove();
                resolve(answer);
            });
            dialog.addEventListener('keydown', (e) => e.stopPropagation());
            dialog.append(make('h5', {}, title), body, make('div', { className: 'tm-dialog-footer' }, problem, cancel, back, next));
            document.body.appendChild(dialog);
            dialog.showModal();
            body.focus();
        });
    }

    // --- Import of a system's configuration ---
    // The Import button (next to HelloID's "Add new system" button) reads
    // a file made by the Export button and compares it with the system it
    // was exported from, found by the system ID in the file. It shows
    // what differs and, after a confirmation, writes that to HelloID.
    // Without such a system, a new one is made (also after a confirmation).

    // What to write per type of target system (templateIdentifier), each
    // step being one request:
    //   name:   what it writes, for the summary
    //   path:   where to
    //   method: how
    //   body:   (configuration from the file, current one, all systems)
    //           -> what to send
    //   requests: (configuration, current) -> the requests to send instead
    //           of the step itself (each with name, path, method, body, or
    //           with name and run: (id) -> sends it), for a part that
    //           takes a request per item
    //   before: requests to send first, each with name, path, method, body
    //           and optionally when: (current) -> is it needed?
    //   resetsFieldIds: the mapping fields have new IDs afterwards
    //   usesFieldIds: sent again after such a step, with the new IDs
    //   note:   what else the user should know, for the summary
    //   changes: (configuration, current) -> the names of the parts it
    //           would change, when that's not simply what differs in body
    //   applies: (configuration) -> can the step be sent for this file?
    //           A step that can't is left out; what it would have changed
    //           is shown as not importable.
    //   keys:   the parts of the configuration it writes ("a.b": b within
    //           a). A step that is not chosen keeps what the system has
    //           of these, also in the requests of the other steps (see
    //           withUnchosen).
    // Parts of a configuration that more steps point at
    const CORRELATION = 'correlationConfiguration';
    const UNIQUENESS = 'mappingConfiguration.uniquenessConfiguration';
    const MAPPING_FIELDS = 'mappingConfiguration.fields';

    // The default values of a configuration form (its fields, or an
    // object with them), by their keys: fields may be in groups, and a
    // key may be dotted ("text.required")
    function formDefaults(form) {
        const values = {};
        const walk = (fields) => (Array.isArray(fields) ? fields : []).forEach(field => {
            if (!isPlainObject(field)) return;
            if (field.key && field.defaultValue !== undefined) setPath(values, String(field.key), structuredClone(field.defaultValue));
            walk(field.fieldGroup);
        });
        walk(Array.isArray(form) ? form : form?.fields);
        return values;
    }

    // Values for a form that are not imported: what the system has, and
    // the form's default where it has nothing
    const valuesOrDefaults = (form, values) => mergeSettings(formDefaults(form), isPlainObject(values) ? values : {});

    // The configuration to write when steps were left out (unchosen): what
    // they would write is what the system has (a new one: what HelloID
    // gave it), so the other steps don't send it along either. Values that
    // are left out get the defaults of the form. Correlation and the
    // unique fields point at mapping fields by ID: when they come from
    // another side than the mapping, they are pointed at the field with
    // the same name.
    function withUnchosen(configuration, current, unchosen) {
        const keys = new Set(unchosen.flatMap(step => step.keys ?? []));
        if (!keys.size) return configuration;
        const result = { ...configuration, mappingConfiguration: { ...configuration.mappingConfiguration } };
        keys.forEach(key => {
            const [outer, inner] = key.split('.');
            if (key === 'scriptConfiguration') return; // (below, once the form is known)
            if (inner) result[outer] = { ...result[outer], [inner]: structuredClone(current[outer]?.[inner]) };
            else result[key] = structuredClone(current[key]);
        });
        if (keys.has('scriptConfiguration')) {
            result.scriptConfiguration = valuesOrDefaults(result.scriptConfigurationForm, current.scriptConfiguration);
        }

        const fieldsOf = (c) => c?.mappingConfiguration?.fields ?? [];
        const sideOf = (key) => (keys.has(key) ? current : configuration);
        const fields = sideOf(MAPPING_FIELDS);
        const nameIn = (side, id) => fieldsOf(side).find(f => f.identifier === id)?.name;
        const idOf = (name) => fieldsOf(result).find(f => f.name === name)?.identifier ?? null;
        if (sideOf(CORRELATION) !== fields && isPlainObject(result[CORRELATION])) {
            const name = nameIn(sideOf(CORRELATION), result[CORRELATION].accountFieldId);
            if (result[CORRELATION].enabled === true && !idOf(name)) {
                throw new Error(`Correlation is on mapping field "${name ?? result[CORRELATION].accountFieldId}", which the ` +
                                'mapping that the system will have does not have. Import Correlation and the mapping ' +
                                'together, or neither.');
            }
            result[CORRELATION] = { ...result[CORRELATION], accountFieldId: idOf(name) };
        }
        const unique = result.mappingConfiguration.uniquenessConfiguration;
        if (sideOf(UNIQUENESS) !== fields && Array.isArray(unique?.selectedUniqueFields)) {
            // (a field that the mapping won't have can't be checked)
            result.mappingConfiguration.uniquenessConfiguration = {
                ...unique,
                selectedUniqueFields: unique.selectedUniqueFields
                    .map(id => idOf(nameIn(sideOf(UNIQUENESS), id))).filter(Boolean),
            };
        }
        return result;
    }

    // A file that says "partial": true (see partial in importData): its
    // mapping fields are merged by name into those of the system (a field
    // of the system that the file has is replaced, keeping its ID; a new
    // one is added), and its configuration values key by key. The
    // correlation and the unique fields may name a field by its ID in the
    // file, its ID in the system, or its name.
    function mergeByField(configuration, current, file) {
        const result = { ...configuration };
        if (isPlainObject(file.scriptConfiguration)) {
            result.scriptConfiguration = mergeSettings(
                isPlainObject(current.scriptConfiguration) ? current.scriptConfiguration : {}, file.scriptConfiguration);
        }
        const currentFields = current.mappingConfiguration?.fields ?? [];
        const fileFields = Array.isArray(file.mappingConfiguration?.fields) ? file.mappingConfiguration.fields : null;
        const fields = !fileFields ? currentFields : [
            ...currentFields.map(field => {
                const mine = fileFields.find(f => f.name === field.name);
                return mine ? { ...mine, identifier: field.identifier } : field;
            }),
            ...fileFields.filter(f => !currentFields.some(c => c.name === f.name))
                .map(f => ({ ...f, identifier: f.identifier ?? `new:${f.name}` })),
        ];
        const idOf = (ref) => {
            if (ref === null || ref === undefined) return ref;
            const name = fileFields?.find(f => f.identifier === ref)?.name ??
                         currentFields.find(f => f.identifier === ref)?.name ?? ref;
            return fields.find(f => f.name === name)?.identifier ?? ref;
        };
        result.mappingConfiguration = { ...result.mappingConfiguration, fields };
        const unique = result.mappingConfiguration.uniquenessConfiguration;
        if (Array.isArray(unique?.selectedUniqueFields)) {
            result.mappingConfiguration.uniquenessConfiguration =
                { ...unique, selectedUniqueFields: unique.selectedUniqueFields.map(idOf) };
        }
        if (isPlainObject(result.correlationConfiguration)) {
            const correlation = result.correlationConfiguration;
            result.correlationConfiguration = { ...correlation, accountFieldId: idOf(correlation.accountFieldId) };
            if (correlation.enabled === true && !fields.some(f => f.identifier === result.correlationConfiguration.accountFieldId)) {
                throw new Error(`Correlation is on, but its field (${correlation.accountFieldId}) is not in the file's ` +
                                'mapping nor in the system\'s. Nothing was imported.');
            }
        }
        return result;
    }
    const GENERAL_FIELDS = ['displayName', 'description', 'icon', 'isDisabled', 'executeOnPremises',
        'limitConcurrentActionsConfiguration'];
    // For every type: these are stored apart from the type's configuration
    const SHARED_IMPORT_STEPS = [
        // The systems this one waits for. The request wants more about each
        // of them than the configuration has; that comes from the list of
        // systems. Systems that aren't in this environment are left out
        // (see findDependency).
        {
            name: 'Depends on systems',
            keys: ['dependOnSystems'],
            path: (id) => `/service/provisioning-api/api/target-systems/${id}/depend-on-systems`,
            method: 'POST',
            body: (configuration, current, systems) => ({
                dependOnSystems: (configuration.dependOnSystems ?? [])
                    .map(dependency => findDependency(dependency, systems)).filter(Boolean)
                    .map(system => ({
                        systemId: system.systemId,
                        displayName: system.displayName,
                        internalSystemReferenceName: system.internalSystemReferenceName,
                        templateIdentifier: system.templateIdentifier,
                    })),
            }),
            changes: (configuration, current) => {
                const ids = (c) => (c.dependOnSystems ?? []).map(d => d.systemId).sort().join();
                return ids(configuration) === ids(current) ? [] : ['dependOnSystems'];
            },
        },
        // Stored apart from the configuration; here it goes along with it
        // (see agentSelection in the import)
        {
            name: 'Agents for on-premises execution',
            keys: ['agentSelection'],
            path: AGENT_SELECTION_PATH,
            method: 'POST',
            body: (configuration) => configuration.agentSelection ?? [],
            changes: (configuration, current) =>
                (sameAgentSelection(configuration.agentSelection, current.agentSelection) ? [] : ['agentSelection']),
        },
    ];
    // The requests that make the system's permission sets those of the
    // file. HelloID takes the whole list in a request, but refuses one
    // that adds or deletes more than one set. So: a request per set to
    // add, one per set to delete, and a last one for what changed in the
    // sets that stay (not along with the others: HelloID may not take
    // that either). Each is built from the sets as the system has them
    // at that moment, as HelloID gives a new set an ID of its own.
    const PERMISSIONS_PATH = (id) => `/connector/powershell-target/api/configuration/${id}/permissions`;

    function permissionRequests(configuration, current) {
        // By ID, or else by name (see changedParts)
        const match = (set, sets) => sets.find(o => o.identification === set.identification) ??
            sets.find(o => o.displayName === set.displayName);
        const withoutId = ({ identification, ...set }) => JSON.stringify(set);
        const fileSets = configuration.permissions ?? [];
        const currentSets = current.permissions ?? [];
        const read = async (id) =>
            (await fetchFromGateway(`/connector/powershell-target/api/configuration/${id}`)).permissions ?? [];
        const send = (id, permissions) => sendToGateway(PERMISSIONS_PATH(id), 'POST', { permissions });

        const changed = fileSets.some(set => match(set, currentSets) &&
                                             withoutId(set) !== withoutId(match(set, currentSets)));
        return [
            ...fileSets.filter(set => !match(set, currentSets)).map(set => ({
                name: `Permission set "${set.displayName}" (new)`,
                run: async (id) => send(id, [...await read(id), set]),
            })),
            ...currentSets.filter(set => !match(set, fileSets)).map(set => ({
                name: `Permission set "${set.displayName}" (delete)`,
                run: async (id) => {
                    const now = await read(id);
                    const gone = match(set, now);
                    if (gone) await send(id, now.filter(o => o !== gone));
                },
            })),
            // The sets of the file, in its order, with the IDs they have here
            ...(!changed ? [] : [{
                name: 'Permission sets (changes)',
                run: async (id) => {
                    const now = await read(id);
                    await send(id, fileSets.map(set => (
                        { ...set, identification: match(set, now)?.identification ?? set.identification })));
                },
            }]),
        ];
    }

    const POWERSHELL_IMPORT_STEPS = [
        {
            name: 'General settings',
            keys: GENERAL_FIELDS,
            path: (id) => `/connector/powershell-target/api/configuration/${id}/general`,
            method: 'POST',
            body: (configuration) => Object.fromEntries(GENERAL_FIELDS.map(f => [f, configuration[f]])),
        },
        ...SHARED_IMPORT_STEPS,
        {
            name: 'Configuration values',
            keys: ['scriptConfiguration'],
            path: (id) => `/connector/powershell-target/api/configuration/${id}/script-configuration`,
            method: 'POST',
            body: (configuration) => ({ scriptConfiguration: configuration.scriptConfiguration }),
        },
        {
            name: 'Account scripts and configuration form',
            keys: ['scripts', 'scriptConfigurationForm'],
            path: (id) => `/connector/powershell-target/api/configuration/${id}/account`,
            method: 'POST',
            body: (configuration) => ({
                scripts: Object.fromEntries(Object.entries(configuration.scripts ?? {})
                    .filter(([key]) => key.startsWith('account'))),
                scriptConfigurationForm: configuration.scriptConfigurationForm,
                scriptConfiguration: configuration.scriptConfiguration,
            }),
        },
        // All thresholds in one request
        {
            name: 'Thresholds',
            keys: ['thresholds'],
            path: (id) => `/connector/powershell-target/api/configuration/${id}/thresholds`,
            method: 'POST',
            body: (configuration) => configuration.thresholds ?? [],
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c === 'thresholds'),
        },
        // All resources (with their scripts) in one request. They belong
        // to the system they are sent to; one that the system already has
        // (same name) keeps the ID it has there.
        {
            name: 'Resources',
            keys: ['resources'],
            path: POWERSHELL_RESOURCES_PATH,
            method: 'POST',
            body: (configuration, current) => (configuration.resources ?? []).map(resource => ({
                ...resource,
                systemId: current.systemId,
                // In a new system: an ID of its own, as the file's may be
                // in use by the system it was exported from
                resourceDefinitionId: matchingResource(resource, current.resources ?? [])?.resourceDefinitionId ??
                    (current.isNew ? crypto.randomUUID() : resource.resourceDefinitionId),
            })),
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c.startsWith(RESOURCE)),
        },
        // The permission sets (with their scripts): a request per set that
        // is added or deleted, then one for the sets that changed (see
        // permissionRequests)
        {
            name: 'Permissions',
            keys: ['permissions'],
            note: 'set by set: adds the new ones, deletes the ones that are not in the file, then changes the others',
            requests: permissionRequests,
            path: PERMISSIONS_PATH,
            method: 'POST',
            body: (configuration) => ({ permissions: configuration.permissions ?? [] }),
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c.startsWith(PERMISSION_SET)),
        },
        // The whole mapping, in the format of HelloID's own mapping export
        // ("v1"): names instead of the numbers the configuration has.
        // That request only adds fields, so first all fields are deleted,
        // which in turn needs correlation to be off. The new fields get new
        // IDs: correlation (next step) always has to be set again after this.
        {
            name: 'Mapping (all fields)',
            keys: [MAPPING_FIELDS],
            resetsFieldIds: true,
            note: 'replaces the whole mapping: turns correlation off, deletes all fields, then adds those of the file',
            before: [
                {
                    name: 'Turn correlation off',
                    when: (current) => current.correlationConfiguration?.enabled === true,
                    path: (id) => `/connector/powershell-target/api/configuration/${id}/correlation-configuration`,
                    method: 'POST',
                    body: (configuration, current) => ({ ...current.correlationConfiguration, enabled: false }),
                },
                {
                    name: 'Delete all mapping fields',
                    path: (id) => `/connector/powershell-target/api/mapping/${id}/fields`,
                    method: 'DELETE',
                },
            ],
            path: (id) => `/connector/powershell-target/api/mapping/${id}/import`,
            method: 'POST',
            body: (configuration) => ({
                Version: 'v1',
                MappingFields: (configuration.mappingConfiguration?.fields ?? []).map(field => ({
                    Name: field.name,
                    Description: field.description,
                    Type: mappingName(MAPPING_TYPES, field.type, 'type', field),
                    MappingActions: (field.mappingActions ?? []).map(action => ({
                        MapForActions: (action.entitlementActions ?? [])
                            .map(n => mappingName(MAPPING_ACTIONS, n, 'action', field)),
                        MappingMode: mappingName(MAPPING_MODES, action.mode, 'mode', field),
                        Value: JSON.stringify(action.value ?? null),
                        UsedInNotifications: action.usedInNotifications === true,
                        StoreInAccountData: action.storeInAccountData === true,
                    })),
                })),
                UniqueFieldNames: (configuration.mappingConfiguration?.uniquenessConfiguration
                    ?.selectedUniqueFields ?? []).map(id => mappingFieldName(configuration, id)),
            }),
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c.startsWith(MAPPING_FIELD)),
        },
        // The fields to check are given by their IDs in the system as it is
        // then, like the correlation field below
        {
            name: 'Uniqueness check',
            keys: [UNIQUENESS],
            usesFieldIds: true,
            path: (id) => `/connector/powershell-target/api/mapping/${id}/uniqueness`,
            method: 'POST',
            body: (configuration, current) => {
                const { script, mappingEntitlementActions, selectedUniqueFields } =
                    configuration.mappingConfiguration?.uniquenessConfiguration ?? {};
                const currentFields = current.mappingConfiguration?.fields ?? [];
                return {
                    script,
                    mappingEntitlementActions,
                    selectedUniqueFields: (selectedUniqueFields ?? []).map(id => {
                        const name = mappingFieldName(configuration, id);
                        const field = currentFields.find(f => f.name === name);
                        if (!field) throw new Error(`The unique field "${name}" is not in the mapping.`);
                        return field.identifier;
                    }),
                };
            },
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c === UNIQUENESS),
        },
        // The correlation field is given by its ID in the system as it is
        // then (after the mapping step: its new ID), found by its name.
        // On or off as in the file.
        // HelloID refuses the request without a field, so a file without
        // one (a system that never had correlation, as its scripts do
        // that themselves) has nothing to send here.
        {
            name: 'Correlation',
            keys: [CORRELATION],
            usesFieldIds: true,
            applies: (configuration) => configuration.correlationConfiguration?.enabled === true ||
                (configuration.mappingConfiguration?.fields ?? [])
                    .some(f => f.identifier === configuration.correlationConfiguration?.accountFieldId),
            path: (id) => `/connector/powershell-target/api/configuration/${id}/correlation-configuration`,
            method: 'POST',
            body: (configuration, current) => {
                const { enabled, accountFieldId, personPropertyPath } = configuration.correlationConfiguration ?? {};
                const name = mappingFieldName(configuration, accountFieldId);
                const field = (current.mappingConfiguration?.fields ?? []).find(f => f.name === name);
                if (enabled && !field) {
                    const inFile = (configuration.mappingConfiguration?.fields ?? [])
                        .some(f => f.identifier === accountFieldId);
                    throw new Error(inFile
                        ? `Correlation is on in the file, but its field ("${name}") is not in the mapping of the system.`
                        : 'Correlation is on in the file, but correlationConfiguration.accountFieldId ' +
                          `(${accountFieldId}) is not the identifier of a mapping field in the file. ` +
                          'Set it to the identifier of the field to correlate on.');
                }
                return { enabled: enabled === true, accountFieldId: field?.identifier ?? null, personPropertyPath };
            },
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c === CORRELATION),
        },
    ];

    // Name of the mapping field with this ID (IDs differ per system and
    // change when the mapping is imported; names don't)
    const mappingFieldName = (configuration, identifier) =>
        (configuration.mappingConfiguration?.fields ?? []).find(f => f.identifier === identifier)?.name ?? identifier;

    // The names HelloID's mapping export uses for the numbers in the
    // configuration. Another number stops the import instead of being
    // guessed.
    const MAPPING_TYPES = { 1: 'Text', 2: 'Array' };
    const MAPPING_MODES = { 0: 'None', 1: 'Fixed', 2: 'Field', 3: 'Complex' };
    const MAPPING_ACTIONS = { 1: 'Create', 2: 'Enable', 3: 'Update', 4: 'Disable', 5: 'Delete' };

    function mappingName(names, number, what, field) {
        if (!(number in names)) {
            throw new Error(`Mapping field "${field.name}" has ${what} ${number}, which this script doesn't know.`);
        }
        return names[number];
    }

    // A system the file's system depends on, as it is in this environment:
    // found by its ID or, for a file from another environment, by its name
    // (unless the user chose not to: matchByName false)
    const findDependency = (dependency, systems) =>
        systems.find(s => s.systemId === dependency.systemId) ??
        systems.find(s => dependency.matchByName !== false &&
                          typeof dependency.displayName === 'string' && typeof s.displayName === 'string' &&
                          s.displayName.trim() === dependency.displayName.trim());

    // The file's dependencies with the IDs they have here, without the
    // ones that aren't here
    const resolveDependencies = (configuration, systems) => (configuration.dependOnSystems ?? [])
        .filter(d => findDependency(d, systems))
        .map(({ displayName, matchByName, ...d }) => ({ ...d, systemId: findDependency({ displayName, ...d }, systems).systemId }));

    // For the user: the dependencies that are left out, if any
    function missingDependencies(configuration, systems) {
        const missing = (configuration.dependOnSystems ?? []).filter(d => !findDependency(d, systems));
        if (!missing.length) return '';
        return warn('\n\nThe system depends on systems whose ID is not in this HelloID environment. They are ' +
                    'left out of "Depends on systems"; add them by hand when needed:\n' +
                    missing.map(d => `  - ${d.displayName ?? '?'} (ID ${d.systemId})`).join('\n'));
    }

    // Is there a target system with this name already?
    const NAME_EXISTS_PATH = (name) =>
        `/service/provisioning-api/api/target-systems/exists?name=${encodeURIComponent(name)}`;

    // Makes a new, empty system of a type; answers its ID
    const CREATE_PATHS = {
        'powershell-target': '/connector/powershell-target/api/configuration/create/powershell-target',
        'powershell-onpremise': '/connector/powershell-target/api/configuration/create/powershell-onpremise',
        'activedirectory': '/connector/active-directory/api/configuration/create/activedirectory',
    };

    // Built-in Active Directory. A part without a step here is shown as
    // not importable when it differs.
    const AD_GENERAL_FIELDS = ['domain', 'selectedDomainControllers', 'manualDomainControllerSelection',
        'description', 'displayName', 'isDisabled'];
    // The requests that make the system's mapping fields those of the
    // file, field by field (found by name), so the fields keep their IDs:
    // a field that differs is sent; a field the system doesn't have is
    // made (HelloID makes an empty one) and then sent; a field that isn't
    // in the file is deleted, after the others. The mapping actions of a
    // field keep their IDs too, in order; an action more than the system
    // has gets a new ID.
    function adFieldRequests(configuration, current) {
        const fieldPath = (id, identifier) => `/connector/active-directory/api/mapping/${id}/field` +
            (identifier ? `/${encodeURIComponent(identifier)}` : '');
        const withoutIds = ({ identifier, mappingActions, ...field }) => JSON.stringify({
            ...field,
            mappingActions: (mappingActions ?? []).map(({ mappingActionId, ...action }) => action),
        });
        // mine: the system's field it is written to
        const bodyFor = (field, mine) => ({
            type: field.type,
            mappingActions: (field.mappingActions ?? []).map((action, i) => ({
                ...action,
                mappingActionId: mine.mappingActions?.[i]?.mappingActionId ?? crypto.randomUUID(),
            })),
            configuredForActions: [...new Set((field.mappingActions ?? []).flatMap(a => a.entitlementActions ?? []))],
            identifier: mine.identifier,
            name: field.name,
            description: field.description,
            // Always empty in HelloID's own requests
            useInNotificationsForActions: '',
            storeInAccountDataForActions: '',
        });
        const currentFields = current.mappingConfiguration?.fields ?? [];
        const fileFields = configuration.mappingConfiguration?.fields ?? [];
        const known = new Set(currentFields.map(f => f.identifier)); // to tell a new field from the others

        // HelloID answers nothing usable for a new field: it is the one
        // the system didn't have before (it may take a moment to show)
        const makeField = async (id) => {
            await sendToGateway(fieldPath(id), 'POST', {});
            for (let attempt = 0; ; attempt++) {
                const now = await fetchFromGateway(CONNECTOR_EXPORTS.activedirectory(id).configuration);
                const made = (now.mappingConfiguration?.fields ?? []).filter(f => !known.has(f.identifier));
                if (made.length === 1) {
                    known.add(made[0].identifier);
                    return made[0];
                }
                if (made.length > 1 || attempt >= 9) {
                    throw new Error(`A new mapping field was made, but HelloID shows ${made.length} new fields.`);
                }
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        };

        const requests = fileFields.flatMap(field => {
            const mine = currentFields.find(f => f.name === field.name);
            if (!mine) {
                return [{
                    name: `Mapping field "${field.name}" (new)`,
                    run: async (id) => {
                        const made = await makeField(id);
                        await sendToGateway(fieldPath(id, made.identifier), 'POST', bodyFor(field, made));
                    },
                }];
            }
            if (withoutIds(mine) === withoutIds(field)) return [];
            const body = bodyFor(field, mine);
            return [{
                name: `Mapping field "${field.name}"`,
                path: (id) => fieldPath(id, mine.identifier),
                method: 'POST',
                body: () => body,
            }];
        });
        currentFields.filter(f => !fileFields.some(o => o.name === f.name)).forEach(f => requests.push({
            name: `Mapping field "${f.name}" (delete)`,
            path: (id) => fieldPath(id, f.identifier),
            method: 'DELETE',
        }));
        // After the last one, the system has the fields of the file
        if (requests.length) requests[requests.length - 1].resetsFieldIds = true;
        return requests;
    }

    const AD_ADMINISTRATION_FIELDS = ['deleteAccounts', 'managerSettings',
        'container', 'containerSelectionType', 'containerSelectorPowershellScript',
        ...['enable', 'disable', 'update'].flatMap(action => [`${action}Container`,
            `${action}ContainerSelectionType`, `${action}ContainerSelectorPowershellScript`,
            `moveOn${action[0].toUpperCase()}${action.slice(1)}`])];
    const ACTIVE_DIRECTORY_IMPORT_STEPS = [
        {
            name: 'General settings',
            keys: AD_GENERAL_FIELDS,
            path: (id) => `/connector/active-directory/api/configuration/${id}/general`,
            method: 'POST',
            body: (configuration) => Object.fromEntries(AD_GENERAL_FIELDS.map(f => [f, configuration[f]])),
        },
        ...SHARED_IMPORT_STEPS,
        {
            name: 'Exchange',
            keys: ['exchangeConfiguration'],
            path: (id) => `/connector/active-directory/api/configuration/${id}/exchange`,
            method: 'POST',
            body: (configuration) => configuration.exchangeConfiguration,
            changes: (configuration, current) =>
                (JSON.stringify(configuration.exchangeConfiguration ?? null) ===
                 JSON.stringify(current.exchangeConfiguration ?? null) ? [] : ['exchangeConfiguration']),
        },
        // Home, profile and terminal services directories, in one request
        {
            name: 'Directories',
            keys: ['directories'],
            path: (id) => `/connector/active-directory/api/configuration/${id}/directories`,
            method: 'POST',
            body: (configuration) => configuration.directories,
            changes: (configuration, current) =>
                (JSON.stringify(configuration.directories ?? null) ===
                 JSON.stringify(current.directories ?? null) ? [] : ['directories']),
        },
        // Field by field (see adFieldRequests). The steps that point at
        // fields are sent again afterwards: a new field has its ID only then.
        {
            name: 'Field mapping',
            keys: [MAPPING_FIELDS],
            note: 'field by field: changes them, adds the new ones, deletes the ones that are not in the file',
            resetsFieldIds: true,
            requests: adFieldRequests,
            body: (configuration, current) => adFieldRequests(configuration, current).map(r => r.body?.()),
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c.startsWith(MAPPING_FIELD)),
        },
        // Delete accounts, the manager, and the containers (default, and
        // after enable, disable and update). The request groups per
        // container what the configuration has side by side.
        {
            name: 'Administration (delete accounts, manager, containers)',
            keys: AD_ADMINISTRATION_FIELDS,
            path: (id) => `/connector/active-directory/api/configuration/${id}/administration`,
            method: 'POST',
            body: (configuration) => {
                const container = (action, move) => ({
                    container: configuration[action ? `${action}Container` : 'container'],
                    containerSelectionType: configuration[action ? `${action}ContainerSelectionType`
                        : 'containerSelectionType'],
                    containerSelectorPowershellScript: configuration[action
                        ? `${action}ContainerSelectorPowershellScript` : 'containerSelectorPowershellScript'],
                    ...(action ? { move: configuration[move] } : {}),
                });
                return {
                    deleteAccounts: configuration.deleteAccounts,
                    managerSettings: configuration.managerSettings,
                    defaultContainer: container(),
                    enableContainer: container('enable', 'moveOnEnable'),
                    disableContainer: container('disable', 'moveOnDisable'),
                    updateContainer: container('update', 'moveOnUpdate'),
                };
            },
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => AD_ADMINISTRATION_FIELDS.includes(c)),
        },
        // All thresholds in one request
        {
            name: 'Thresholds',
            keys: ['thresholds'],
            path: (id) => `/connector/active-directory/api/configuration/${id}/thresholds`,
            method: 'POST',
            body: (configuration) => configuration.thresholds,
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c === 'thresholds'),
        },
        // As for a PowerShell system: the script, its actions and the
        // fields to check
        {
            name: 'Uniqueness check',
            keys: [UNIQUENESS],
            usesFieldIds: true,
            path: (id) => `/connector/active-directory/api/mapping/${id}/uniqueness`,
            method: 'POST',
            body: (configuration, current) => {
                const { script, mappingEntitlementActions, selectedUniqueFields } =
                    configuration.mappingConfiguration?.uniquenessConfiguration ?? {};
                return {
                    script,
                    mappingEntitlementActions,
                    selectedUniqueFields: (selectedUniqueFields ?? []).map(id => {
                        const name = mappingFieldName(configuration, id);
                        const field = (current.mappingConfiguration?.fields ?? []).find(f => f.name === name);
                        if (!field) throw new Error(`The unique field "${name}" is not in the mapping of the system.`);
                        return field.identifier;
                    }),
                };
            },
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => c === UNIQUENESS),
        },
        // The unique fields are given by their IDs in the system, found by
        // name. The request also wants the dependencies again.
        {
            name: 'Account settings (sync unique fields, configuration form, post-action scripts)',
            keys: ['syncUniqueFields', 'scriptConfigurationForm', 'postActionPowerShellConfiguration'],
            usesFieldIds: true,
            path: (id) => `/connector/active-directory/api/configuration/${id}/account`,
            method: 'POST',
            body: (configuration, current, systems) => ({
                selectedUniqueFields: (configuration.mappingConfiguration?.uniquenessConfiguration
                    ?.selectedUniqueFields ?? []).map(id => {
                    const name = mappingFieldName(configuration, id);
                    const field = (current.mappingConfiguration?.fields ?? []).find(f => f.name === name);
                    if (!field) throw new Error(`The unique field "${name}" is not in the mapping of the system.`);
                    return field.identifier;
                }),
                syncUniqueFields: configuration.syncUniqueFields,
                ...SHARED_IMPORT_STEPS[0].body(configuration, current, systems), // dependOnSystems
                scriptConfigurationForm: configuration.scriptConfigurationForm,
                postActionPowerShellConfiguration: configuration.postActionPowerShellConfiguration,
            }),
            changes: (configuration, current) => changedParts(configuration, current)
                .filter(c => ['syncUniqueFields', 'scriptConfigurationForm',
                    'postActionPowerShellConfiguration'].includes(c)),
        },
        // As for a PowerShell system, to another address
        {
            ...POWERSHELL_IMPORT_STEPS.find(step => step.name === 'Correlation'),
            path: (id) => `/connector/active-directory/api/configuration/${id}/correlate`,
        },
    ];

    const IMPORT_STEPS = {
        'powershell-onpremise': POWERSHELL_IMPORT_STEPS,
        'powershell-target': POWERSHELL_IMPORT_STEPS,
        'activedirectory': ACTIVE_DIRECTORY_IMPORT_STEPS,
    };

    // --- Import of the notifications ---
    // The notifications of the file are made for the system, or, when it
    // has them already (the same ID, or else the same event and name),
    // changed into those of the file where they differ. One request each;
    // HelloID uses the same one for a new and for an existing
    // notification, told apart by the ID. Notifications the system has
    // that the file doesn't are left alone.

    // What HelloID wants: the notification as it was read, with the ID to
    // write to, for this system and this environment. Data of the file's
    // system is data of this system here.
    function notificationFor(notification, identifier, fileSystemId, system) {
        const { couldNotRead, customEventName, ...rest } = notification;
        return {
            ...rest,
            identifier,
            systemId: system.systemId,
            tenantUrl: location.origin,
            dataReferences: (notification.dataReferences ?? [])
                .map(r => (r?.systemId === fileSystemId ? { ...r, systemId: system.systemId } : r)),
        };
    }

    // Two notifications with the same content? Not counting when they
    // were changed and what HelloID fills in itself.
    function sameNotification(a, b) {
        const content = ({ lastChange, tenantUrl, configuration, ...rest }) => {
            const { verifiedDomains, ...mail } = configuration ?? {};
            return { ...rest, configuration: mail };
        };
        // (a value that is null is the same as none)
        const ordered = (value) => (Array.isArray(value) ? value.map(ordered)
            : isPlainObject(value) ? Object.fromEntries(Object.keys(value).sort()
                .filter(k => value[k] !== null && value[k] !== undefined).map(k => [k, ordered(value[k])]))
            : value ?? null);
        return JSON.stringify(ordered(content(a))) === JSON.stringify(ordered(content(b)));
    }

    // The requests, as import steps; none when the file has no
    // notifications (an older export)
    // skipped: for the user, the notifications that can't be sent here
    async function notificationRequests(data, fileSystemId, system) {
        const all = (Array.isArray(data.notifications) ? data.notifications : [])
            .filter(n => isPlainObject(n) && !n.couldNotRead && isPlainObject(n.configuration));
        if (!all.length) return { requests: [], skipped: '' };

        // What sends them, as it is here: found by its ID or, for a file
        // from another environment, by its name
        const senders = await fetchFromGateway(NOTIFICATION_SYSTEMS_PATH);
        const senderHere = (id) => {
            if (!id || senders.some(s => s?.systemId === id)) return id;
            const name = (data.notificationSystems ?? []).find(s => s?.systemId === id)?.displayName;
            return senders.find(s => typeof name === 'string' && s?.displayName === name)?.systemId;
        };
        const unsendable = all.filter(n => n.notificationSystemId && !senderHere(n.notificationSystemId));
        let skipped = !unsendable.length ? ''
            : warn('\n\nThese notifications of the file are not imported: what sends them (their notification ' +
                   'system) is not in this HelloID environment:\n' + unsendable.map(n => `  - ${n.name}`).join('\n'));
        // Their custom events: by ID, else by name
        const events = all.some(n => n.customEventId) ? await readCustomEvents() : [];
        const eventless = all.filter(n => !unsendable.includes(n) && n.customEventId && !customEventHere(n, events));
        if (eventless.length) {
            skipped += warn('\n\nThese notifications of the file are not imported: their custom event is not in this ' +
                            'HelloID environment (import the custom events first):\n' +
                            eventless.map(n => `  - ${n.name} (${n.customEventName ?? n.customEventId})`).join('\n'));
        }
        const inFile = all.filter(n => !unsendable.includes(n) && !eventless.includes(n))
            .map(n => ({ ...n, notificationSystemId: senderHere(n.notificationSystemId),
                ...(n.customEventId ? { customEventId: customEventHere(n, events).customEventId } : {}) }));
        const list = await fetchFromGateway(`${NOTIFICATIONS_PATH}?skip=0&take=${SETTINGS.fetchAllTake}` +
                                            '&enabled=false&disabled=false');
        const here = (list.pageData ?? []).filter(n => n?.systemId === system.systemId);
        const taken = new Set(); // each one of the system matches one of the file at most
        const requests = [];
        for (const notification of inFile) {
            const match = here.find(n => !taken.has(n) && n.identifier === notification.identifier) ??
                          here.find(n => !taken.has(n) && n.event === notification.event && n.name === notification.name);
            if (match) taken.add(match);
            const current = match ? await fetchFromGateway(`${NOTIFICATIONS_PATH}/${encodeURIComponent(match.identifier)}`) : null;
            const body = notificationFor(notification, match?.identifier ?? crypto.randomUUID(), fileSystemId, system);
            // Secrets the file left out ("***") keep the value they have here
            if (isPlainObject(body.notificationTemplateData)) {
                const emptied = [];
                try {
                    body.notificationTemplateData = restoreValues(body.notificationTemplateData,
                        current && (current.notificationTemplateData ?? {}), { emptied });
                    const { notificationTemplateData, ...others } = body;
                    if (hasMask(others)) Object.assign(body, restoreValues(others, current, { emptied }));
                } catch (e) {
                    skipped += warn(`\n\nNotification "${notification.name}" is not imported: ${e.message}.`);
                    continue;
                }
                if (emptied.length) skipped += warn(`\n\nNew notification "${notification.name}": ${emptiedNote(emptied)}.`);
            }
            if (match && sameNotification(body, current)) continue;
            requests.push({
                name: `Notification "${notification.name}" (${match ? 'change' : 'new'})`,
                path: () => NOTIFICATIONS_PATH,
                method: 'POST',
                body: () => body,
            });
        }
        return { requests, skipped };
    }

    // --- Import of the business rule links ---
    // The rules of the file get the entitlements they had for the file's
    // system, for this system: found by ID, or else (another system) by
    // type and name. What a rule has for other systems stays. A rule is
    // saved as a DRAFT and never published: that is up to the user, in
    // HelloID, which shows what publishing would do. HelloID returns a
    // rule's draft when it has one, so a draft that is there is added to.
    // Entitlements this system has in rules that the file doesn't have
    // are only taken out when the user chooses so.
    // Permissions can only be linked once HelloID has retrieved them from
    // the system (its permission scripts). When some of the file aren't
    // there, two last steps let HelloID retrieve them (and wait for them),
    // and link what came: after the configuration is imported, as a new
    // system has its scripts only then.
    const RULES_PATH = '/service/rules/api/rules';
    // All entitlements that rules can have, of all systems
    const RULE_ENTITLEMENTS_PATH = `/service/rules/api/entitlements?skip=0&take=${SETTINGS.fetchAllTake}`;
    const ENTITLEMENT_TYPES = { 1: 'Account', 2: 'AccountAccess', 3: 'Permission' };
    // Lets HelloID retrieve the permissions of a system. It answers when
    // that is done, or with an error when it takes HelloID too long (30
    // seconds).
    const RETRIEVE_PERMISSIONS_PATH = (id) =>
        `/service/provisioning-api/api/target-systems/snapshots/create/${id}?permissionsOnly=true`;
    // Afterwards: how long to wait for them to show in the list of
    // entitlements, should that take a moment
    const RETRIEVE_WAIT_MS = 15000;
    const RETRIEVE_POLL_MS = 3000;

    // An entitlement as rules have it, from a row of that list (which
    // has the type as a number)
    function ruleEntitlement(row, system) {
        const entitlement = isPlainObject(row?.entitlement) ? { ...row, ...row.entitlement } : row ?? {};
        const type = entitlement.type ?? entitlement.entitlementType;
        return {
            entitlementId: entitlement.entitlementId ?? entitlement.id,
            systemIdentifier: entitlement.systemIdentifier ?? entitlement.systemId,
            type: ENTITLEMENT_TYPES[type] ?? type,
            displayName: entitlement.displayName ?? entitlement.entitlementName ?? entitlement.name,
            permissionDefinitionDisplayName: entitlement.permissionDefinitionDisplayName ?? null,
            systemName: system.displayName,
        };
    }

    const entitlementLabel = (e) => (e.type === 'Permission'
        ? `permission "${e.displayName}"${e.permissionDefinitionDisplayName ? ` (${e.permissionDefinitionDisplayName})` : ''}`
        : e.type === 'AccountAccess' ? 'account access' : e.type === 'Account' ? 'account' : `${e.type} "${e.displayName}"`);

    // Answers, or null when the user cancelled:
    //   requests:  the import steps
    //   skipped:   for the user, what could not be linked (read it after
    //              the import: the last step changes it)
    //   drafts():  the number of rules saved as a draft
    // Nothing when the file has no rules with their entitlements (an
    // older export).
    async function ruleRequests(data, system, created, header, auto = null) {
        const requests = [];
        const drafts = new Set(); // rule IDs
        let missing = [];  // { ruleId, name, entitlement }: not an entitlement of the system
        const notes = [];  // other lines for the user
        let retrieving = false; // the last step is planned, and hasn't run
        const result = {
            requests,
            drafts: () => drafts.size,
            get skipped() {
                // (not the permissions the last step is still to retrieve)
                const lines = [...notes,
                    ...missing.filter(m => !(retrieving && m.entitlement.type === 'Permission'))
                        .map(m => `"${m.name}": ${entitlementLabel(m.entitlement)} is not an entitlement of the system`)];
                return !lines.length ? ''
                    : warn(`\n\nNot linked in business rules:\n${lines.map(line => `  - ${line}`).join('\n')}`);
            },
        };

        const fileRules = (Array.isArray(data.rules) ? data.rules : [])
            .filter(r => isPlainObject(r) && r.ruleId && Array.isArray(r.entitlements));
        // (usedBy: only exports that have the rules' entitlements have it;
        // an older export with no rules says nothing about the rules)
        if (!Array.isArray(data.rules) || !Array.isArray(data.usedBy) ||
            (data.rules.length && !fileRules.length)) return result;

        // What rules can have for this system (not what the system no
        // longer returns)
        const readAvailable = async () => {
            const list = await fetchFromGateway(RULE_ENTITLEMENTS_PATH);
            return (list.pageData ?? list ?? []).filter(row => row?.inTargetSystem !== false)
                .map(row => ruleEntitlement(row, system))
                .filter(e => e.entitlementId && e.systemIdentifier === system.systemId);
        };
        let available;
        try {
            available = await readAvailable();
        } catch (e) {
            console.warn('[HelloID UX] Import: could not read the entitlements for rules', e);
            notes.push(`no rule was linked: HelloID did not return the list of entitlements (${e?.message ?? e})`);
            return result;
        }
        const sameName = (a, b) => a.type === b.type && a.displayName === b.displayName;
        const here = (entitlement, list = available) => list.find(a => a.entitlementId === entitlement.entitlementId) ??
            list.find(a => sameName(a, entitlement) &&
                (a.permissionDefinitionDisplayName ?? null) === (entitlement.permissionDefinitionDisplayName ?? null)) ??
            // Without the permission set's name, when that leaves one
            (list.filter(a => sameName(a, entitlement)).length === 1
                ? list.find(a => sameName(a, entitlement)) : undefined);

        const readRule = (ruleId) => fetchFromGateway(`${RULES_PATH}/${encodeURIComponent(ruleId)}`);
        // A rule of the file whose ID isn't here (another environment): the
        // one of the same name here, when there is just one. null: none;
        // { several } or { error }: not linked
        let ruleList = null;
        const findRule = async (fileRule) => {
            try {
                return await readRule(fileRule.ruleId);
            } catch (e) {
                console.warn(`[HelloID UX] Import: rule "${fileRule.ruleName}" is not here by its ID`, e);
            }
            try {
                ruleList ??= rowsOf(await sendToGateway(`${RULES_PATH}/overview`, 'POST',
                    { search: '', skip: 0, take: SETTINGS.fetchAllTake, published: true, draft: true }));
            } catch (e) {
                console.warn('[HelloID UX] Import: could not read the business rules', e);
                return { error: e?.message ?? String(e) };
            }
            const named = ruleList.filter(row => row?.ruleId && sameText(row.name, fileRule.ruleName));
            if (named.length > 1) return { several: named.length };
            return named.length ? readRule(named[0].ruleId) : null;
        };
        const ofSystem = (rule) => (rule.entitlements ?? []).filter(e => e?.systemIdentifier === system.systemId);
        const withEntitlements = (rule, add, remove = []) => ({
            ...rule,
            entitlements: [...(rule.entitlements ?? []).filter(e => !remove.includes(e)), ...add],
        });

        // Per rule: what to add, and what the system has that the file doesn't
        const plans = [];
        const linked = new Set(); // the rules here that the file's rules are (IDs)
        // Permissions of rules that aren't here, that the system doesn't
        // have (yet): retrieved too, for business rules imported after this
        const unfound = [];
        for (const fileRule of fileRules) {
            const rule = await findRule(fileRule);
            if (!rule?.ruleId) {
                if (fileRule.entitlements.length) {
                    notes.push(`"${fileRule.ruleName}": ${rule?.several ? `${rule.several} rules here have this name, so none of them was linked`
                        : rule?.error ? `HelloID did not return the list of business rules (${rule.error})`
                        : 'the rule is not in this HelloID environment (not by its ID, nor by its name)'}`);
                    unfound.push(...fileRule.entitlements.filter(e => e?.type === 'Permission' && !here(e)));
                }
                continue;
            }
            linked.add(rule.ruleId);
            const wanted = [];
            fileRule.entitlements.forEach(entitlement => {
                const found = here(entitlement);
                if (found) wanted.push(found);
                else missing.push({ ruleId: rule.ruleId, name: rule.name, entitlement });
            });
            const has = ofSystem(rule);
            plans.push({
                rule,
                add: wanted.filter(w => !has.some(h => h.entitlementId === w.entitlementId)),
                // (not what is only missing for now)
                remove: has.filter(h => !wanted.some(w => w.entitlementId === h.entitlementId) &&
                                        !fileRule.entitlements.some(e => e.entitlementId === h.entitlementId || sameName(e, h))),
            });
        }
        // An existing system: the rules that have it, but aren't in the file
        if (!created) {
            const overview = await fetchFromGateway(
                `/api/connectors/shared/rules/published/${encodeURIComponent(system.systemId)}/entitlements-overview` +
                `?skip=0&take=${SETTINGS.fetchAllTake}`);
            for (const row of overview.pageData ?? []) {
                if (linked.has(row.ruleId) || !RULE_ENTITLEMENT_FIELDS.some(f => row[f] === true)) continue;
                const rule = await readRule(row.ruleId);
                if (ofSystem(rule).length) plans.push({ rule, add: [], remove: ofSystem(rule) });
            }
        }

        // Taking entitlements out of rules: only when the user says so
        const describe = (name, sign, entitlements) => entitlements.map(e => `${sign} "${name}": ${entitlementLabel(e)}`);
        const removals = plans.flatMap(plan => describe(plan.rule.name, '-', plan.remove));
        let removing = false;
        if (removals.length) {
            const answer = auto ? auto.decide(`ruleRemovals:${system.systemId}`, {
                section: 'Business rules with entitlements that the file does not have',
                item: `"${system.displayName}"`,
                detail: removals.map(line => `  ${line}`).join('\n'),
                options: [
                    { value: true, label: 'Keep them', description: 'The rules keep these entitlements.' },
                    { value: 'alternative', label: 'Take them out',
                        description: 'The rules are saved as drafts without them; nothing changes until you publish those rules.' },
                ],
                default: true,
            }) : await showDialog('Import: business rules', `${header}\n\n` +
                `Business rules have entitlements for "${system.displayName}" that the file doesn't have:\n` +
                `${removals.map(line => `  ${line}`).join('\n')}\n\n` +
                'Continue: these stay as they are.\n' +
                'Take them out: the rules are saved without them, as drafts. Nothing changes until you publish ' +
                'those rules in HelloID; when you do, HelloID asks what to do with what was granted.\n' +
                'Cancel: stops the import.',
                { confirm: true, alternative: 'Take them out' });
            if (!answer) return null;
            removing = answer === 'alternative';
        }

        plans.filter(plan => plan.add.length || (removing && plan.remove.length)).forEach(plan => {
            const remove = removing ? plan.remove : [];
            const body = withEntitlements(plan.rule, plan.add, remove);
            requests.push({
                name: `Business rule "${plan.rule.name}" (draft)`,
                changes: [...describe(plan.rule.name, '+', plan.add), ...describe(plan.rule.name, '-', remove)],
                // (counted once it is saved: the user may choose not to import the rules)
                run: async () => {
                    await sendToGateway(RULES_PATH, 'POST', body);
                    drafts.add(plan.rule.ruleId);
                },
            });
        });

        // Permissions of the file that the system doesn't have (yet)
        const missingPermissions = () => missing.filter(m => m.entitlement.type === 'Permission');
        if (!missingPermissions().length && !unfound.length) return result;
        // A new system without its secrets can't reach the target system
        // (a secret that was left out of the file: "***" in it, whatever
        // the file says about its secrets)
        const configuration = data.configuration ?? {};
        const leftOut = hasMask(configuration);
        if (created && leftOut) {
            notes.push('the permissions of the new system can\'t be retrieved before its secrets are set: ' +
                       'set them, then import the file again to link the permissions');
            return result;
        }
        retrieving = true;
        // Two steps: HelloID retrieves the permissions, then the rules get
        // the ones that came
        let retrieved = available;
        let failed = false; // HelloID could not retrieve them (said in the notes)
        requests.push({
            name: 'Retrieve the permissions of the system',
            changes: ['lets HelloID retrieve the permissions of the system now (HelloID gives up after 30 seconds)',
                ...(unfound.length ? ['also for rules that are not here yet: a business rule file imported after this links them'] : [])],
            run: async (id) => {
                try {
                    await sendToGateway(RETRIEVE_PERMISSIONS_PATH(id), 'POST', {});
                } catch (e) {
                    console.warn('[HelloID UX] Import: could not retrieve the permissions', e);
                    notes.push(`HelloID could not retrieve the permissions of the system (${e?.message ?? e}): ` +
                               'check the system, then import the file again');
                    failed = true;
                    return;
                }
                // They are retrieved now; until the list has them, or time is up
                retrieved = await readAvailable();
                const deadline = Date.now() + RETRIEVE_WAIT_MS;
                const waitFor = [...missing.map(m => m.entitlement), ...unfound];
                while (waitFor.some(e => !here(e, retrieved)) && Date.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, RETRIEVE_POLL_MS));
                    retrieved = await readAvailable();
                }
            },
        });
        if (!missingPermissions().length) return result;
        requests.push({
            name: 'Link the retrieved permissions in business rules (drafts)',
            changes: missingPermissions().flatMap(m => describe(m.name, '+', [m.entitlement])),
            run: async () => {
                retrieving = false;
                // Each rule as it is now: an earlier step may have saved it
                const found = missing.filter(m => here(m.entitlement, retrieved));
                for (const ruleId of new Set(found.map(m => m.ruleId))) {
                    const rule = await readRule(ruleId);
                    const has = ofSystem(rule);
                    const add = found.filter(m => m.ruleId === ruleId).map(m => here(m.entitlement, retrieved))
                        .filter((w, i, all) => all.indexOf(w) === i && !has.some(h => h.entitlementId === w.entitlementId));
                    if (!add.length) continue;
                    await sendToGateway(RULES_PATH, 'POST', withEntitlements(rule, add));
                    drafts.add(ruleId);
                }
                missing = missing.filter(m => !found.includes(m));
                if (!failed && missing.some(m => m.entitlement.type === 'Permission')) {
                    notes.push('HelloID retrieved the permissions of the system, but these were not among them: ' +
                               'check the permission scripts of the system');
                }
            },
        });
        return result;
    }

    // Secrets that were left out of the file ("***") keep the value the
    // system has now, wherever they are in it
    function restoreSecrets(configuration, current, { isNew = false } = {}) {
        return restoreValues(configuration, current, { isNew, empty: null });
    }

    const MAPPING_FIELD = 'mapping field ';
    const PERMISSION_SET = 'permission set ';
    const RESOURCE = 'resource ';

    const matchingResource = (resource, resources) =>
        resources.find(o => o.resourceDefinitionId === resource.resourceDefinitionId) ??
        resources.find(o => o.displayName === resource.displayName);

    // Names of the parts of a configuration (or of a step's body) that
    // differ from the system's current one, e.g. "scripts.accountCreate",
    // 'mapping field "mail"', 'mapping field "mail" (not in the system)'
    // or 'permission set "Groups"'
    function changedParts(body, currentBody) {
        const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        const keysOf = (...objects) => [...new Set(objects.flatMap(o => Object.keys(o ?? {})))];
        return keysOf(body, currentBody).flatMap(key => {
            if (key === 'mappingConfiguration') {
                // By name and without the IDs, which an import changes. An
                // empty value is the same as none: HelloID stores "" as null.
                const withoutIds = ({ identifier, mappingActions, ...field }) => ({
                    ...field,
                    mappingActions: (mappingActions ?? []).map(({ mappingActionId, ...action }) =>
                        ({ ...action, value: action.value ?? '' })),
                });
                const fieldsOf = (c) => new Map((c.mappingConfiguration?.fields ?? []).map(f => [f.name, withoutIds(f)]));
                const mine = fieldsOf(body);
                const theirs = fieldsOf(currentBody);
                // The rest, with the unique fields by name as well
                const restOf = (c) => {
                    const { fields, ...rest } = c.mappingConfiguration ?? {};
                    const unique = rest.uniquenessConfiguration;
                    return !unique ? rest : {
                        ...rest,
                        uniquenessConfiguration: {
                            ...unique,
                            selectedUniqueFields: (unique.selectedUniqueFields ?? [])
                                .map(id => mappingFieldName(c, id)).sort(),
                        },
                    };
                };
                const rest = restOf(body);
                const currentRest = restOf(currentBody);
                return [
                    ...[...mine.values()].filter(f => !same(f, theirs.get(f.name))).map(f =>
                        `${MAPPING_FIELD}"${f.name}"${theirs.has(f.name) ? '' : ' (not in the system)'}`),
                    ...[...theirs.values()].filter(f => !mine.has(f.name)).map(f =>
                        `${MAPPING_FIELD}"${f.name}" (not in the file)`),
                    ...changedParts(rest, currentRest).map(c => `mappingConfiguration.${c}`),
                ];
            }
            if (key === 'resources') {
                // Only when both sides have them (older files don't)
                if (!Array.isArray(body.resources) || !Array.isArray(currentBody.resources)) return [];
                const mine = body.resources;
                const theirs = currentBody.resources;
                const withoutIds = ({ systemId, resourceDefinitionId, ...resource }) => resource;
                return [
                    ...mine.filter(r => !matchingResource(r, theirs)).map(r =>
                        `${RESOURCE}"${r.displayName}" (not in the system)`),
                    ...mine.filter(r => matchingResource(r, theirs) &&
                                        !same(withoutIds(r), withoutIds(matchingResource(r, theirs))))
                        .map(r => `${RESOURCE}"${r.displayName}"`),
                    ...theirs.filter(r => !matchingResource(r, mine)).map(r =>
                        `${RESOURCE}"${r.displayName}" (not in the file)`),
                ];
            }
            if (key === 'permissions') {
                // By ID, or else by name: HelloID gives a new set an ID of
                // its own, so the same set can have another ID in the file
                const mine = body.permissions ?? [];
                const theirs = currentBody.permissions ?? [];
                const match = (set, sets) => sets.find(o => o.identification === set.identification) ??
                    sets.find(o => o.displayName === set.displayName);
                const withoutId = ({ identification, ...set }) => set;
                return [
                    ...mine.filter(set => !match(set, theirs)).map(set =>
                        `${PERMISSION_SET}"${set.displayName}" (not in the system)`),
                    ...mine.filter(set => match(set, theirs) && !same(withoutId(set), withoutId(match(set, theirs))))
                        .map(set => `${PERMISSION_SET}"${set.displayName}"`),
                    ...theirs.filter(set => !match(set, mine)).map(set =>
                        `${PERMISSION_SET}"${set.displayName}" (not in the file)`),
                ];
            }
            if (key === CORRELATION) {
                // The field by its name instead of its ID
                const named = (c) => c[CORRELATION] && {
                    ...c[CORRELATION],
                    accountFieldId: mappingFieldName(c, c[CORRELATION].accountFieldId),
                };
                return same(named(body), named(currentBody)) ? [] : [key];
            }
            if (key === 'dependOnSystems') {
                // Only which systems: the file also has their names
                const ids = (c) => (c.dependOnSystems ?? []).map(d => d.systemId).sort().join();
                return ids(body) === ids(currentBody) ? [] : [key];
            }
            if (key === 'scripts') {
                return keysOf(body.scripts, currentBody.scripts)
                    .filter(s => !same(body.scripts?.[s], currentBody.scripts?.[s]))
                    .map(s => `scripts.${s}`);
            }
            return same(body[key], currentBody[key]) ? [] : [key];
        });
    }

    // --- Import: the checklist of a migration to PowerShell v2 ---
    // A system whose migration to PowerShell v2 is started has a
    // checklist of what is to be converted: the mapping, the account
    // scripts, and each permission set and resource (see the export for
    // the migration). The import ticks a task off when the file says it
    // converts it ("migration.checklist", as the handoff asks for), its
    // scripts in the file don't look like v1 scripts any more, and
    // HelloID has them after the import.
    // When that leaves no task open, the import completes the migration,
    // and then disables the system: HelloID may enable it again on
    // completing (it was disabled for the migration), and nothing should
    // run before the new scripts are tested.
    const MIGRATION_CHECKLIST_PATH = (id) =>
        `/connector/powershell-target/api/configuration/${id}/update-migration-checklist`;
    const COMPLETE_MIGRATION_PATH = (id) =>
        `/connector/powershell-target/api/configuration/${id}/complete-migration`;
    const START_MIGRATION_PATH = (id) => `/connector/powershell-target/api/configuration/${id}/start-migration`;
    const MIGRATION_DOCUMENTATION = 'https://docs.helloid.com/en/index-en.html?contextId=migrationpsv2';

    // A PowerShell v2 file for a system that is still a v1 system: the
    // import can start HelloID's migration of the system itself. That
    // can't be undone, so it asks first, with the warning HelloID shows
    // for its own button (the same texts, and its yellow Confirm).
    // Resolves to true when the migration was started; false: cancelled.
    const START_MIGRATION_QUESTION = 'Are you sure you want to start migrating the system?';
    // Each as [before, in bold, after]
    const START_MIGRATION_WARNINGS = [
        ['The migration is ', 'irreversible', '.'],
        ['The system is ', 'disabled', ' until the migration is completed.'],
        ['', 'Manual', ' changes are required to complete the migration.'],
        ['Existing configuration will be preserved.', '', ''],
    ];

    async function startMigration(system) {
        const intro = `"${system.displayName}" is a PowerShell v1 system, and the file is for PowerShell v2. ` +
                      'To import it, the migration of the system has to be started first.';
        const backup = 'A backup of the current (v1) configuration is downloaded first.';

        const content = document.createElement('div');
        const paragraph = (text) => {
            const p = document.createElement('p');
            p.textContent = text;
            content.appendChild(p);
            return p;
        };
        paragraph(intro);
        const list = document.createElement('ul');
        START_MIGRATION_WARNINGS.forEach(([before, bold, after]) => {
            const item = document.createElement('li');
            const strong = document.createElement('strong');
            strong.textContent = bold;
            item.append(before, strong, after);
            list.appendChild(item);
        });
        content.appendChild(list);
        const link = document.createElement('a');
        link.href = MIGRATION_DOCUMENTATION;
        link.target = '_blank';
        link.rel = 'noopener';
        link.textContent = 'documentation';
        paragraph('').append('See the ', link, ' for more information.');
        paragraph(backup);

        const text = `${START_MIGRATION_QUESTION}\n\n${intro}\n\n` +
            START_MIGRATION_WARNINGS.map(parts => `  - ${parts.join('')}`).join('\n') +
            `\n\nSee the documentation for more information: ${MIGRATION_DOCUMENTATION}\n\n${backup}`;
        if (!await showDialog(START_MIGRATION_QUESTION, text, {
            confirm: true, content, confirmLabel: 'Confirm', confirmClass: 'btn-warning', confirmIcon: 'fa-solid fa-check',
        })) {
            return false;
        }
        await downloadBackup(system.displayName.trim());
        await sendToGateway(START_MIGRATION_PATH(encodeURIComponent(system.systemId)), 'POST', {});
        return true;
    }
    // What HelloID hands a v1 script, and a v2 script doesn't have
    const V1_VARIABLE = new RegExp('\\$(configuration|person|manager|accountReference|managerAccountReference|' +
                                   'permissionReference|operation|entitlementContext|dryRun)\\b', 'i');
    const CHECKLIST_ACCOUNT_SCRIPTS = {
        isCreateAccountScriptConverted: 'accountCreate',
        isEnableAccountScriptConverted: 'accountEnable',
        isUpdateAccountScriptConverted: 'accountUpdate',
        isDisableAccountScriptConverted: 'accountDisable',
        isDeleteAccountScriptConverted: 'accountDelete',
    };

    // The tasks of a checklist, each with:
    //   label:   for the user
    //   step:    the import step that writes it
    //   path:    where it is in the checklist
    //   scripts: its scripts in the configuration (of the file)
    //   differs: (changed parts, see changedParts) -> is that part of
    //            the configuration another one than the system has?
    function migrationTasks(checklist, configuration) {
        const scriptsOf = (item) => Object.entries(item ?? {})
            .filter(([key, value]) => /script$/i.test(key) && typeof value === 'string').map(([, value]) => value);
        const named = (items, name) => (items ?? []).find(item => item?.displayName === name);
        return [
            {
                label: 'Field configuration',
                step: 'Mapping (all fields)',
                path: ['isMappingConfigConverted'],
                scripts: [],
                differs: (changes) => changes.some(c => c.startsWith(MAPPING_FIELD)),
            },
            ...Object.entries(CHECKLIST_ACCOUNT_SCRIPTS).filter(([key]) => key in checklist).map(([key, script]) => ({
                label: `Account script ${script}`,
                step: 'Account scripts and configuration form',
                path: [key],
                scripts: [configuration.scripts?.[script]].filter(value => typeof value === 'string'),
                differs: (changes) => changes.includes(`scripts.${script}`),
            })),
            ...Object.keys(checklist.convertedPermissionDefinitions ?? {}).map(name => ({
                label: `Permission set "${name}"`,
                step: 'Permissions',
                path: ['convertedPermissionDefinitions', name],
                scripts: scriptsOf(named(configuration.permissions, name)),
                differs: (changes) => changes.some(c => c.startsWith(`${PERMISSION_SET}"${name}"`)),
            })),
            ...Object.keys(checklist.convertedResourceScripts ?? {}).map(name => ({
                label: `Resource "${name}"`,
                step: 'Resources',
                path: ['convertedResourceScripts', name],
                scripts: scriptsOf(named(configuration.resources, name)),
                differs: (changes) => changes.some(c => c.startsWith(`${RESOURCE}"${name}"`)),
            })),
        ];
    }

    // Is the task at this path ticked off in a checklist?
    const isTicked = (checklist, path) => path.reduce((value, key) => value?.[key], checklist) === true;

    // The choices of a target system import (see chooseImport): the
    // steps, and the links to other things it makes. work: [{ step,
    // changes }], changes null for a new system (everything).
    // notifications, rules: how many of each it would write
    const TARGET_LINK_STEPS = ['Depends on systems', 'Agents for on-premises execution'];
    const NOTIFICATIONS_CHOICE = 'tm:notifications';
    const RULES_CHOICE = 'tm:rules';

    // fixed: the steps that are always imported
    function targetImportGroups(work, data, { notifications, rules, fixed = [] } = {}) {
        const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
        const item = ({ step, changes }) => ({ key: step.name, label: step.name, fixed: fixed.includes(step.name),
            detail: changes ? count(changes.length, 'change') : null });
        notifications ??= (Array.isArray(data.notifications) ? data.notifications : []).filter(n => !n?.couldNotRead).length;
        rules ??= (Array.isArray(data.rules) ? data.rules : []).filter(r => r?.entitlements?.length).length;
        return [
            { title: 'Parts of the configuration', items: work.filter(w => !TARGET_LINK_STEPS.includes(w.step.name)).map(item) },
            {
                title: 'Links to other things',
                items: [
                    ...work.filter(w => TARGET_LINK_STEPS.includes(w.step.name)).map(item),
                    ...(notifications ? [{ key: NOTIFICATIONS_CHOICE, label: 'Notifications of the system',
                        detail: count(notifications, 'notification') }] : []),
                    ...(rules ? [{ key: RULES_CHOICE, label: 'Entitlements in business rules (saved as drafts)',
                        detail: count(rules, 'rule') }] : []),
                ],
            },
        ];
    }

    // false: cancelled
    // Imports the configuration of an export (data) into its system, or
    // into a new one when this environment doesn't have it.
    // options:
    //   partial: the file only has some parts: the others keep what the
    //            system has (a file made from a GitHub repository, or a
    //            file that says "partial": true; such a file also merges
    //            its mapping fields and values, see mergeByField)
    //   confirmedNew: a new system was confirmed already: no question
    //   finishNote: added to the closing message
    //   forceNew: make a new system, also when the file's system is here
    //            (the user chose so, see chooseImport)
    //   auto:    "Overwrite all" (see makeAuto): no dialogs; with auto.plan
    //            only what would change, without writing anything
    async function importData(data, { partial = false, confirmedNew = false, finishNote = '', forceNew = false, auto = null } = {}) {
        if (!isPlainObject(data?.configuration) || typeof data.templateIdentifier !== 'string') {
            throw new Error('The file is not an export of a target system.');
        }
        const steps = IMPORT_STEPS[data.templateIdentifier];
        // (made by hand or by another system: only what it has is imported)
        const byField = data.partial === true;
        partial ||= byField;
        if (!steps) throw new Error(`Import is not supported for systems of type "${data.templateIdentifier}".`);
        // Older exports only have these inside the configuration
        const systemId = data.systemId ?? data.configuration.systemId;
        const fileName = data.displayName ?? data.configuration.displayName ?? '?';
        if (!systemId) throw new Error('The file has no system ID. Export the system again.');

        // The file has to be right in itself: correlation that is on needs
        // its field in the file's own mapping
        const fileFields = data.configuration.mappingConfiguration?.fields ?? [];
        const fileCorrelation = data.configuration.correlationConfiguration;
        // (a partial file may point at a field of the system: see mergeByField)
        if (!byField && fileCorrelation?.enabled === true &&
            !fileFields.some(f => f.identifier === fileCorrelation.accountFieldId)) {
            throw new Error('Correlation is on in the file, but its field (correlationConfiguration.accountFieldId: ' +
                            `${fileCorrelation.accountFieldId}) is not in the mapping of the file. ` +
                            'Nothing was imported.');
        }

        const systems = await fetchSystems();
        // Dependencies that aren't here: the user decides, before anything
        // else. First those with only a system of the same name here (it
        // is another system than the one of the file): use these, leave
        // them out, or stop.
        const partialNote = byField ? '\n\nThe file is partial: what it leaves out stays as it is, and its mapping fields ' +
            'and configuration values are added to those of the system.' : '';
        const header = `File: export of "${fileName}" from ${data.exportedFrom ?? '?'}, ${data.exportedAt ?? '?'}${partialNote}`;
        const notHere = missingDependencies(data.configuration, systems);
        const onlyByName = (d) => !systems.some(s => s.systemId === d.systemId) && findDependency(d, systems);
        const byName = (data.configuration.dependOnSystems ?? []).filter(onlyByName).map(d => {
            const found = findDependency(d, systems);
            const type = found.templateIdentifier === d.templateIdentifier ? `type ${found.templateIdentifier}`
                : `type ${found.templateIdentifier}, NOT the type in the file (${d.templateIdentifier})`;
            return `  - "${found.displayName}": ID in the file ${d.systemId}, ID here ${found.systemId} (${type})`;
        });
        if (byName.length) {
            const answer = auto ? auto.decide(`dependsByName:${systemId}`, {
                section: 'Dependencies found only by name',
                item: `"${fileName}"`,
                detail: byName.join('\n'),
                options: [
                    { value: true, label: 'Use the system with that name',
                        description: '"Depends on systems" points at the system of the same name here.' },
                    { value: 'alternative', label: 'Leave it out',
                        description: 'Left out of "Depends on systems"; add it by hand later when needed.' },
                ],
                default: true,
            }) : await showDialog('Import: dependency matched by name', `${header}\n\n` +
                'The system depends on systems whose ID is not in this HelloID environment, but a target system ' +
                `with the same name is:\n${byName.join('\n')}\n\n` +
                'Continue: "Depends on systems" will point at these systems.\n' +
                'Continue without these: they are left out of "Depends on systems".\n' +
                'Cancel: stops the import.',
                { confirm: true, alternative: 'Continue without these' });
            if (!answer) return false;
            if (answer === 'alternative') {
                data.configuration = {
                    ...data.configuration,
                    dependOnSystems: data.configuration.dependOnSystems
                        .map(d => (onlyByName(d) ? { ...d, matchByName: false } : d)),
                };
            }
        }
        // Then those that aren't here at all
        if (notHere && !auto && !await showDialog('Import: dependency not found',
            `${header}${notHere}\n\nContinue the import without them?`, { confirm: true })) {
            return false;
        }
        // Systems it depends on that are made earlier in this "Overwrite all": linked then
        const later = (data.configuration.dependOnSystems ?? [])
            .filter(d => !findDependency(d, systems) && auto?.pending('system', d.displayName));
        later.forEach(d => auto.need(d.displayName));
        const laterNote = later.length
            ? `"Depends on systems": ${later.map(d => `"${d.displayName}"`).join(', ')} is linked after it is made` : '';
        // All that are left out, for the messages
        const missing = missingDependencies({ dependOnSystems: (data.configuration.dependOnSystems ?? [])
            .filter(d => !later.includes(d)) }, systems);
        let system = forceNew ? undefined : systems.find(s => s?.systemId === systemId);
        const created = !system;
        // A file for a migration is for the system it was made from, and
        // never makes a new one
        const fileChecklist = isPlainObject(data.migration?.checklist) ? data.migration.checklist : null;
        // "Overwrite all" leaves migrations to PowerShell v2 alone
        if (auto && fileChecklist) return auto.skip('a file for a migration to PowerShell v2: skipped');
        if (auto && !created && system.templateIdentifier === POWERSHELL_V1 && data.templateIdentifier === POWERSHELL_V2) {
            return auto.skip('a PowerShell v2 file for a PowerShell v1 system: starting its migration is skipped');
        }
        if (created && fileChecklist) {
            throw new Error(`The file is for the migration of "${fileName}" (ID ${systemId}), but this HelloID ` +
                            'environment has no target system with that ID. Nothing was imported, and no new ' +
                            'system was made: the system ID in the file has to be that of the system to migrate.');
        }
        // What to import (see chooseImport); for a new system asked here,
        // before it is made, for an existing one once the differences are known
        let chosen = null;
        if (created && !confirmedNew && !auto) {
            const answer = await chooseImport('Import: new target system', {
                intro: `${header}\n\n` + (forceNew ? '' : `This HelloID environment has no target system with the ID of the file (${systemId}).\n\n`) +
                    `A NEW target system (type ${data.templateIdentifier}) will be created, DISABLED, so it does nothing ` +
                    'before you have checked it.' +
                    (data.secretsIncluded === false ? '\n\nThe file has no secrets: those will be empty in the new system.' : '') +
                    missingDependencies(data.configuration, systems),
                name: { label: 'Name of the new system', value: data.configuration.displayName ?? fileName },
                groups: targetImportGroups(steps.filter(step => step.applies?.(data.configuration) ?? true)
                    // (it gives the new system its name, and keeps it disabled)
                    .map(step => ({ step, changes: null })), data, { fixed: ['General settings'] }),
            });
            if (!answer) return false;
            chosen = answer.chosen;
            if (answer.name !== data.configuration.displayName) {
                data = { ...data, displayName: answer.name, configuration: { ...data.configuration, displayName: answer.name } };
            }
        }
        if (created && auto) {
            const name = data.configuration.displayName ?? fileName;
            if (typeof name === 'string' && await fetchFromGateway(NAME_EXISTS_PATH(name)) === true) {
                return auto.skip(`a new target system, but another one is already named "${name}"`);
            }
            if (auto.plan) {
                return auto.planned({ isNew: true, name, notes: [missing, laterNote, secretsNote([data.configuration])].filter(Boolean),
                    lines: ['a new target system, DISABLED, with:', ...steps.filter(step => step.applies?.(data.configuration) ?? true)
                        .map(step => `  - ${step.name}`)] });
            }
        }
        if (created) system = await createSystemFor(data, data.configuration.displayName ?? fileName, systemId, steps, systems);
        if (!system) return false; // cancelled
        // A v2 file for a v1 system: its migration is started first, when
        // the user confirms that (see startMigration)
        const migrationStarted = system.templateIdentifier === POWERSHELL_V1 &&
                                 data.templateIdentifier === POWERSHELL_V2;
        if (migrationStarted) {
            if (!await startMigration(system)) return false;
            system = { ...system, templateIdentifier: POWERSHELL_V2 };
        }
        if (system.templateIdentifier !== data.templateIdentifier) {
            throw new Error(`The file is of a system of type "${data.templateIdentifier}", ` +
                            `but "${system.displayName}" is of type "${system.templateIdentifier}".`);
        }
        // For the messages from here on: starting it is not undone by
        // stopping the import
        const startedNote = !migrationStarted ? ''
            : `\n\nThe migration of "${system.displayName}" to PowerShell v2 was started just now. It stays ` +
              'started, and the system disabled, also when the import is cancelled or fails.';

        const id = encodeURIComponent(system.systemId);
        const currentPath = CONNECTOR_EXPORTS[system.templateIdentifier]?.(id).configuration;
        // The resources are a part of their own, in the file and in HelloID;
        // here they go along with the configuration
        const hasResources = Boolean(CONNECTOR_EXPORTS[system.templateIdentifier]?.(id).resources);
        let resourcesRead = true;
        const loadCurrent = async () => ({
            ...(currentPath ? await fetchFromGateway(currentPath) : system),
            systemId: system.systemId,
            isNew: created,
            resources: !hasResources ? undefined : await fetchFromGateway(POWERSHELL_RESOURCES_PATH(id)).catch(e => {
                console.warn('[HelloID UX] Import: could not read the resources', e);
                resourcesRead = false;
            }),
            agentSelection: await fetchFromGateway(AGENT_SELECTION_PATH(id)).catch(e => {
                console.warn('[HelloID UX] Import: could not read the agent selection', e);
                return [];
            }),
        });
        const current = await loadCurrent();
        const fileConfiguration = restoreSecrets(data.configuration, current, { isNew: created });
        let configuration = {
            // A partial file: what it doesn't have stays as it is, also
            // within the scripts and the mapping
            ...(partial ? current : {}),
            ...fileConfiguration,
            ...(partial ? {
                scripts: { ...current.scripts, ...fileConfiguration.scripts },
                mappingConfiguration: { ...current.mappingConfiguration, ...fileConfiguration.mappingConfiguration },
            } : {}),
            resources: data.resources ?? (partial ? current.resources : undefined),
            // The tags and agent pools of the file; a file without them
            // (an older export), or with the same ones, changes nothing
            agentSelection: !Array.isArray(data.agents?.selected) ||
                            sameAgentSelection(data.agents.selected, current.agentSelection)
                ? current.agentSelection : data.agents.selected,
            isNew: created, // as in the current one: not a difference
            ...(Array.isArray(data.configuration.dependOnSystems)
                ? { dependOnSystems: resolveDependencies(data.configuration, systems) } : {}),
            // A new system starts disabled, whatever the file says, so it
            // does nothing before it has been checked. So does a system
            // whose migration is open: HelloID keeps it disabled.
            ...(created || isPlainObject(current.migrationStatus) ? { isDisabled: true } : {}),
        };
        if (byField) configuration = mergeByField(configuration, current, fileConfiguration);
        // (with what is chosen not to be imported, these are emptied below)
        // (a new system: chosen already; what is not chosen isn't read)
        let { requests: newNotifications, skipped: notificationsSkipped } = chosen && !chosen.has(NOTIFICATIONS_CHOICE)
            ? { requests: [], skipped: '' } : await notificationRequests(data, systemId, system);
        const ruleWork = chosen && !chosen.has(RULES_CHOICE) ? { requests: [], drafts: () => 0, skipped: '' }
            : await ruleRequests(data, system, created, header, auto);
        if (!ruleWork) return false; // cancelled
        let ruleDrafts = ruleWork.requests;
        const notCompared = !hasResources ? null : !Array.isArray(data.resources) ? 'the file has no resources (export the system again)'
            : !resourcesRead ? 'HelloID did not return the resources of the system'
            : null;

        // Everything that differs, and which of it a known request can write
        // (a part that several requests send is listed with the first one)
        const importable = new Set();
        let applicable = steps.filter(step => step.applies?.(configuration) ?? true);
        let work = applicable.map(step => {
            const changes = (step.changes?.(configuration, current) ??
                             changedParts(step.body(configuration, current, systems), step.body(current, current, systems)))
                .filter(c => !importable.has(c));
            changes.forEach(c => importable.add(c));
            return { step, changes };
        }).filter(w => w.changes.length);
        // (the state of a migration is HelloID's own, not a part to import)
        const others = changedParts(configuration, current)
            .filter(c => !importable.has(c) && c !== 'migrationStatus');

        // An open migration: the tasks of its checklist that the file
        // says it converts. Those whose scripts still look like v1
        // scripts are left open.
        const openChecklist = isPlainObject(current.migrationStatus?.checklist) && fileChecklist
            ? current.migrationStatus.checklist : null;
        const claimed = !openChecklist ? [] : migrationTasks(openChecklist, configuration)
            .filter(task => isTicked(fileChecklist, task.path) && !isTicked(openChecklist, task.path));
        const stillV1 = claimed.filter(task => task.scripts.some(script => V1_VARIABLE.test(script)));
        let tickable = claimed.filter(task => !stillV1.includes(task));
        let leftOpen = !stillV1.length ? ''
            : warn('\n\nNot ticked off in the migration checklist, as the file says they are converted but their ' +
                   'scripts still use PowerShell v1 variables ($person, $dryRun, ...):\n' +
                   stillV1.map(task => `  - ${task.label}`).join('\n'));
        // The migration can be completed when that leaves no task open
        let mayComplete = Boolean(openChecklist) && migrationTasks(openChecklist, configuration)
            .every(task => isTicked(openChecklist, task.path) || tickable.some(t => t.label === task.label));

        const from = header;
        // What could not be imported, of what is imported (emptied below for what is not chosen)
        let dependsMissing = missing;
        let rulesSkipped = () => ruleWork.skipped;
        const skipped = () => warn(notCompared ? `\n\nResources were not compared: ${notCompared}.` : '') + dependsMissing +
                        notificationsSkipped + rulesSkipped();
        const describe = (title, changes) => `${title}:\n` + changes.map(c => `  - ${c}`).join('\n');
        const unsupported = warn(others.length ? `\n\n${describe('Not importable, left as is', others)}` : '');
        // Nothing differs: said so, unless the file can still be imported
        // as a new system (see below)
        const nothing = () => !work.length && !newNotifications.length && !ruleDrafts.length && !tickable.length && !mayComplete;
        const nothingNote = () => `${from}\n\n` + (created ? `Created "${system.displayName}". ` : '') +
            (others.length
                ? `Nothing to import into "${system.displayName}".${unsupported}`
                : `"${system.displayName}" already has the configuration of the file.`) + skipped() + leftOpen + startedNote;
        // (a file for a migration is only for its own system)
        const asNew = !created && !confirmedNew && !fileChecklist && !migrationStarted;
        if (auto && nothing() && !later.length) return auto.same();
        if (nothing() && !asNew) {
            await showDialog('Import', nothingNote());
            return true;
        }

        // An existing system: what to do with it (overwrite, or import the
        // file as a new system) and what to import
        if (!created && !confirmedNew && !auto) {
            const answer = await chooseImport('Import: what to import', {
                intro: `${from}\n\nThe file is of "${system.displayName}", which is in this HelloID environment. ` +
                       (nothing() ? strong('It already has the configuration of the file' +
                                           `${others.length ? ', as far as that can be imported' : ''}.`) +
                                    ' You can still import the file as a new system.'
                           : 'Choose what to import; the next step shows the differences in detail.'),
                modes: asNew ? [
                    { value: 'overwrite', label: `Overwrite "${system.displayName}" where it differs from the file` },
                    { value: 'new', label: 'Import the file as a NEW target system', parts: false },
                ] : [],
                name: asNew ? { label: 'Name of the new system', value: `${fileName} (copy)`, when: (mode) => mode === 'new' } : null,
                groups: targetImportGroups(work, data,
                    { notifications: newNotifications.length, rules: ruleDrafts.length }),
            });
            if (!answer) return false;
            if (answer.mode === 'new') {
                // (the file's system ID stays: what in the file points at
                // that system then points at the new one)
                return importData({
                    ...data,
                    displayName: answer.name,
                    configuration: { ...data.configuration, displayName: answer.name },
                }, { partial, finishNote, forceNew: true });
            }
            chosen = answer.chosen;
        }
        // The steps that could be imported, and were not chosen
        const unchosen = !chosen ? [] : work.filter(w => !chosen.has(w.step.name)).map(w => w.step);
        if (chosen) {
            work = work.filter(w => chosen.has(w.step.name));
            // Tasks of the migration checklist whose part is not imported stay open
            const notImported = tickable.filter(task => unchosen.some(step => step.name === task.step));
            if (notImported.length) {
                tickable = tickable.filter(task => !notImported.includes(task));
                mayComplete = false;
                leftOpen += warn('\n\nNot ticked off in the migration checklist, as they are not imported:\n' +
                                 notImported.map(task => `  - ${task.label}`).join('\n'));
            }
            if (!chosen.has(NOTIFICATIONS_CHOICE)) {
                newNotifications = [];
                notificationsSkipped = '';
            }
            if (!chosen.has(RULES_CHOICE)) {
                ruleDrafts = [];
                rulesSkipped = () => '';
            }
            if (unchosen.some(step => step.keys?.includes('dependOnSystems'))) dependsMissing = '';
            if (nothing()) {
                // (nothing differed: there was nothing to choose)
                if (!chosen.size && !created) {
                    await showDialog('Import', nothingNote());
                    return true;
                }
                await showDialog('Import', `${from}\n\nNothing was chosen that differs, so nothing was imported.` +
                                 (created ? ` "${system.displayName}" was created, and is empty.` : '') + startedNote);
                return true;
            }
            // What the steps write: what is not chosen stays as the system has it
            configuration = withUnchosen(configuration, current, unchosen);
            applicable = steps.filter(step => step.applies?.(configuration) ?? true);
        }

        // A new name must not be in use by another system: stop right here
        if (!created && configuration.displayName !== current.displayName && typeof configuration.displayName === 'string' &&
            await fetchFromGateway(NAME_EXISTS_PATH(configuration.displayName)) === true) {
            throw new Error(`Another target system is already named "${configuration.displayName}". ` +
                            'Nothing was imported.');
        }

        // What to send: the steps with changes, plus, when the mapping is
        // replaced, the steps that point at mapping fields (new IDs)
        const replacesMapping = work.some(w => w.step.resetsFieldIds);
        const plan = applicable.filter(step => work.some(w => w.step === step) ||
                                               (replacesMapping && step.usesFieldIds));
        const parts = plan.map(step => {
            const changes = work.find(w => w.step === step)?.changes;
            const title = step.name + (step.note ? ` (${step.note})` : '');
            return changes ? describe(title, changes) : `${title}:\n  - set again after the mapping is changed`;
        });
        if (newNotifications.length) {
            parts.push(describe('Notifications',
                newNotifications.map(r => r.name)));
        }
        if (ruleDrafts.length) {
            parts.push(describe('Business rules (saved as DRAFTS, not published: publish them yourself in HelloID)',
                ruleDrafts.flatMap(r => r.changes)));
        }
        if (tickable.length) {
            parts.push(describe('Migration checklist (ticked off at the end, for what HelloID then has of the file)',
                tickable.map(task => task.label)));
        }
        if (mayComplete) {
            parts.push(describe('Migration to PowerShell v2', [
                'COMPLETED when all the requests above succeed and no task of the checklist is left open. ' +
                'This cannot be undone.',
                strong('the system is then DISABLED, also when it was enabled before the migration: enable it ' +
                       'yourself once you have tested the scripts'),
            ]));
        } else if (openChecklist) {
            parts.push(warn(describe('Migration to PowerShell v2', [
                'NOT completed: tasks of its checklist stay open. The system stays disabled until you ' +
                'complete the migration in HelloID.',
            ])));
        }

        // Build every request once before sending any, so a problem in the
        // file stops the import before anything is changed. (After the
        // mapping step the system has the fields of the file.)
        const afterMapping = replacesMapping
            ? { ...current, mappingConfiguration: configuration.mappingConfiguration } : current;
        plan.forEach(step => step.body(configuration, step.usesFieldIds ? afterMapping : current, systems));

        if (auto?.plan) {
            return auto.planned({ isNew: created, name: system.displayName, lines: parts,
                notes: [unsupported, skipped(), leftOpen, laterNote].filter(Boolean) });
        }
        // A system that was just made was confirmed already, and has
        // nothing to back up ("Overwrite all" made its backup first)
        if (!created && !auto) {
            if (!await showDialog('Import', `${from}${startedNote}\n\n` +
                                  `This will overwrite in, or add to, "${system.displayName}":\n\n` +
                                  `${parts.join('\n\n')}${unsupported}${skipped()}${leftOpen}\n\n` +
                                  (migrationStarted ? 'The backup was downloaded before the migration was started.'
                                      : 'A backup of the current configuration is downloaded first.'),
                                  { confirm: true })) {
                return false;
            }
            // (a migration that was just started: the backup is of before that)
            if (!migrationStarted) await downloadBackup(system.displayName.trim());
        }

        // What the last steps find out, for each other and for the message
        let checklistNote = '';
        let checklistDone = mayComplete && !tickable.length; // nothing to tick: it is done already
        let migrationCompleted = false;

        // Send, in order, showing each request and how it went; the first
        // error stops the import
        // (a step with requests of its own is sent as those)
        const requests = [
            ...plan.flatMap(step => step.requests?.(configuration, current) ?? [...(step.before ?? []), step]),
            ...newNotifications,
            ...ruleDrafts,
            // Last, so it is only reached when everything was imported:
            // ticks off what HelloID now has as the file has it
            ...(!tickable.length ? [] : [{
                name: 'Migration checklist',
                run: async (systemId) => {
                    const now = await loadCurrent();
                    const checklist = structuredClone(now.migrationStatus?.checklist ?? null);
                    if (!isPlainObject(checklist)) throw new Error('HelloID has no open migration for the system (any more).');
                    const changes = changedParts(configuration, now);
                    const done = tickable.filter(task => !task.differs(changes));
                    done.forEach(({ path }) => {
                        path.slice(0, -1).reduce((value, key) => value[key], checklist)[path.at(-1)] = true;
                    });
                    if (done.length) await sendToGateway(MIGRATION_CHECKLIST_PATH(systemId), 'POST', checklist);

                    const list = (tasks) => tasks.map(task => `  - ${task.label}`).join('\n');
                    const differing = tickable.filter(task => !done.includes(task));
                    const open = migrationTasks(checklist, configuration).filter(task => !isTicked(checklist, task.path));
                    checklistNote = (done.length ? `\n\nTicked off in the migration checklist:\n${list(done)}` : '') +
                        error(differing.length ? '\n\nNot ticked off, as HelloID does not have them as they are in the ' +
                                            `file:\n${list(differing)}\n  What differs: ` +
                                            changes.filter(c => differing.some(task => task.differs([c]))).join(', ')
                            : '') +
                        error(open.length ? `\n\nStill open in the migration checklist:\n${list(open)}` : '');
                    checklistDone = open.length === 0;
                },
            }]),
            // Then the migration itself, when no task is left open, and
            // right after it the system is disabled (HelloID may have
            // enabled it again)
            ...(!mayComplete ? [] : [
                {
                    name: 'Complete the migration',
                    when: () => checklistDone,
                    run: async (systemId) => {
                        await sendToGateway(COMPLETE_MIGRATION_PATH(systemId), 'POST', {});
                        migrationCompleted = true;
                    },
                },
                {
                    name: 'Disable the system',
                    when: () => migrationCompleted,
                    run: async (systemId) => {
                        try {
                            const now = await loadCurrent();
                            await sendToGateway(`/connector/powershell-target/api/configuration/${systemId}/general`,
                                'POST', { ...Object.fromEntries(GENERAL_FIELDS.map(f => [f, now[f]])), isDisabled: true });
                            if ((await loadCurrent()).isDisabled !== true) throw new Error('HelloID still shows it as enabled.');
                        } catch (e) {
                            throw new Error('The migration is COMPLETED, but the system could not be disabled. ' +
                                            `Check it in HelloID NOW, and disable it there.\n${e?.message ?? e}`);
                        }
                    },
                },
            ]),
        ];
        const first = created ? 1 : 0; // a new system: it was made before this
        const progress = auto ? quietProgress() : showProgress(
            `${created ? 'Creating' : 'Importing into'} "${system.displayName}"`,
            [...(created ? ['Create new system'] : []), ...requests.map(r => r.name)]);
        if (created) progress.set(0, 'done');

        let latest = current;
        let index = first;
        try {
            for (const request of requests) {
                if (request.when && !request.when(latest)) {
                    progress.set(index++, 'skipped'); // not needed
                    continue;
                }
                progress.set(index, 'busy');
                // (run: a request that takes more than one call)
                if (request.run) await request.run(id);
                else await sendToGateway(request.path(id), request.method, request.body?.(configuration, latest, systems));
                if (request.resetsFieldIds) latest = await loadImportedFields(loadCurrent, fileFields);
                progress.set(index++, 'done');
            }
        } catch (e) {
            console.warn('[HelloID UX] Import failed', e);
            progress.set(index, 'failed');
            await progress.finish(`${error(`Import failed: ${e?.message ?? e}`)}\n\n` +
                (index > first ? 'The steps before it were done; the ones after it were not. '
                    : created ? 'Only the new system was made. ' : 'Nothing was changed. ') +
                (created ? 'The new system is in the list of target systems.'
                    : 'The backup file has the configuration from before the import.') + startedNote);
            // Already shown to the user
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }

        // A file without secrets: those kept the values the system had
        const masked = Object.entries(data.configuration.scriptConfiguration ?? {})
            .filter(([, value]) => hasMask(value)).map(([key]) => key);
        const valuesSkipped = unchosen.some(step => step.keys?.includes('scriptConfiguration'));
        const secrets = data.secretsIncluded !== false || valuesSkipped ? ''
            : '\n\nThe file was exported without secrets. ' +
              (created ? 'They are empty in the new system' : 'They kept the values the system already had') +
              (masked.length ? ` (${masked.join(', ')})` : '') +
              (created ? ': set them by hand.' : ': check them, and set them by hand where needed.');
        const draftsNote = !ruleWork.drafts() ? ''
            : `\n\n${ruleWork.drafts()} business rule(s) were saved as DRAFTS. They do nothing until you publish ` +
              'them in HelloID (Business rules; they are marked as having a draft).';
        const disabled = !created ? ''
            : '\n\nThe new system is DISABLED. Check it, and enable it yourself when it is ready.';
        const migrationNote = !openChecklist ? ''
            : migrationCompleted
                ? '\n\nThe migration to PowerShell v2 is COMPLETED.\n' +
                  strong('The system is DISABLED, so that nothing runs before the new scripts are tested. It ' +
                         'stays disabled until you enable it yourself: test each script with its preview first.')
                : error('\n\nThe migration to PowerShell v2 is NOT completed, as tasks of its checklist are still ' +
                       'open. Do those in HelloID and complete the migration there. The system stays disabled ' +
                       'until then.');
        await progress.finish(`Import finished.${checklistNote}${leftOpen}${migrationNote}${disabled}${secrets}${dependsMissing}${notificationsSkipped}${rulesSkipped()}${draftsNote}${finishNote}\n\n` +
                              'The page reloads when you close this message.');
        reloadAfterImport(); // show the changes
        return true;
    }

    // The file's system isn't in this environment (or the user chose to
    // import it as a new one): make a new, empty one for it, as confirmed
    // (see chooseImport). Returns the new system as in the list of
    // systems. Everything that can be checked is checked first, so no
    // empty system is left behind for a file that can't be imported.
    async function createSystemFor(data, fileName, systemId, steps, systems) {
        const createPath = CREATE_PATHS[data.templateIdentifier];
        if (!createPath) {
            throw new Error(`The system of the file ("${fileName}", ID ${systemId}) was not found in this ` +
                            `HelloID environment, and systems of type "${data.templateIdentifier}" can't be created.`);
        }
        const name = data.configuration.displayName;
        if (typeof name === 'string' && await fetchFromGateway(NAME_EXISTS_PATH(name)) === true) {
            throw new Error(`The system of the file (ID ${systemId}) was not found in this HelloID environment, ` +
                            `and a new one can't be made: another target system is already named "${name}". ` +
                            'Nothing was imported.');
        }
        // Build every request once, as if for a system that already has
        // the mapping of the file
        const configuration = { ...data.configuration, resources: data.resources };
        const empty = { systemId: '', isNew: true, resources: [], mappingConfiguration: configuration.mappingConfiguration };
        steps.forEach(step => step.body(configuration, empty, systems));

        const newId = await sendToGateway(createPath, 'POST', {});
        if (typeof newId !== 'string' || !newId) {
            throw new Error('HelloID did not return the ID of the new system. Check the list of target systems.');
        }
        return { systemId: newId, displayName: name, templateIdentifier: data.templateIdentifier };
    }

    // After the mapping is replaced: the system with its new fields (and
    // their new IDs). HelloID may need a moment before it shows them.
    async function loadImportedFields(loadCurrent, fileFields) {
        for (let attempt = 0; ; attempt++) {
            const current = await loadCurrent();
            const names = new Set((current.mappingConfiguration?.fields ?? []).map(f => f.name));
            if (fileFields.every(f => names.has(f.name))) return current;
            if (attempt >= 9) {
                throw new Error('The mapping fields were sent, but HelloID does not show them (yet).');
            }
            await new Promise(resolve => setTimeout(resolve, 1000));
        }
    }

    // The system as it is now, saved as a normal download (no save dialog:
    // that needs a click of its own)
    async function downloadBackup(name, label = 'backup before import') {
        downloadFile(JSON.stringify(await collectSystemExport(name), null, 2),
            exportFileName(`${name} - ${label}`, name));
    }

    async function sendToGateway(path, method, body) {
        refuseMasked(body, `${method} ${path}`);
        const response = await origFetch.call(pageWindow, gateway.origin + path, {
            method,
            headers: body === undefined ? gateway.headers : { ...gateway.headers, 'Content-Type': 'application/json' },
            credentials: gateway.withCredentials ? 'include' : 'same-origin',
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 300);
            throw new Error(`HelloID answered ${response.status} for ${method} ${path}` + (detail ? `\n${detail}` : ''));
        }
        // The answer, if any (most requests have none)
        const answer = await response.text().catch(() => '');
        try { return JSON.parse(answer); } catch { return answer; }
    }

    const IMPORT_BTN_CLASS = 'tm-import-system';

    // Next to HelloID's "Add new system" button on the target systems page
    function addImportButton() {
        const addBtn = document.querySelector('button[data-cy="add-target-system"]');
        if (!addBtn || addBtn.parentElement.querySelector(`.${IMPORT_BTN_CLASS}`)) return;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-xs btn-default ${IMPORT_BTN_CLASS}`;
        btn.title = 'Import the configuration from an exported JSON file';
        // The header spreads its items out: keep this one with the Add button
        btn.style.marginLeft = 'auto';
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-upload';
        btn.appendChild(icon);

        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            btn.disabled = true;
            icon.className = 'fa-solid fa-spinner fa-spin';
            let result = 'fa-solid fa-upload';
            try {
                if (await importFiles(['targetSystem'])) result = 'fa-solid fa-check';
            } catch (err) {
                if (!err?.shown) console.warn('[HelloID UX] Import failed', err);
                result = 'fa-solid fa-xmark';
                if (!err?.shown) await showDialog('Import failed', error(String(err?.message ?? err)));
            }
            icon.className = result;
            btn.disabled = false;
            setTimeout(() => { icon.className = 'fa-solid fa-upload'; }, SETTINGS.copyFeedbackMs);
        });
        addBtn.before(btn);
    }

    // --- Target system from GitHub ---
    // The GitHub button (next to the Import button) lists Tools4ever's
    // target connectors on GitHub, like HelloID's own "Create System" does
    // for source systems, and shows the README of the one you pick. Create
    // turns the repository into an import file (see repositoryImport),
    // which is imported into a new, disabled system.
    // HelloID's catalog only has source systems, so GitHub is asked
    // directly: the list with its search API, a repository's latest
    // release and its files with its REST API, the files themselves from
    // raw.githubusercontent.com. Without a token (see the settings),
    // GitHub allows 60 requests an hour, and 10 searches a minute; a
    // repository takes 2.
    const GITHUB_OWNER = 'Tools4everBV';
    const GITHUB_PREFIX = 'HelloID-Conn-Prov-Target-';
    const GITHUB_API = 'https://api.github.com';
    const GITHUB_RAW = 'https://raw.githubusercontent.com';
    const GITHUB_BTN_CLASS = 'tm-github-system';
    const GITHUB_CACHE_MS = 60 * 60 * 1000; // the list and the repositories are kept this long
    // GitHub's logo (Octicons "mark-github"): Font Awesome's brand icons
    // may not be on the page
    const GITHUB_LOGO = '<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true" ' +
        'style="vertical-align: -2px"><path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 ' +
        '0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 ' +
        '0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 ' +
        '1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 ' +
        '1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';

    // A request to GitHub; the answer as JSON, or as text. A token (when
    // set) only goes to the API.
    function githubRequest(url, { text = false } = {}) {
        const api = url.startsWith(GITHUB_API);
        return new Promise((resolve, reject) => GM_xmlhttpRequest({
            method: 'GET',
            url,
            headers: {
                ...(api ? { Accept: 'application/vnd.github+json' } : {}),
                ...(api && SETTINGS.githubToken ? { Authorization: `Bearer ${SETTINGS.githubToken}` } : {}),
            },
            anonymous: true,
            timeout: 30000,
            onload: (response) => {
                if (response.status >= 200 && response.status < 300) {
                    if (text) {
                        resolve(response.responseText);
                        return;
                    }
                    try { resolve(JSON.parse(response.responseText)); } catch { reject(new Error(`GitHub did not answer with JSON for ${url}`)); }
                    return;
                }
                const header = (name) => (response.responseHeaders ?? '')
                    .match(new RegExp(`^${name}:\\s*(.*)$`, 'mi'))?.[1]?.trim();
                if ((response.status === 403 || response.status === 429) && header('x-ratelimit-remaining') === '0') {
                    const reset = new Date(Number(header('x-ratelimit-reset')) * 1000);
                    reject(Object.assign(new Error(`GitHub's limit of requests is reached, until ${reset.toLocaleTimeString()}.` +
                        (SETTINGS.githubToken ? '' : ' Without a token GitHub allows 60 requests an hour: set one in the ' +
                                                     'Tampermonkey menu ("GitHub: token") for more.')), { status: response.status }));
                    return;
                }
                reject(Object.assign(new Error(`GitHub answered ${response.status} for ${url}`), { status: response.status }));
            },
            onerror: () => reject(new Error('GitHub could not be reached.')),
            ontimeout: () => reject(new Error('GitHub did not answer within 30 seconds.')),
        }));
    }

    const encodeGitPath = (path) => String(path).split('/').map(encodeURIComponent).join('/');
    const githubRawUrl = (repo, ref, path) =>
        `${GITHUB_RAW}/${GITHUB_OWNER}/${encodeURIComponent(repo)}/${encodeGitPath(ref)}/${encodeGitPath(path)}`;
    const githubBlobUrl = (repo, ref, path = '') =>
        `https://github.com/${GITHUB_OWNER}/${encodeURIComponent(repo)}/blob/${encodeGitPath(ref)}/${encodeGitPath(path)}`;

    // The name to show: the description without " - Target" (as HelloID
    // does for source systems), or else the repository's name
    const repositoryTitle = (repo) => (repo.description ?? '').replace(/\s*[-–]?\s*target\s*$/i, '').trim() ||
        repo.name.slice(GITHUB_PREFIX.length).replace(/-/g, ' ');

    let githubList = null; // { time, repos }

    // The target connectors, by name; archived ones left out
    async function listGithubRepositories(refresh = false) {
        if (!refresh && githubList && Date.now() - githubList.time < GITHUB_CACHE_MS) return githubList.repos;
        const query = encodeURIComponent(`org:${GITHUB_OWNER} ${GITHUB_PREFIX} in:name`);
        const found = [];
        for (let page = 1; page <= 10; page++) {
            const answer = await githubRequest(`${GITHUB_API}/search/repositories?q=${query}&per_page=100&page=${page}`);
            const items = answer.items ?? [];
            found.push(...items);
            if (!items.length || found.length >= (answer.total_count ?? 0)) break;
        }
        const repos = uniqueBy(found.filter(r => r.name?.startsWith(GITHUB_PREFIX) && !r.archived &&
                                                 r.owner?.login === GITHUB_OWNER), r => r.id)
            .map(r => ({
                id: r.id,
                name: r.name,
                title: repositoryTitle(r),
                description: r.description ?? '',
                topics: r.topics ?? [],
                defaultBranch: r.default_branch,
                url: r.html_url,
            }))
            .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
        githubList = { time: Date.now(), repos };
        return repos;
    }

    // A repository's latest release (or its default branch, without one)
    // and its files: { ref, release: { tag, date } | null, paths, truncated }
    const githubDetails = new Map(); // repository name -> { time, promise }

    function loadRepositoryDetails(repo) {
        const known = githubDetails.get(repo.name);
        if (known && Date.now() - known.time < GITHUB_CACHE_MS) return known.promise;
        const base = `${GITHUB_API}/repos/${GITHUB_OWNER}/${encodeURIComponent(repo.name)}`;
        const promise = (async () => {
            let release = null;
            try {
                const latest = await githubRequest(`${base}/releases/latest`);
                release = { tag: latest.tag_name, date: latest.published_at };
            } catch (e) {
                if (e.status !== 404) throw e; // 404: no release
            }
            const ref = release?.tag ?? repo.defaultBranch;
            const tree = await githubRequest(`${base}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
            return {
                ref,
                release,
                paths: (tree.tree ?? []).filter(t => t.type === 'blob').map(t => t.path),
                truncated: tree.truncated === true,
            };
        })();
        githubDetails.set(repo.name, { time: Date.now(), promise });
        promise.catch(() => githubDetails.delete(repo.name)); // tried again next time
        return promise;
    }

    // What a repository's files are for HelloID. Tools4ever's connectors
    // have the account scripts, configuration.json and fieldMapping.json
    // in their root, and a folder per permission set (permissions/<name>,
    // sometimes deeper or elsewhere). Some have variants in a folder of
    // their own (e.g. correlateOnly, guestInvite): another set of account
    // scripts, configuration and mapping. Files are found by name, in any
    // case.
    const ACCOUNT_FILES = {
        'create.ps1': 'accountCreate',
        'update.ps1': 'accountUpdate',
        'enable.ps1': 'accountEnable',
        'disable.ps1': 'accountDisable',
        'delete.ps1': 'accountDelete',
        'import.ps1': 'accountImport',
    };
    const SETUP_FILES = {
        'configuration.json': 'configuration',
        'fieldmapping.json': 'mapping',
        'uniquenesscheck.ps1': 'uniqueness',
    };
    // A permission set with a script per action, and one with dynamic
    // (sub)permissions; a folder may have both
    const PERMISSION_FILES = {
        static: {
            'permissions.ps1': 'retrievePermissionsScript',
            'grantpermission.ps1': 'grantPermissionScript',
            'revokepermission.ps1': 'revokePermissionScript',
            'updatepermission.ps1': 'updatePermissionScript',
            'import.ps1': 'permissionImportScript',
            'importpermission.ps1': 'permissionImportScript',
            'importpermissions.ps1': 'permissionImportScript',
        },
        dynamic: {
            'subpermission.ps1': 'permissionActionScript',
            'subpermissions.ps1': 'permissionActionScript',
            'importsubpermission.ps1': 'permissionImportScript',
            'importsubpermissions.ps1': 'permissionImportScript',
            'subpermissionimport.ps1': 'permissionImportScript',
            'subpermissionsimport.ps1': 'permissionImportScript',
        },
    };
    const PERMISSION_MARKERS = ['permissions.ps1', 'grantpermission.ps1', 'revokepermission.ps1',
        'subpermission.ps1', 'subpermissions.ps1'];
    const ACCOUNT_LABELS = {
        accountCreate: 'Create', accountUpdate: 'Update', accountEnable: 'Enable',
        accountDisable: 'Disable', accountDelete: 'Delete', accountImport: 'Import',
    };

    function planRepository(paths) {
        const byFolder = new Map(); // folder -> Map(lowercase file name -> path)
        paths.forEach(path => {
            const slash = path.lastIndexOf('/');
            const folder = slash < 0 ? '' : path.slice(0, slash);
            if (!byFolder.has(folder)) byFolder.set(folder, new Map());
            byFolder.get(folder).set(path.slice(slash + 1).toLowerCase(), path);
        });
        // role -> path, for the files of a folder that have a role
        const filesOf = (folder, names) => {
            const files = byFolder.get(folder) ?? new Map();
            return Object.fromEntries(Object.entries(names).filter(([name]) => files.has(name))
                .map(([name, role]) => [role, files.get(name)]));
        };
        // Without a fieldMapping.json, another mapping export (e.g. mapping.json)
        const otherMapping = (folder) => [...(byFolder.get(folder)?.entries() ?? [])]
            .find(([name]) => /mapping.*\.json$/.test(name))?.[1];
        const setupOf = (folder) => {
            const files = filesOf(folder, SETUP_FILES);
            const mapping = files.mapping ?? otherMapping(folder);
            return { ...files, ...(mapping ? { mapping } : {}), scripts: filesOf(folder, ACCOUNT_FILES) };
        };
        const isPermissionFolder = (folder) => folder !== '' && !folder.startsWith('.') &&
            PERMISSION_MARKERS.some(name => byFolder.get(folder)?.has(name));

        const permissionSets = [];
        [...byFolder.keys()].filter(isPermissionFolder).sort().forEach(folder => {
            const label = folder.replace(/^permissions\//i, '');
            const kinds = Object.keys(PERMISSION_FILES)
                .map(kind => ({ dynamic: kind === 'dynamic', files: filesOf(folder, PERMISSION_FILES[kind]) }))
                .filter(({ dynamic, files }) => (dynamic ? files.permissionActionScript
                    : files.retrievePermissionsScript || files.grantPermissionScript || files.revokePermissionScript));
            kinds.forEach(({ dynamic, files }) => permissionSets.push({
                name: dynamic && kinds.length > 1 ? `${label} (dynamic)` : label,
                dynamic,
                files,
                // Both in one folder: two ways to do the same; the first by default
                selected: !(dynamic && kinds.length > 1),
            }));
        });
        const variants = [...byFolder.keys()]
            .filter(folder => folder && !folder.includes('/') && !folder.startsWith('.') && !isPermissionFolder(folder) &&
                (Object.keys(filesOf(folder, ACCOUNT_FILES)).length || byFolder.get(folder).has('configuration.json')))
            .sort()
            .map(folder => ({ name: folder, ...setupOf(folder) }));
        return {
            main: setupOf(''),
            variants,
            permissionSets,
            resources: paths.filter(path => /(^|\/)resources\.ps1$/i.test(path)),
            icon: paths.find(path => /^icon\.png$/i.test(path)) ?? null,
            readme: paths.find(path => /^readme\.md$/i.test(path)) ?? null,
            paths,
        };
    }

    // The files for a choice: a variant ('' for the main connector), and
    // whether what the variant doesn't have comes from the main connector
    function chosenFiles(plan, { variant = '', fallback = false, sets }) {
        const own = plan.variants.find(v => v.name === variant) ?? null;
        const pick = (get) => (own ? get(own) ?? (fallback ? get(plan.main) : undefined) : get(plan.main));
        return {
            configuration: pick(s => s.configuration),
            mapping: pick(s => s.mapping),
            uniqueness: pick(s => s.uniqueness),
            scripts: Object.fromEntries(Object.values(ACCOUNT_FILES)
                .map(role => [role, pick(s => s.scripts[role])]).filter(([, path]) => path)),
            permissionSets: plan.permissionSets.filter(set => sets.has(set.name)),
        };
    }

    const usedFiles = (chosen) => new Set([
        chosen.configuration, chosen.mapping, chosen.uniqueness,
        ...Object.values(chosen.scripts),
        ...chosen.permissionSets.flatMap(set => Object.values(set.files)),
    ].filter(Boolean));

    // What the user can assign a file to (see showGithubPicker). The
    // matching above only makes the first suggestion: any part can get
    // any of the repository's scripts and JSON files.
    const SETUP_SLOTS = [
        ...Object.entries(ACCOUNT_LABELS).map(([key, label]) => ({ key, label: `${label} script` })),
        { key: 'configuration', label: 'Configuration form' },
        { key: 'mapping', label: 'Field mapping' },
        { key: 'uniqueness', label: 'Uniqueness check' },
    ];
    const PERMISSION_SLOTS = [
        { key: 'retrievePermissionsScript', label: 'Retrieve permissions', dynamic: false },
        { key: 'grantPermissionScript', label: 'Grant', dynamic: false },
        { key: 'updatePermissionScript', label: 'Update', dynamic: false },
        { key: 'revokePermissionScript', label: 'Revoke', dynamic: false },
        { key: 'permissionActionScript', label: 'All actions (subpermissions)', dynamic: true },
        { key: 'permissionImportScript', label: 'Import', dynamic: null }, // both
    ];
    const isAssignable = (path) => /\.(ps1|psm1|json)$/i.test(path) && !path.startsWith('.');

    // The files of a variant ('' for the main connector) for each part,
    // '' for none
    function presetFiles(plan, variant = '', fallback = false) {
        const chosen = chosenFiles(plan, { variant, fallback, sets: new Set() });
        return Object.fromEntries(SETUP_SLOTS.map(({ key }) =>
            [key, (key in ACCOUNT_LABELS ? chosen.scripts[key] : chosen[key]) ?? '']));
    }

    // The starting point of the choices: the main connector, and the
    // permission sets that were found
    const newSetup = (repo, plan) => ({
        name: repo.title,
        variant: '',
        fallback: false,
        files: presetFiles(plan),
        sets: plan.permissionSets.map(set => ({ name: set.name, dynamic: set.dynamic, include: set.selected, files: { ...set.files } })),
    });

    // The choices as files per part (as chosenFiles gives them)
    function chosenFromSetup(setup) {
        const file = (key) => setup.files[key] || undefined;
        return {
            configuration: file('configuration'),
            mapping: file('mapping'),
            uniqueness: file('uniqueness'),
            scripts: Object.fromEntries(Object.keys(ACCOUNT_LABELS).map(key => [key, file(key)]).filter(([, path]) => path)),
            permissionSets: setup.sets.filter(set => set.include).map(set => ({
                name: set.name.trim(),
                dynamic: set.dynamic,
                files: Object.fromEntries(PERMISSION_SLOTS
                    .filter(slot => slot.dynamic === null || slot.dynamic === set.dynamic)
                    .map(slot => [slot.key, set.files[slot.key]]).filter(([, path]) => path)),
            })),
        };
    }

    // What stops the choices from being created
    function setupProblems(chosen) {
        const problems = [];
        const names = chosen.permissionSets.map(set => set.name);
        if (names.some(name => !name)) problems.push('Every permission set needs a name.');
        const twice = names.filter((name, i) => name && names.indexOf(name) !== i);
        if (twice.length) problems.push(`Permission sets need names of their own: ${[...new Set(twice)].join(', ')}.`);
        chosen.permissionSets.forEach(set => {
            if (set.dynamic && !set.files.permissionActionScript) {
                problems.push(`Permission set "${set.name}" needs a script for all actions.`);
            } else if (!set.dynamic && !set.files.grantPermissionScript && !set.files.revokePermissionScript) {
                problems.push(`Permission set "${set.name}" needs a grant or revoke script.`);
            }
        });
        return problems;
    }

    // The files that are not imported, grouped: the note of what a
    // repository has that this doesn't cover (yet). unrecognized: those
    // the matching found no part for.
    function notImported(plan, chosen) {
        const used = usedFiles(chosen);
        const recognized = new Set([
            ...plan.variants.flatMap(v => [v.configuration, v.mapping, v.uniqueness, ...Object.values(v.scripts)]),
            ...plan.permissionSets.flatMap(set => Object.values(set.files)),
            ...plan.resources,
        ]);
        const left = plan.paths.filter(path => !used.has(path) && !path.startsWith('.github/'));
        const isDoc = (path) => /\.(md|png|jpe?g|gif|svg)$/i.test(path) || /(^|\/)\.gitignore$/i.test(path);
        const other = left.filter(path => !plan.resources.includes(path) && !isDoc(path));
        return {
            resources: left.filter(path => plan.resources.includes(path)),
            documentation: left.filter(isDoc),
            other,
            unrecognized: new Set(other.filter(path => !recognized.has(path))),
        };
    }

    // fieldMapping.json is HelloID's own mapping export ("v1"): back to
    // the configuration's format, with new IDs (see "Mapping (all
    // fields)" in POWERSHELL_IMPORT_STEPS for the other way)
    function mappingFromExport(file, path) {
        if (!Array.isArray(file?.MappingFields)) throw new Error(`${path} is not a HelloID field mapping (it has no MappingFields).`);
        const numberOf = (names, name, what, field) => {
            const entry = Object.entries(names).find(([, n]) => n.toLowerCase() === String(name).toLowerCase());
            if (!entry) throw new Error(`${path} has an unknown mapping ${what} "${name}" (field "${field}").`);
            return Number(entry[0]);
        };
        const valueOf = (value) => {
            if (typeof value !== 'string') return value ?? null;
            try { return JSON.parse(value); } catch { return value; }
        };
        const fields = file.MappingFields.map(field => ({
            identifier: crypto.randomUUID(),
            name: field.Name,
            description: field.Description ?? '',
            type: numberOf(MAPPING_TYPES, field.Type ?? 'Text', 'type', field.Name),
            mappingActions: (field.MappingActions ?? []).map(action => ({
                mappingActionId: crypto.randomUUID(),
                entitlementActions: (action.MapForActions ?? []).map(a => numberOf(MAPPING_ACTIONS, a, 'action', field.Name)),
                mode: numberOf(MAPPING_MODES, action.MappingMode ?? 'None', 'mode', field.Name),
                value: valueOf(action.Value),
                usedInNotifications: action.UsedInNotifications === true,
                storeInAccountData: action.StoreInAccountData === true,
            })),
        }));
        const unique = (file.UniqueFieldNames ?? []).map(name => fields.find(f => f.name === name)?.identifier).filter(Boolean);
        return { fields, unique };
    }

    // The import file for the chosen files of a repository: only the parts
    // it has (see partial in importData)
    async function repositoryImport(repo, details, plan, chosen, name) {
        const paths = [...usedFiles(chosen)];
        const texts = Object.fromEntries(await Promise.all(paths.map(async path =>
            [path, await githubRequest(githubRawUrl(repo.name, details.ref, path), { text: true })])));
        const text = (path) => (path ? texts[path] : null);
        const json = (path, what) => {
            try { return JSON.parse(texts[path].replace(/^﻿/, '')); } catch (e) {
                throw new Error(`${what} (${path}) is not valid JSON: ${e.message}`);
            }
        };
        const form = chosen.configuration ? json(chosen.configuration, 'The configuration') : [];
        const fields = Array.isArray(form) ? form : form?.fields;
        if (!Array.isArray(fields)) throw new Error(`${chosen.configuration} is not a list of configuration fields.`);
        const mapping = chosen.mapping ? mappingFromExport(json(chosen.mapping, 'The field mapping'), chosen.mapping) : null;

        const configuration = {
            displayName: name,
            description: [repo.description, `${repo.url} (${details.ref})`].filter(Boolean).join('\n'),
            ...(plan.icon ? { icon: githubRawUrl(repo.name, details.ref, plan.icon) } : {}),
            isDisabled: true,
            scripts: Object.fromEntries(Object.entries(chosen.scripts).map(([role, path]) => [role, text(path)])),
            scriptConfigurationForm: { fields },
            // The defaults of the fields; secrets and the like are filled in afterwards
            scriptConfiguration: Object.fromEntries(fields.filter(f => f?.key)
                .map(f => [f.key, f.defaultValue ?? (f.type === 'checkbox' ? false : '')])),
            permissions: chosen.permissionSets.map(set => ({
                displayName: set.name,
                identification: crypto.randomUUID(),
                hasSubPermissions: set.dynamic,
                useContextDataStorage: false,
                useScriptToRetrievePermissions: Boolean(set.files.retrievePermissionsScript),
                retrievePermissionsScript: text(set.files.retrievePermissionsScript),
                useSeparateScriptForEachAction: !set.dynamic,
                permissionActionScript: text(set.files.permissionActionScript),
                grantPermissionScript: text(set.files.grantPermissionScript),
                updatePermissionScript: text(set.files.updatePermissionScript),
                revokePermissionScript: text(set.files.revokePermissionScript),
                permissionImportScript: text(set.files.permissionImportScript),
            })),
            ...(mapping || chosen.uniqueness ? {
                mappingConfiguration: {
                    ...(mapping ? { fields: mapping.fields } : {}),
                    ...(chosen.uniqueness || mapping?.unique.length ? {
                        uniquenessConfiguration: {
                            script: text(chosen.uniqueness),
                            mappingEntitlementActions: [],
                            selectedUniqueFields: mapping?.unique ?? [],
                        },
                    } : {}),
                },
            } : {}),
        };
        return {
            exportedAt: details.ref,
            exportedFrom: repo.url,
            exportedBy: 'GitHub',
            secretsIncluded: true,
            systemId: crypto.randomUUID(), // not in this environment: a new system
            displayName: name,
            templateIdentifier: POWERSHELL_V2,
            configuration,
        };
    }

    // The README in a frame of its own, without scripts (it comes from
    // GitHub, not from HelloID). Relative links and images point at the
    // repository; links open in a new tab, except those within the page.
    const README_STYLES = `
        body { margin: 0; padding: 4px 16px 16px 4px; font: 14px/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif;
               color: #1f2328; overflow-wrap: break-word; }
        h1, h2 { padding-bottom: .3em; border-bottom: 1px solid #d1d9e0; }
        h1 { font-size: 1.8em; } h2 { font-size: 1.4em; } h3 { font-size: 1.15em; }
        a { color: #0969da; text-decoration: none; } a:hover { text-decoration: underline; }
        img { max-width: 100%; }
        code { padding: .2em .4em; background: #eff1f3; border-radius: 4px; font-size: 85%; }
        pre { padding: 12px; background: #f6f8fa; border-radius: 6px; overflow: auto; }
        pre code { padding: 0; background: none; font-size: 85%; }
        table { border-collapse: collapse; margin: 0 0 16px; display: block; overflow: auto; }
        th, td { padding: 6px 13px; border: 1px solid #d1d9e0; }
        blockquote { margin: 0 0 16px; padding: 0 1em; color: #59636e; border-left: .25em solid #d1d9e0; }
    `;

    function readmeDocument(markdown, repo, ref) {
        // The library (see @require), from the global scope: "marked" in this
        // script is the helper for marking messages
        const parse = [globalThis.marked, globalThis.window?.marked].find(lib => typeof lib?.parse === 'function');
        if (!parse) throw new Error('The markdown library did not load. Reload the page and try again.');
        // Parsed into an inert document: nothing in it runs here
        const doc = new DOMParser().parseFromString(parse.parse(markdown, { gfm: true, async: false }), 'text/html');
        const absolute = (value, base) => {
            try { return new URL(value, base).href; } catch { return value; }
        };
        doc.querySelectorAll('script').forEach(el => el.remove()); // (they couldn't run in the frame anyway)
        doc.querySelectorAll('[src]').forEach(el => {
            const src = el.getAttribute('src').trim();
            if (src) el.setAttribute('src', absolute(src, githubRawUrl(repo.name, ref, 'README.md')));
        });
        // Headings get the IDs GitHub gives them, for the README's own table of contents
        const used = new Map();
        doc.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach(heading => {
            const slug = heading.textContent.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
            const n = used.get(slug) ?? 0;
            used.set(slug, n + 1);
            if (!heading.id) heading.id = n ? `${slug}-${n}` : slug;
        });
        doc.querySelectorAll('a[href]').forEach(a => {
            const href = a.getAttribute('href');
            if (href.startsWith('#')) return;
            a.setAttribute('href', absolute(href, githubBlobUrl(repo.name, ref, 'README.md')));
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
        });
        return `<!doctype html><html><head><meta charset="utf-8"><style>${README_STYLES}</style></head>` +
               `<body>${doc.body.innerHTML}</body></html>`;
    }

    // An element with properties and children (texts or elements)
    function make(tag, props = {}, ...children) {
        const el = Object.assign(document.createElement(tag), props);
        el.append(...children.filter(child => child !== null && child !== undefined && child !== false));
        return el;
    }

    // The popup: the connectors on the left, the chosen one on the right
    // (its README, then what to create). Resolves when it is closed.
    function showGithubPicker() {
        return new Promise(resolve => {
            addStyles();
            const dialog = make('dialog', { className: `${DIALOG_CLASS} tm-github` });
            const closeIcon = make('button', { type: 'button', className: 'btn-close', title: 'Close' });
            const search = make('input', { type: 'search', className: 'form-control', placeholder: 'Search target connectors' });
            const refresh = make('button', { type: 'button', className: 'btn btn-default', title: 'Refresh' },
                make('i', { className: 'fa-solid fa-refresh' }));
            const count = make('small', { className: 'text-muted' });
            const list = make('div', { className: 'tm-github-repos' });
            const detail = make('div', { className: 'tm-github-detail' },
                make('div', { className: 'tm-github-message text-muted' }, 'Select a connector to see its README.'));
            const status = make('small', { className: 'tm-github-status text-muted' });
            const back = make('button', { type: 'button', className: 'btn btn-sm btn-default', hidden: true }, 'Back');
            const close = make('button', { type: 'button', className: 'btn btn-sm btn-default' }, 'Close');
            const create = make('button', { type: 'button', className: 'btn btn-sm btn-complete', disabled: true },
                make('i', { className: 'fa-solid fa-plus' }), ' Create');
            dialog.append(
                make('div', { className: 'tm-github-header' }, make('h5', {}, 'Create target system from GitHub'), closeIcon),
                make('div', { className: 'tm-github-body' },
                    make('div', { className: 'tm-github-list' },
                        make('div', { className: 'tm-github-search' }, search, refresh), count, list),
                    detail),
                make('div', { className: 'tm-dialog-footer' }, status, back, close, create));

            let repos = [];
            let selected = null; // { repo, details, plan }
            let setup = null;    // the choices for the selected connector (kept when going back)
            let onSetup = false; // on the second step: what to create
            let busy = false;
            let seq = 0;         // the latest selection; older answers are ignored

            const setStatus = (text, isError = false) => {
                status.textContent = text;
                status.className = `tm-github-status ${isError ? 'text-danger' : 'text-muted'}`;
            };
            let setupError = null; // where the second step shows what's wrong
            const message = (text, isError = false) => detail.replaceChildren(
                make('div', { className: `tm-github-message ${isError ? 'text-danger' : 'text-muted'}` }, text));

            // --- The list ---
            const renderList = () => {
                const words = toWords(search.value);
                const shown = repos.filter(repo => matchesWords(`${repo.title} ${repo.name} ${repo.topics.join(' ')}`, words));
                list.replaceChildren(...shown.map(repo => {
                    const row = make('button', {
                        type: 'button',
                        className: `tm-github-repo${selected?.repo === repo ? ' active' : ''}`,
                        title: `${repo.name}\n${repo.description}`,
                    },
                    make('img', { src: githubRawUrl(repo.name, repo.defaultBranch, 'Icon.png'), alt: '', loading: 'lazy' }),
                    make('span', { className: 'tm-github-repo-text' },
                        make('span', { className: 'tm-github-repo-title' }, repo.title),
                        make('span', { className: 'tm-github-badges' },
                            ...repo.topics.filter(t => !['provisioning', 'target'].includes(t)).slice(0, 3)
                                .map(topic => make('span', { className: 'badge' }, topic)))));
                    row.querySelector('img').addEventListener('error', (e) => { e.target.style.visibility = 'hidden'; });
                    row.addEventListener('click', () => select(repo));
                    return row;
                }));
                count.textContent = words.length ? `${shown.length} of ${repos.length} connectors` : `${repos.length} connectors`;
            };
            const loadList = async (fresh = false) => {
                list.replaceChildren(make('div', { className: 'tm-github-message text-muted' }, 'Loading the connectors from GitHub...'));
                try {
                    repos = await listGithubRepositories(fresh);
                    renderList();
                } catch (e) {
                    list.replaceChildren(make('div', { className: 'tm-github-message text-danger' }, String(e?.message ?? e)));
                }
            };

            // --- The README of the chosen connector ---
            const fileCheck = (ok, label, title) => make('div', { className: 'tm-github-file', title },
                make('i', { className: ok ? 'fa-solid fa-check text-success' : 'fa-solid fa-xmark text-muted' }), ` ${label}`);

            const infoHeader = (repo, details, plan) => {
                const scripts = plan.main.scripts;
                const releaseBadge = make('span', {
                    className: 'badge',
                    title: details.release ? `Released on: ${(details.release.date ?? '').slice(0, 10)}`
                        : 'No release: the default branch',
                }, make('i', { className: details.release ? 'fa-regular fa-tag' : 'fa-solid fa-code-branch' }), ` ${details.ref}`);
                const icon = make('img', { className: 'tm-github-icon', alt: '' });
                if (plan.icon) icon.src = githubRawUrl(repo.name, details.ref, plan.icon);
                return make('div', { className: 'tm-github-info' },
                    icon,
                    make('div', { className: 'tm-github-title' },
                        make('div', {},
                            make('a', { href: repo.url, target: '_blank', rel: 'noopener noreferrer' }, make('strong', {}, repo.title)),
                            ' ', make('i', { className: 'fa-solid fa-arrow-up-right-from-square' })),
                        releaseBadge),
                    make('div', { className: 'tm-github-files' },
                        ...Object.entries(ACCOUNT_LABELS).map(([role, label]) =>
                            fileCheck(Boolean(scripts[role]), label, scripts[role] ?? `No ${label.toLowerCase()} script`)),
                        fileCheck(Boolean(plan.main.configuration), 'Configuration', plan.main.configuration ?? 'No configuration.json'),
                        fileCheck(Boolean(plan.main.mapping), 'Mappings', plan.main.mapping ?? 'No fieldMapping.json'),
                        fileCheck(plan.permissionSets.length > 0, `Permissions (${plan.permissionSets.length})`,
                            plan.permissionSets.map(s => s.name).join('\n') || 'No permission scripts'),
                        fileCheck(plan.variants.length > 0, `Variants (${plan.variants.length})`,
                            plan.variants.map(v => v.name).join('\n') || 'No variants')));
            };

            const select = async (repo) => {
                if (busy) return;
                const mine = ++seq;
                if (selected?.repo !== repo) setup = null;
                selected = { repo, details: null, plan: null };
                onSetup = false;
                back.hidden = true;
                create.disabled = true;
                create.lastChild.textContent = ' Create';
                setStatus('');
                renderList();
                message('Loading from GitHub...');
                try {
                    const details = await loadRepositoryDetails(repo);
                    const plan = planRepository(details.paths);
                    if (mine !== seq) return;
                    selected = { repo, details, plan };
                    const frame = make('iframe', { className: 'tm-github-readme', title: 'README' });
                    // No scripts; links may open a tab of their own
                    frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
                    detail.replaceChildren(infoHeader(repo, details, plan), frame);
                    create.disabled = false;
                    if (details.truncated) setStatus('GitHub listed only part of the files of this repository.', true);
                    const markdown = plan.readme
                        ? await githubRequest(githubRawUrl(repo.name, details.ref, plan.readme), { text: true })
                        : '_This repository has no README._';
                    if (mine !== seq) return;
                    frame.srcdoc = readmeDocument(markdown, repo, details.ref);
                } catch (e) {
                    if (mine === seq) message(String(e?.message ?? e), true);
                }
            };

            // --- What to create ---
            // Every part has a dropdown with the repository's scripts and
            // JSON files, starting at what the matching found. A variant
            // fills them in again. Permission sets can be changed, left
            // out and added.
            const showSetup = () => {
                const { repo, details, plan } = selected;
                setup = setup ?? newSetup(repo, plan);
                onSetup = true;
                back.hidden = false;
                create.lastChild.textContent = ' Create target system';

                const name = make('input', { type: 'text', className: 'form-control', value: setup.name });
                name.addEventListener('input', () => { setup.name = name.value; });
                const filesTable = make('table', { className: 'table table-condensed tm-github-table' });
                const setsArea = make('div', { className: 'tm-github-sets' });
                const notes = make('div');
                setupError = make('p', { className: 'text-danger' });

                // The files to choose from, by folder
                const folders = new Map();
                plan.paths.filter(isAssignable).forEach(path => {
                    const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
                    if (!folders.has(folder)) folders.set(folder, []);
                    folders.get(folder).push(path);
                });
                const unmatched = () => notImported(plan, chosenFromSetup(setup)).unrecognized;
                const fileSelect = (value, onChange) => {
                    const select = make('select', { className: 'form-control input-sm' },
                        make('option', { value: '' }, '(none)'),
                        ...[...folders].map(([folder, paths]) => make('optgroup', { label: folder || '(root)' },
                            ...paths.map(path => make('option', { value: path, title: path }, path.split('/').pop())))));
                    select.value = value || '';
                    select.addEventListener('change', () => {
                        onChange(select.value);
                        renderNotes();
                    });
                    return select;
                };

                const variant = plan.variants.length ? make('select', { className: 'form-control' },
                    make('option', { value: '' }, 'Main connector'),
                    ...plan.variants.map(v => make('option', { value: v.name }, v.name))) : null;
                const fallback = make('input', { type: 'checkbox' });
                const fallbackLabel = make('label', { className: 'tm-github-check' }, fallback,
                    ' Take what this variant doesn\'t have from the main connector (see its README)');
                const applyPreset = () => {
                    fallbackLabel.hidden = !setup.variant;
                    setup.files = presetFiles(plan, setup.variant, setup.fallback);
                    renderFiles();
                    renderNotes();
                };
                if (variant) {
                    variant.value = setup.variant;
                    variant.addEventListener('change', () => { setup.variant = variant.value; applyPreset(); });
                }
                fallback.checked = setup.fallback;
                fallback.addEventListener('change', () => { setup.fallback = fallback.checked; applyPreset(); });
                fallbackLabel.hidden = !setup.variant;

                const renderFiles = () => filesTable.replaceChildren(make('tbody', {},
                    ...SETUP_SLOTS.map(slot => make('tr', {},
                        make('td', {}, slot.label),
                        make('td', {}, fileSelect(setup.files[slot.key], (path) => { setup.files[slot.key] = path; }))))));

                const renderSets = () => setsArea.replaceChildren(
                    ...setup.sets.map(set => {
                        const include = make('input', { type: 'checkbox', checked: set.include, title: 'Create this permission set' });
                        const setName = make('input', { type: 'text', className: 'form-control input-sm', value: set.name,
                            placeholder: 'Name of the permission set' });
                        const mode = make('select', { className: 'form-control input-sm' },
                            make('option', { value: 'static' }, 'A script per action'),
                            make('option', { value: 'dynamic' }, 'One script for all actions (subpermissions)'));
                        mode.value = set.dynamic ? 'dynamic' : 'static';
                        include.addEventListener('change', () => {
                            set.include = include.checked;
                            renderSets();
                            renderNotes();
                        });
                        setName.addEventListener('input', () => { set.name = setName.value; });
                        mode.addEventListener('change', () => {
                            set.dynamic = mode.value === 'dynamic';
                            renderSets();
                            renderNotes();
                        });
                        const slots = PERMISSION_SLOTS.filter(slot => slot.dynamic === null || slot.dynamic === set.dynamic);
                        return make('div', { className: `tm-github-set${set.include ? '' : ' tm-github-set-off'}` },
                            make('div', { className: 'tm-github-set-head' }, include, setName, mode),
                            set.include ? make('table', { className: 'table table-condensed tm-github-table' }, make('tbody', {},
                                ...slots.map(slot => make('tr', {},
                                    make('td', {}, slot.label),
                                    make('td', {}, fileSelect(set.files[slot.key], (path) => { set.files[slot.key] = path; })))))) : null);
                    }),
                    (() => {
                        const add = make('button', { type: 'button', className: 'btn btn-xs btn-default' },
                            make('i', { className: 'fa-solid fa-plus' }), ' Add permission set');
                        add.addEventListener('click', () => {
                            setup.sets.push({ name: '', dynamic: false, include: true, files: {} });
                            renderSets();
                            setsArea.querySelector('.tm-github-set:last-of-type input[type="text"]')?.focus();
                        });
                        return add;
                    })());

                const renderNotes = () => {
                    const left = notImported(plan, chosenFromSetup(setup));
                    const listOf = (paths) => make('ul', {}, ...paths.map(path => make('li', {}, make('code', {}, path),
                        left.unrecognized.has(path) ? make('span', { className: 'badge tm-github-new', title:
                            'No part was found for this file: assign it above if it belongs to one' }, 'not recognized') : null)));
                    notes.replaceChildren(
                        left.resources.length ? make('div', {},
                            make('strong', {}, 'Not imported: resources'), ' (not supported yet; add them by hand)',
                            listOf(left.resources)) : null,
                        left.other.length ? make('div', {},
                            make('strong', {}, 'Not imported: files without a part'),
                            ' (assign them above, or check the README for what they are for)',
                            listOf(left.other)) : null,
                        left.documentation.length ? make('div', { className: 'text-muted' },
                            `Not imported: ${left.documentation.length} documentation and image files (README, CHANGELOG, ...).`) : null);
                };
                renderFiles();
                renderSets();
                renderNotes();

                detail.replaceChildren(make('div', { className: 'tm-github-setup' },
                    infoHeader(repo, details, plan),
                    make('label', {}, 'Name of the new target system'), name,
                    variant ? make('div', {}, make('label', {}, 'Variant'),
                        make('small', { className: 'text-muted' }, ' (fills in the files below again)'), variant, fallbackLabel) : null,
                    make('label', {}, 'Account scripts, configuration and mapping'), filesTable,
                    make('label', {}, 'Permission sets'), setsArea,
                    notes,
                    make('p', { className: 'text-muted' },
                        'The new system is created DISABLED, with the defaults of the configuration form. Fill in the ' +
                        'configuration, correlation and thresholds yourself, and test the scripts before you enable it.'),
                    setupError));
                if (unmatched().size) setStatus(`${unmatched().size} file(s) were not recognized: see the list below.`);
                name.focus();
            };

            const finish = (value) => {
                dialog.close();
                resolve(value);
            };

            const createSystem = async () => {
                const { repo, details, plan } = selected;
                const name = setup.name.trim();
                setupError.textContent = '';
                if (!name) {
                    setupError.textContent = 'Give the new target system a name.';
                    return;
                }
                const chosen = chosenFromSetup(setup);
                const problems = setupProblems(chosen);
                if (problems.length) {
                    setupError.textContent = problems.join(' ');
                    return;
                }
                busy = true;
                [create, back, close, refresh].forEach(b => { b.disabled = true; });
                setStatus('Checking the name and loading the files from GitHub...');
                try {
                    if (!gateway) throw new Error('No request of HelloID seen yet. Reload the page and try again.');
                    if (await fetchFromGateway(NAME_EXISTS_PATH(name)) === true) {
                        throw new Error(`Another target system is already named "${name}".`);
                    }
                    const data = await repositoryImport(repo, details, plan, chosen, name);
                    const left = notImported(plan, chosen);
                    const note = [
                        `\n\nFrom GitHub: ${repo.url} (${details.ref})` + (setup.variant ? `, variant "${setup.variant}"` : '') + '.',
                        left.resources.length ? `Not imported, as resources aren't supported yet: ${left.resources.join(', ')}.` : '',
                        left.other.length ? `Not imported (see the README): ${left.other.join(', ')}.` : '',
                        strong('Next: fill in the configuration, set correlation, and test the scripts before you enable the system.'),
                    ].filter(Boolean).join('\n');
                    finish({ data, note });
                } catch (e) {
                    setupError.textContent = String(e?.message ?? e);
                    setStatus('');
                } finally {
                    busy = false;
                    [create, back, close, refresh].forEach(b => { b.disabled = false; });
                }
            };

            search.addEventListener('input', renderList);
            refresh.addEventListener('click', () => loadList(true));
            back.addEventListener('click', () => select(selected.repo));
            create.addEventListener('click', () => (onSetup ? createSystem() : showSetup()));
            [close, closeIcon].forEach(b => b.addEventListener('click', () => { if (!busy) finish(null); }));
            dialog.addEventListener('cancel', (e) => {
                e.preventDefault(); // Escape: as Close, unless busy
                if (!busy) finish(null);
            });
            dialog.addEventListener('close', () => dialog.remove());
            dialog.addEventListener('keydown', (e) => e.stopPropagation());

            document.body.appendChild(dialog);
            dialog.showModal();
            search.focus();
            loadList();
        });
    }

    // Next to the Import button
    function addGithubButton() {
        const addBtn = document.querySelector('button[data-cy="add-target-system"]');
        if (!addBtn) return;
        const existing = addBtn.parentElement.querySelector(`.${GITHUB_BTN_CLASS}`);
        if (existing) {
            if (!existing.dataset.spaced) evenOutSpacing(existing, addBtn); // until it could be measured
            return;
        }

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-xs btn-default ${GITHUB_BTN_CLASS}`;
        btn.title = 'Create a target system from one of Tools4ever\'s connectors on GitHub';
        btn.innerHTML = GITHUB_LOGO;
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            btn.disabled = true;
            try {
                const picked = await showGithubPicker();
                if (picked) await importData(picked.data, { partial: true, confirmedNew: true, finishNote: picked.note });
            } catch (err) {
                if (!err?.shown) {
                    console.warn('[HelloID UX] Target system from GitHub failed', err);
                    await showDialog('Target system from GitHub failed', error(String(err?.message ?? err)));
                }
            } finally {
                btn.disabled = false;
            }
        });
        addBtn.before(btn);
        evenOutSpacing(btn, addBtn);
    }

    // The same space before our button as between it and HelloID's Add
    // button (that one comes from HelloID's own layout)
    function evenOutSpacing(btn, addBtn) {
        const before = btn.previousElementSibling;
        if (!before?.classList.contains(IMPORT_BTN_CLASS)) return;
        const gap = (left, right) => right.getBoundingClientRect().left - left.getBoundingClientRect().right;
        if (!btn.offsetWidth || !addBtn.offsetWidth || !before.offsetWidth) return; // not drawn yet
        btn.dataset.spaced = '1';
        const difference = gap(btn, addBtn) - gap(before, btn);
        if (Math.abs(difference) >= 1) {
            btn.style.marginLeft = `${(parseFloat(getComputedStyle(btn).marginLeft) || 0) + difference}px`;
        }
    }

    function findTileByName(name) {
        return [...document.querySelectorAll(SYSTEM_TILE)]
            .find(t => t.querySelector('h5.system-header')?.textContent.trim() === name);
    }

    function buildSystemRow(row, model, index) {
        const tr = document.createElement('tr');
        tr.dataset.index = index; // HelloID's order, for "no sort" and ties
        tr.dataset.name = row.name;
        tr.dataset.flags = row.flags.join(' ');
        const td = (text) => {
            const cell = document.createElement('td');
            if (text != null) {
                cell.textContent = text;
                cell.title = text;
            }
            tr.appendChild(cell);
            return cell;
        };

        // Name: icon, name, extra labels; copy, export and configure buttons pinned
        // right. Plain inline content, so the cell's own "..." cuts it off.
        const nameCell = td();
        nameCell.title = row.name;
        if (row.icon) {
            const img = document.createElement('img');
            img.src = row.icon;
            img.className = 'tm-system-icon';
            nameCell.appendChild(img);
        }
        nameCell.append(row.name);
        if (row.extras?.children.length) {
            const extras = row.extras.cloneNode(true);
            extras.classList.add('tm-system-extras');
            nameCell.appendChild(extras);
        }

        // Configure: a link (see createPageLink); a normal click
        // clicks the tile's own button, so HelloID handles it
        const configure = createPageLink(() => systemUrl(row.name), 'btn btn-default btn-xs', () => {
            findTileByName(row.name)?.querySelector('button[title="Configure" i]')?.click();
        });

        pinButtons(nameCell, createCopyButton(() => row.name, 'btn btn-default btn-xs'),
            createExportButton(() => row.name),
            createExportButton(() => row.name, undefined, EXPORT_KINDS.granted),
            createExportButton(() => row.name, undefined, EXPORT_KINDS.migration),
            ...createExtensionButtons(() => row.name, 'btn btn-default btn-xs'), configure);

        // Summary since, Last updated, ...
        model.infoLabels.forEach(label => {
            const value = row.info.find(i => i.label === label)?.value ?? '';
            const cell = td(value);
            if (CENTERED_LABELS.has(LABEL_RENAMES[label] ?? label)) cell.classList.add('tm-center');
            if (SORTABLE_LABELS.has(label)) {
                cell.dataset.sortValue = parseDate(value, model.dateOrder) ?? '';
            }
        });

        // Progress: HelloID's progress bar instead of the circle
        const progressCell = td();
        if (row.progress) {
            const pct = parseFloat(row.progress) || 0;
            progressCell.title = `${row.progress}%`;
            progressCell.innerHTML = `
                <div class="tm-progress">
                    <div class="progress"><div class="progress-bar"></div></div>
                    <small></small>
                </div>`;
            const bar = progressCell.querySelector('.progress-bar');
            bar.style.width = `${pct}%`;
            if (row.progressColor) bar.style.backgroundColor = row.progressColor;
            progressCell.querySelector('small').textContent = `${row.progress}%`;
        }

        // Recent actions: the total, then one number per action. A number
        // gets the color of the tile's status icon (e.g. green when
        // completed); the status shows on hover.
        if (model.actions.length) {
            const total = row.actions.reduce((sum, a) => sum + (parseInt(a.count, 10) || 0), 0);
            const totalCell = td(String(total));
            totalCell.classList.add('tm-center');
            totalCell.title = `${model.recentLabel}: ${total}`;
        }
        model.actions.forEach(({ name }) => {
            const action = row.actions.find(a => a.name === name);
            const cell = td(action?.count ?? '');
            cell.classList.add('tm-center');
            if (!action) return;
            if (action.statusClass) cell.className += ` ${action.statusClass}`;
            cell.title = `${name}: ${action.count}` + (action.statusTitle ? `\n${action.statusTitle}` : '');
        });

        return tr;
    }

    // --- Search, view toggle ---

    function applySystemsView() {
        if (!systemList) return;
        const { wrapper, table, search, count } = systemList;
        const list = isListView();
        const words = toWords(search.value);
        const active = activeFlags();

        let shown = 0;
        let total = 0;
        const flagCounts = {};
        table.querySelectorAll('tbody tr').forEach(tr => {
            total++;
            const flags = tr.dataset.flags.split(' ').filter(Boolean);
            flags.forEach(k => { flagCounts[k] = (flagCounts[k] ?? 0) + 1; });
            const match = matchesWords(tr.dataset.name, words) && matchesFlags(flags, active);
            if (match) shown++;
            const display = match ? '' : 'none';
            if (tr.style.display !== display) tr.style.display = display;
        });

        // Tiles: hidden in list view, filtered the same way otherwise
        document.querySelectorAll(SYSTEM_TILE).forEach(tile => {
            const name = tile.querySelector('h5.system-header')?.textContent ?? '';
            const match = matchesWords(name, words) && matchesFlags(tileFlags(tile), active);
            const display = !list && match ? '' : 'none';
            if (tile.style.display !== display) tile.style.display = display;
        });

        // Symbol filter buttons: color (off/on) and how many systems match
        table.querySelectorAll('thead button[data-flag]').forEach(btn => {
            const flag = SYSTEM_FLAGS.find(f => f.key === btn.dataset.flag);
            const on = active.includes(flag.key);
            const n = flagCounts[flag.key] ?? 0;
            const color = statusColor[on ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
            if (btn.style.color !== color) btn.style.color = color;
            // Our own symbols have colors of their own: grey when off
            if (flag.text) {
                const filter = on ? '' : 'grayscale(1) opacity(.5)';
                const icon = btn.querySelector('i');
                if (icon.style.filter !== filter) icon.style.filter = filter;
            }
            setText(btn.querySelector('span'), String(n));
            const title = on
                ? `Showing only ${flag.label} (${n}). Click to show all.`
                : `Show only ${flag.label} (${n})`;
            if (btn.title !== title) btn.title = title;
            // Only the symbols that some system has (or that filter now,
            // so the filter can be turned off)
            const display = n > 0 || on ? '' : 'none';
            if (btn.style.display !== display) btn.style.display = display;
        });
        // Room in the Name header for the buttons that are shown
        const nameTh = table.querySelector('thead th');
        const buttons = nameTh?.querySelector(`.${PINNED_CLASS}`);
        if (buttons?.offsetWidth) {
            const padding = `${buttons.offsetWidth + 12}px`;
            if (nameTh.style.paddingRight !== padding) nameTh.style.paddingRight = padding;
        }
        updateRulesInfo();

        // Sort buttons: black ▲/▼ for the column that's sorted on, a grey icon
        // for the others; and the rows in that order
        const sort = effectiveSort();
        table.querySelectorAll('thead button[data-sort]').forEach(btn => {
            const isName = btn.dataset.sort === NAME_SORT_KEY;
            const active = sort.column === btn.dataset.sort;
            const dir = active ? sort.dir : null;
            setSortIndicator(btn, dir);
            const color = statusColor[active ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
            if (btn.style.color !== color) btn.style.color = color;
            const title = isName
                ? (active && dir === 'asc' ? 'Sorted by name, A-Z (default). Click for Z-A.'
                    : active ? 'Sorted by name, Z-A. Click for A-Z.'
                    : 'Click to sort by name, A-Z (default)')
                : (dir === 'desc' ? 'Sorted descending. Click to sort ascending.'
                    : dir === 'asc' ? 'Sorted ascending. Click to sort descending.'
                    : 'Click to sort descending');
            if (btn.title !== title) btn.title = title;
        });
        sortSystemRows(table);

        wrapper.querySelector('.tm-system-table-card').style.display = list ? '' : 'none';
        const filtering = words.length > 0 || active.length > 0;
        setText(count, filtering ? `${shown} of ${total} systems` : `${total} systems`);

        const toggle = wrapper.querySelector('.tm-view-toggle');
        const icon = toggle.querySelector('i');
        const iconClass = list ? 'fa-solid fa-grip' : 'fa-solid fa-list';
        if (icon.className !== iconClass) icon.className = iconClass;
        setText(toggle.querySelector('span'), list ? 'Tile view' : 'List view');

        if (list) {
            fitColumnsToContent(table);
            alignHeaderButtons(table);
            fitListHeight();
        }
    }

    // The page area has a fixed height and doesn't scroll along with the
    // list, so the list scrolls itself: as tall as the space from its top
    // to the bottom of the visible page area (or the window).
    function fitListHeight() {
        if (!systemList) return;
        const scroller = systemList.wrapper.querySelector('.tm-system-scroller');
        const top = scroller.getBoundingClientRect().top;

        let bottom = window.innerHeight;
        for (let el = systemList.wrapper.parentElement; el && el !== document.body; el = el.parentElement) {
            const style = getComputedStyle(el);
            if (style.overflowY !== 'visible') {
                const rect = el.getBoundingClientRect();
                bottom = Math.min(bottom, rect.bottom - (parseFloat(style.paddingBottom) || 0));
                break;
            }
        }

        const margin = 12; // card margin + border
        const height = `${Math.max(200, Math.floor(bottom - top - margin))}px`;
        if (scroller.style.maxHeight !== height) scroller.style.maxHeight = height;
    }

    function createSystemListWrapper() {
        const wrapper = document.createElement('div');
        wrapper.className = SYSTEM_LIST_CLASS;

        const toolbar = document.createElement('div');
        toolbar.className = 'tm-system-toolbar';

        const search = createSearchInput(applySystemsView);
        search.style.width = '250px';

        const count = document.createElement('small');
        count.className = 'text-muted';

        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'btn btn-default btn-xs tm-view-toggle';
        toggle.append(document.createElement('i'), ' ', document.createElement('span'));
        toggle.addEventListener('click', () => {
            GM_setValue(VIEW_KEY, isListView() ? 'tiles' : 'list');
            applySystemsView();
        });

        // How many systems are still being checked (see updateRulesInfo)
        const checking = document.createElement('small');
        checking.className = 'text-muted';

        toolbar.append(search, count, checking, toggle);

        const card = document.createElement('div');
        card.className = 'card tm-system-table-card';
        const scroller = document.createElement('div');
        scroller.className = 'tm-system-scroller';
        const table = document.createElement('table');
        table.className = 'table table-hover';
        table.appendChild(document.createElement('tbody'));
        scroller.appendChild(table);
        card.appendChild(scroller);

        wrapper.append(toolbar, card);
        return { wrapper, table, search, count, checking };
    }

    // Rebuild the rows (and the header, if the columns changed) from the tiles
    function renderSystemList() {
        if (!systemList) return;
        loadSystemRules(); // in the background; the symbols follow
        const rows = [...document.querySelectorAll(SYSTEM_TILE)].map(readTile);
        const signature = systemsSignature(rows);

        if (signature !== systemList.signature) {
            systemList.signature = signature;
            const model = columnModel(rows);
            const headSignature = JSON.stringify([model.infoLabels, model.actions]);
            if (headSignature !== systemList.headSignature) {
                systemList.headSignature = headSignature;
                buildSystemsHead(systemList.table, model);
            }
            const tbody = document.createElement('tbody');
            rows.forEach((r, i) => tbody.appendChild(buildSystemRow(r, model, i)));
            systemList.table.querySelector('tbody').replaceWith(tbody);
        }

        applySystemsView();
    }

    function removeSystemList() {
        window.removeEventListener('resize', fitListHeight);
        systemList.observer.disconnect();
        systemList.wrapper.remove();
        systemList = null;
    }

    function setupSystemList() {
        // Left the page: clean up
        if (systemList && !systemList.container.isConnected) removeSystemList();

        const firstTile = document.querySelector(SYSTEM_TILE);
        if (!firstTile) return;
        const container = firstTile.parentElement;
        if (systemList?.container === container) return;
        if (systemList) removeSystemList();

        const parts = createSystemListWrapper();
        container.before(parts.wrapper);

        // If the tiles sit in a flex row, the list takes a full row of its
        // own, and the row may wrap so the list doesn't squeeze the tiles.
        // (Not in a flex column: there flex-basis 100% would mean the full
        // height, pushing the tiles out of view in tile view.)
        const parentStyle = getComputedStyle(container.parentElement);
        if (parentStyle.display.includes('flex') && parentStyle.flexDirection.startsWith('row')) {
            parts.wrapper.style.flexBasis = '100%';
            if (parentStyle.flexWrap === 'nowrap') container.parentElement.style.flexWrap = 'wrap';
        }

        // Re-read the tiles whenever HelloID changes them (counts, dates,
        // progress). Text changes don't show up in the page-wide observer.
        let pending = false;
        const observer = new MutationObserver(() => {
            if (pending) return;
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                renderSystemList();
            });
        });
        observer.observe(container, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ['src', 'd', 'title', 'class'],
        });

        systemList = { container, observer, signature: null, headSignature: null, ...parts };
        window.addEventListener('resize', fitListHeight);
        renderSystemList();
    }

    // =====================================================================
    // Grids: filter buttons on the icon of a row
    // =====================================================================
    // Some grids have a nameless column with an icon per row. Its header
    // gets a filter button for each icon, with the number of rows that
    // have it; grey = off, black = only those. A row has one icon at
    // most, so with several buttons on, a row needs any of them.
    // These grids load their rows page by page from the server, so the
    // filtering happens on the request (see Response interception), and a
    // click makes the grid load its rows again.
    //   grid:    the grid
    //   route:   only on pages with this in their address
    //   header:  only grids with this column (the host can hold others)
    //   flags:   the buttons; test: does this row have the icon?

    const FLAG_GROUP_CLASS = 'tm-grid-flags';

    const notInTargetSystem = (e) => e.inTargetSystem === false;

    // Evaluation actions: entitlementType of a row
    const EntitlementType = Object.freeze({ ACCOUNT: 1, ACCOUNT_ACCESS: 2, PERMISSION: 3 });

    const FLAG_GRIDS = {
        // Business rules > Entitlements: entitlements the target system no
        // longer returns; a warning when business rules still use them, an
        // info icon when not
        entitlements: {
            grid: 'helloid-entitlement-grid ag-grid-angular',
            storageKey: 'tm-helloid-entitlement-flags', // in sessionStorage
            flags: [
                {
                    key: 'warning',
                    icon: 'fa-solid fa-warning',
                    label: 'entitlements no longer in the target system, but still used in business rules',
                    test: (e) => notInTargetSystem(e) && e.ruleCount > 0,
                },
                {
                    key: 'info',
                    icon: 'fa-solid fa-info-circle',
                    label: 'entitlements no longer in the target system, not used in business rules',
                    test: (e) => notInTargetSystem(e) && !(e.ruleCount > 0),
                },
            ],
        },
        // Business rules > Evaluations > Actions: the type of entitlement
        actions: {
            grid: 'helloid-tab-control ag-grid-angular',
            route: EVALUATIONS_ROUTE,
            header: 'Operation',
            storageKey: 'tm-helloid-action-flags',
            flags: [
                {
                    key: 'account',
                    icon: 'fa-solid fa-user',
                    label: 'actions on accounts',
                    test: (a) => a.entitlementType === EntitlementType.ACCOUNT,
                },
                {
                    key: 'access',
                    icon: 'fa-solid fa-unlock',
                    label: 'actions on account access',
                    test: (a) => a.entitlementType === EntitlementType.ACCOUNT_ACCESS,
                },
                {
                    key: 'permission',
                    icon: 'fa-solid fa-users',
                    label: 'actions on permissions',
                    test: (a) => a.entitlementType === EntitlementType.PERMISSION,
                },
            ],
        },
    };
    // Counts per flag, from the last full set of rows; counted once per
    // set (the same cached set comes by for every page of the grid)
    Object.entries(FLAG_GRIDS).forEach(([name, config]) =>
        Object.assign(config, { name, counts: {}, counted: null }));

    const activeGridFlags = (config) => {
        const flags = sessionGet(config.storageKey, []);
        return Array.isArray(flags) ? flags : [];
    };

    // Called with all rows (see INTERCEPTS): count, then filter
    function filterByFlags(config, all) {
        if (all !== config.counted) {
            config.counted = all;
            config.counts = Object.fromEntries(
                config.flags.map(f => [f.key, all.filter(f.test).length]));
            setTimeout(() => updateGridFlagButtons(config)); // not while the app reads the response
        }

        const on = activeGridFlags(config);
        const active = config.flags.filter(f => on.includes(f.key));
        return active.length ? all.filter(row => active.some(f => f.test(row))) : all;
    }

    const flagGroup = (config) =>
        document.querySelector(`.${FLAG_GROUP_CLASS}[data-flag-grid="${config.name}"]`);

    function createGridFlagButton(config, flag, gridEl) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-default btn-xs';
        btn.dataset.gridFlag = flag.key;
        const icon = document.createElement('i');
        icon.className = flag.icon;
        btn.append(icon, ' ', document.createElement('span'));
        btn.addEventListener('mousedown', (e) => e.stopPropagation());
        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const active = activeGridFlags(config);
            sessionSet(config.storageKey, active.includes(flag.key)
                ? active.filter(k => k !== flag.key)
                : [...active, flag.key]);
            updateGridFlagButtons(config);
            // Load the rows again, through the filter
            const api = findGridApi(gridEl);
            if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
            else api?.refreshInfiniteCache?.();
        });
        return btn;
    }

    // Look and count of the buttons
    function updateGridFlagButtons(config) {
        const active = activeGridFlags(config);
        flagGroup(config)?.querySelectorAll('button[data-grid-flag]').forEach(btn => {
            const flag = config.flags.find(f => f.key === btn.dataset.gridFlag);
            const on = active.includes(flag.key);
            const n = config.counts[flag.key];
            const color = statusColor[on ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
            if (btn.style.color !== color) btn.style.color = color;
            setText(btn.querySelector('span'), n == null ? '' : String(n));
            const count = n == null ? '' : ` (${n})`;
            const title = on
                ? `Showing only ${flag.label}${count}. Click to show all.`
                : `Show only ${flag.label}${count}`;
            if (btn.title !== title) btn.title = title;
        });
        fitFlagColumn(config);
    }

    function addGridFlagButtons() {
        Object.values(FLAG_GRIDS).forEach(config => {
            if (config.route && !location.hash.includes(config.route)) return;

            const headersOf = (g) => [...g.querySelectorAll('.ag-header-cell')];
            const gridEl = [...document.querySelectorAll(config.grid)].find(g => !config.header ||
                headersOf(g).some(h => h.textContent.trim().toLowerCase() === config.header.toLowerCase()));
            if (!gridEl) return;

            // The nameless column: the last header without text
            const header = headersOf(gridEl)
                .filter(h => !h.textContent.trim() || h.querySelector(`.${FLAG_GROUP_CLASS}`))
                .pop();
            if (!header || header.querySelector(`.${FLAG_GROUP_CLASS}`)) return;

            const group = document.createElement('span');
            group.className = FLAG_GROUP_CLASS;
            group.dataset.flagGrid = config.name;
            Object.assign(group.style, { display: 'flex', gap: '2px', flexShrink: '0' });
            config.flags.forEach(f => group.appendChild(createGridFlagButton(config, f, gridEl)));
            (header.querySelector('.ag-header-cell-comp-wrapper') ?? header).appendChild(group);
            updateGridFlagButtons(config);
        });
    }

    // Make the column at least as wide as its buttons need. Done again when
    // the counts change (more digits, wider buttons); a minimum width only
    // grows, so this settles.
    function fitFlagColumn(config) {
        const group = flagGroup(config);
        const header = group?.closest('.ag-header-cell');
        const api = header && findGridApi(header.closest('ag-grid-angular'));
        if (!api || !group.offsetWidth) return;
        const style = getComputedStyle(header);
        const needed = Math.ceil(group.offsetWidth +
            (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)) + 8;
        setMinColumnWidth(api, header.getAttribute('col-id'), needed);
    }

    // =====================================================================
    // Business rules > Entitlements: filter on "Rules"
    // =====================================================================
    // The Rules header gets a filter button (≥1): grey = all entitlements,
    // black = only the entitlements that at least one business rule has.
    // On the request, like the icon filters of this grid, and on top of
    // those: with both on, a row needs both.

    const USED_FILTER_CLASS = 'tm-used-entitlements-filter';
    const USED_FILTER_KEY = 'tm-helloid-used-entitlements'; // in sessionStorage
    const USED_FILTER_HEADER = 'Rules';

    const usedOnly = () => sessionGet(USED_FILTER_KEY, false) === true;

    // Called with the rows the icon filters left (see INTERCEPTS)
    const filterUsedEntitlements = (rows) => (usedOnly() ? rows.filter(e => e.ruleCount > 0) : rows);

    function updateUsedFilterButtons() {
        const on = usedOnly();
        const color = statusColor[on ? ButtonStatus.ENABLED : ButtonStatus.UNKNOWN];
        const title = on
            ? 'Showing only the entitlements that business rules have. Click to show all.'
            : 'Show only the entitlements that at least one business rule has';
        document.querySelectorAll(`.${USED_FILTER_CLASS}`).forEach(btn => {
            if (btn.style.color !== color) btn.style.color = color;
            if (btn.title !== title) btn.title = title;
        });
    }

    function addUsedEntitlementsFilter() {
        document.querySelectorAll(FLAG_GRIDS.entitlements.grid).forEach(gridEl => {
            const existing = gridEl.querySelector(`.${USED_FILTER_CLASS}`);
            if (existing) {
                fitUsedFilterColumn(gridEl, existing); // until the grid is ready for it
                return;
            }
            // (found before our button adds its text to the header)
            const header = [...gridEl.querySelectorAll('.ag-header-cell')]
                .find(h => h.textContent.trim().toLowerCase() === USED_FILTER_HEADER.toLowerCase());
            if (!header) return;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn btn-default btn-xs ${USED_FILTER_CLASS}`;
            btn.textContent = '≥1';
            // On the right side of the header: after the label, wherever
            // the grid puts that in the wrapper
            Object.assign(btn.style, { flexShrink: '0', marginLeft: 'auto', order: '1' });
            btn.addEventListener('mousedown', (e) => e.stopPropagation());
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                sessionSet(USED_FILTER_KEY, !usedOnly());
                updateUsedFilterButtons();
                // Load the rows again, through the filter
                const api = findGridApi(gridEl);
                if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
                else api?.refreshInfiniteCache?.();
            });
            (header.querySelector('.ag-header-cell-comp-wrapper') ?? header).appendChild(btn);
            updateUsedFilterButtons();

            fitUsedFilterColumn(gridEl, btn);
        });
    }

    // Room in the column for the header's text and the button: the column
    // is narrow, and the header cuts off what doesn't fit. Once per
    // button, as soon as the grid can be reached and the button is drawn.
    const fittedUsedFilters = new WeakSet();

    function fitUsedFilterColumn(gridEl, btn) {
        if (fittedUsedFilters.has(btn)) return;
        const header = btn.closest('.ag-header-cell');
        const api = findGridApi(gridEl);
        if (!header || !api || !btn.offsetWidth) return;
        fittedUsedFilters.add(btn);
        const label = header.querySelector('.ag-header-cell-text');
        const style = getComputedStyle(header);
        setMinColumnWidth(api, header.getAttribute('col-id'), Math.ceil((label?.scrollWidth ?? 40) + btn.offsetWidth +
            (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)) + 16);
    }

    // =====================================================================
    // Persons > Rules: filter on the status ("in rule")
    // =====================================================================
    // The Status header gets a filter button: grey = all rules, black =
    // only rules the person is in, red = only rules the person is not in
    // (same colors as the other filters).
    // The grid loads the rules page by page, and HelloID gets the rules
    // the person is in from a second request. So all rules are fetched
    // once and filtered on the request (see Response interception), with
    // the IDs from that second request (see WATCHES); a click makes the
    // grid load its rows again.

    const RULE_STATUS_COLUMN = 'inRule'; // column ID
    const RULE_STATUS_CLASS = 'tm-rule-status-filter';
    const RULE_STATUS_KEY = 'tm-helloid-person-rule-status'; // in sessionStorage

    const ruleStatus = () => {
        const status = sessionGet(RULE_STATUS_KEY, null);
        return statusOrder.includes(status) ? status : ButtonStatus.UNKNOWN;
    };

    let personRuleIds = null; // Set: the rules the selected person is in

    // Called with all rules (see INTERCEPTS)
    function filterPersonRules(all) {
        const status = ruleStatus();
        if (status === ButtonStatus.UNKNOWN || !personRuleIds) return all;
        const inRule = status === ButtonStatus.ENABLED;
        return all.filter(rule => personRuleIds.has(rule.ruleId) === inRule);
    }

    // Called with the rule IDs of the selected person (see WATCHES). With
    // a filter on, another person means other rows; only when the IDs
    // really changed, as loading the rows may ask for the IDs again.
    function onPersonRules(ids) {
        if (!Array.isArray(ids)) return;
        const changed = !personRuleIds || personRuleIds.size !== ids.length ||
                        ids.some(id => !personRuleIds.has(id));
        personRuleIds = new Set(ids);
        if (!changed) return;
        setTimeout(() => { // not while the app reads the response
            updateRuleStatusButtons();
            if (ruleStatus() !== ButtonStatus.UNKNOWN) reloadPersonRules();
        });
    }

    function reloadPersonRules() {
        document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
            if (!hasHeader(gridEl, PERSON_RULES_GRID)) return;
            const api = findGridApi(gridEl);
            if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
            else api?.refreshInfiniteCache?.();
        });
    }

    function updateRuleStatusButtons() {
        const status = ruleStatus();
        const count = personRuleIds ? ` (${personRuleIds.size})` : '';
        const title = {
            [ButtonStatus.UNKNOWN]:  `Showing all rules. Click to show only the rules the person is in${count}.`,
            [ButtonStatus.ENABLED]:  `Showing only the rules the person is in${count}. Click for the rules the person is not in.`,
            [ButtonStatus.DISABLED]: 'Showing only the rules the person is not in. Click to show all rules.',
        }[status];
        document.querySelectorAll(`.${RULE_STATUS_CLASS}`).forEach(btn => {
            if (btn.style.color !== statusColor[status]) btn.style.color = statusColor[status];
            if (btn.title !== title) btn.title = title;
        });
    }

    function addRuleStatusFilter() {
        if (!location.hash.includes(PERSON_RULES_ROUTE)) return;
        document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
            if (!hasHeader(gridEl, PERSON_RULES_GRID)) return;
            const header = gridEl.querySelector(`.ag-header-cell[col-id="${RULE_STATUS_COLUMN}"]`) ??
                [...gridEl.querySelectorAll('.ag-header-cell')]
                    .find(h => h.textContent.trim().toLowerCase() === 'status');
            if (!header || header.querySelector(`.${RULE_STATUS_CLASS}`)) return;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `btn btn-default btn-xs ${RULE_STATUS_CLASS}`;
            // On the right side of the header: after the label, wherever
            // the grid puts that in the wrapper
            Object.assign(btn.style, { flexShrink: '0', marginLeft: 'auto', order: '1' });
            const icon = document.createElement('i');
            icon.className = 'fa-solid fa-filter';
            btn.appendChild(icon);
            btn.addEventListener('mousedown', (e) => e.stopPropagation());
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                sessionSet(RULE_STATUS_KEY, nextStatus(ruleStatus()));
                updateRuleStatusButtons();
                reloadPersonRules(); // through the filter
            });
            (header.querySelector('.ag-header-cell-comp-wrapper') ?? header).appendChild(btn);
            updateRuleStatusButtons();
        });
    }

    // =====================================================================
    // Entitlements > History: filter on "Finished on"
    // =====================================================================
    // HelloID's filter card of this tab (systems, types, ...) gets two
    // fields more: only the actions that finished from and/or up to a
    // moment. HelloID's request has nothing for that, so while a moment
    // is set, all rows (of HelloID's own filters) are fetched once and
    // filtered on the request (see Response interception). The history
    // can be long: without a moment set, the grid loads as HelloID does.
    // A visit of the tab starts with "From" at 24 hours ago; "Clear"
    // takes that away too.
    // The moments are in the browser's own time, like the grid shows them.

    const HISTORY_RANGE_KEY = 'tm-helloid-history-range'; // in sessionStorage: { from, to }
    const HISTORY_RANGE_CLASS = 'tm-history-range';
    const HISTORY_RANGE_FIELDS = [
        { key: 'from', label: 'From' },
        { key: 'to', label: 'Up to' },
    ];
    const MINUTE_MS = 60 * 1000;
    const DAY_MS = 24 * 60 * MINUTE_MS;
    // The default "From" is on a quarter. (The fields themselves take any
    // minute: Chrome's picker ignores a step.)
    const HISTORY_STEP_MINUTES = 15;

    // The range a visit of the tab starts with: from 24 hours ago (the
    // quarter before that), without an end. Worked out once per visit,
    // so all pages of the grid get the same rows.
    let historyDefault = null;
    function defaultHistoryRange() {
        if (!historyDefault) {
            const d = new Date(Date.now() - DAY_MS);
            d.setMinutes(Math.floor(d.getMinutes() / HISTORY_STEP_MINUTES) * HISTORY_STEP_MINUTES, 0, 0);
            const two = (n) => String(n).padStart(2, '0');
            historyDefault = {
                from: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` +
                      `T${two(d.getHours())}:${two(d.getMinutes())}`,
            };
        }
        return historyDefault;
    }

    // What the fields have (as typed: "2026-10-12T09:58"), and as times.
    // Nothing stored: the default. Stored without a moment: cleared.
    const historyRangeValues = () => {
        const range = sessionGet(HISTORY_RANGE_KEY, null);
        return isPlainObject(range) ? range : defaultHistoryRange();
    };
    const historyRange = () => {
        const time = (value) => {
            const t = typeof value === 'string' && value ? new Date(value).getTime() : NaN;
            return Number.isNaN(t) ? null : t;
        };
        const values = historyRangeValues();
        return { from: time(values.from), to: time(values.to) };
    };
    const hasHistoryRange = () => Object.values(historyRange()).some(t => t !== null);

    // Called with all rows (see INTERCEPTS). "Up to" a minute: that whole
    // minute. An action that hasn't finished is in no range.
    function filterHistory(all) {
        const { from, to } = historyRange();
        const goneFilter = goneOnly() && knownPersons.ids; // (not loaded yet: loaded, then the rows again)
        return all.filter(row => {
            if (goneFilter && !personGone(row?.personEntitlementId?.personId)) return false;
            if (from === null && to === null) return true;
            const t = row?.finishedOn ? new Date(row.finishedOn).getTime() : NaN;
            return !Number.isNaN(t) && (from === null || t >= from) && (to === null || t < to + MINUTE_MS);
        });
    }

    function reloadHistory() {
        document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
            if (!hasHeader(gridEl, HISTORY_GRID)) return;
            const api = findGridApi(gridEl);
            if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
            else api?.refreshInfiniteCache?.();
        });
    }

    function setHistoryRange(values) {
        const filled = Object.fromEntries(Object.entries(values).filter(([, value]) => value));
        sessionSet(HISTORY_RANGE_KEY, filled); // (empty: cleared, not the default)
        reloadHistory(); // through the filter, or as HelloID loads it again
    }

    // The fields, in HelloID's filter card of the tab
    function addHistoryRangeFilter() {
        if (!location.hash.includes(HISTORY_ROUTE)) return;
        document.querySelectorAll('helloid-filter-panels').forEach(host => {
            if (host.querySelector(`.${HISTORY_RANGE_CLASS}`)) return;
            const firstPanel = host.querySelector('.filter-panel');
            if (!firstPanel) return;

            const box = document.createElement('div');
            box.className = HISTORY_RANGE_CLASS;
            const header = document.createElement('div');
            header.className = 'card-header';
            header.textContent = HISTORY_GRID;
            box.appendChild(header);

            const values = historyRangeValues();
            const inputs = {};
            const save = () => setHistoryRange(
                Object.fromEntries(HISTORY_RANGE_FIELDS.map(f => [f.key, inputs[f.key].value])));
            HISTORY_RANGE_FIELDS.forEach(({ key, label }) => {
                const row = document.createElement('label');
                const text = document.createElement('small');
                text.textContent = label;
                const input = document.createElement('input');
                input.type = 'datetime-local';
                input.className = 'form-control input-sm';
                input.value = values[key] ?? '';
                input.addEventListener('change', save);
                // Keep typing away from the page's own key handlers
                input.addEventListener('keydown', (e) => {
                    if (e.key !== 'Escape') e.stopPropagation();
                });
                inputs[key] = input;
                row.append(text, input);
                box.appendChild(row);
            });

            const clear = document.createElement('a');
            clear.className = 'btn btn-xs btn-default';
            clear.textContent = 'Clear';
            clear.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                Object.values(inputs).forEach(input => { input.value = ''; });
                save();
            });
            box.appendChild(clear);

            firstPanel.parentElement.appendChild(box);
        });
    }

    // =====================================================================
    // Business rules > Rules: filter on the number of entitlements and persons
    // =====================================================================
    // HelloID's filter card of this tab (State, Categories) gets two panels
    // more, Entitlements and Persons, each with "Has none" and "Has at
    // least one", all ticked at first. As in HelloID's own panels: a rule
    // matches any of the ticked options of a panel, and every panel that
    // has something ticked; a panel with all (or nothing) ticked doesn't
    // filter.
    // HelloID's request has nothing for that, so while something is
    // ticked, all rules (of HelloID's own filters) are fetched once and
    // filtered on the request (see Response interception).

    const RULE_COUNT_KEY = 'tm-helloid-rule-counts'; // in sessionStorage: { panel key: [option keys] }
    const RULE_COUNT_CLASS = 'tm-rule-count-filter';
    const RULE_COUNT_PANELS = [
        { key: 'entitlements', label: 'Entitlements', field: 'configuredEntitlementCount' },
        { key: 'persons', label: 'Persons', field: 'personInRuleLastEvaluationCount' },
    ];
    const RULE_COUNT_OPTIONS = [
        { key: 'none', label: 'Has none', test: (n) => !(n > 0) },
        { key: 'some', label: 'Has at least one', test: (n) => n > 0 },
    ];
    const RULES_GRID = 'helloid-rules-grid ag-grid-angular';

    // Business rules, on its Rules tab (also the page without a tab)
    function onRulesTab() {
        const [route, query = ''] = location.hash.split('?');
        const tab = new URLSearchParams(query).get('tab');
        return route === '#/business/rules' && (!tab || tab === 'Rules');
    }

    // What is ticked in a panel; nothing stored: everything, as in HelloID's
    // own panels (which doesn't filter)
    const tickedIn = (state, key) => (Array.isArray(state[key]) ? state[key] : RULE_COUNT_OPTIONS.map(o => o.key));
    const ruleCountState = () => {
        const state = sessionGet(RULE_COUNT_KEY, null);
        return isPlainObject(state) ? state : {};
    };
    // The panels that filter, each with its ticked options
    const activeRuleCounts = () => RULE_COUNT_PANELS.map(panel => ({
        ...panel,
        options: RULE_COUNT_OPTIONS.filter(o => tickedIn(ruleCountState(), panel.key).includes(o.key)),
    })).filter(panel => panel.options.length && panel.options.length < RULE_COUNT_OPTIONS.length);
    const hasRuleCountFilter = () => activeRuleCounts().length > 0;

    // Called with all rules (see INTERCEPTS)
    function filterRuleCounts(all) {
        const active = activeRuleCounts();
        return all.filter(rule => active.every(panel => panel.options.some(o => o.test(rule[panel.field]))));
    }

    function reloadRules() {
        document.querySelectorAll(RULES_GRID).forEach(gridEl => {
            const api = findGridApi(gridEl);
            if (typeof api?.purgeInfiniteCache === 'function') api.purgeInfiniteCache();
            else if (typeof api?.refreshServerSide === 'function') api.refreshServerSide({ purge: true });
            else api?.refreshInfiniteCache?.();
        });
    }

    // The panels, in HelloID's filter card of the tab (it is made again
    // each time it opens: the boxes show what is stored)
    function addRuleCountFilter() {
        if (!onRulesTab()) return;
        document.querySelectorAll('helloid-filter-panels').forEach(host => {
            if (host.querySelector(`.${RULE_COUNT_CLASS}`)) return;
            const panels = [...host.querySelectorAll('.filter-panel')];
            // (the card of the rules: it has HelloID's Categories panel)
            if (!panels.some(p => /categor/i.test(p.querySelector('.card-header')?.textContent ?? ''))) return;
            const row = panels[0].parentElement;
            const state = ruleCountState();
            RULE_COUNT_PANELS.forEach(panel => {
                const box = document.createElement('div');
                box.className = `filter-panel overflow-ellipsis ${RULE_COUNT_CLASS}`;
                box.dataset.tmOwn = '1';
                Object.assign(box.style, { display: 'flex', flexDirection: 'column' });
                const header = document.createElement('strong');
                header.className = 'card-header inline';
                header.textContent = ` ${panel.label} `;
                const list = document.createElement('div');
                list.className = 'filter-grid-column flex flex-col gap-0';
                RULE_COUNT_OPTIONS.forEach(option => {
                    const item = document.createElement('div');
                    item.className = 'checkbox check-complete m-t-0 m-b-5 flex';
                    item.title = option.label;
                    const input = document.createElement('input');
                    input.type = 'checkbox';
                    input.id = `tm-rule-count-${panel.key}-${option.key}-${Math.random().toString(36).slice(2)}`;
                    input.checked = tickedIn(state, panel.key).includes(option.key);
                    input.addEventListener('change', (e) => {
                        e.stopPropagation(); // (HelloID's own panels: not theirs)
                        const now = ruleCountState();
                        const ticked = new Set(tickedIn(now, panel.key));
                        if (input.checked) ticked.add(option.key);
                        else ticked.delete(option.key);
                        sessionSet(RULE_COUNT_KEY, { ...now, [panel.key]: [...ticked] });
                        reloadRules(); // through the filter, or as HelloID loads it again
                    });
                    const label = document.createElement('label');
                    label.className = 'overflow-ellipsis';
                    label.htmlFor = input.id;
                    label.textContent = option.label;
                    item.append(input, label);
                    list.appendChild(item);
                });
                box.append(header, list);
                row.appendChild(box);
            });
        });
    }
    // =====================================================================
    // Business rules > Rules: collapse the Persons panel
    // =====================================================================
    // The rules grid and the persons of the selected rule sit side by side
    // (65% / 35%). A small button between them hides the persons, so the
    // rules get the whole width. Kept in Tampermonkey, for all tabs.

    const PERSONS_TOGGLE_CLASS = 'tm-persons-toggle';
    const PERSONS_COLLAPSED_KEY = 'personsCollapsed';

    const PERSONS_ANIMATION = '.75s ease';

    function applyPersonsCollapsed(persons, rules, box) {
        const btn = box.querySelector('button');
        const label = box.querySelector('h4');
        const collapsed = GM_getValue(PERSONS_COLLAPSED_KEY, false) === true;
        const set = (el, prop, value) => { if (el.style[prop] !== value) el.style[prop] = value; };
        // Both panels get an explicit width, so it can be animated; the
        // transition is only switched on after the first one has been set
        // (the page does not slide on load)
        const animate = box.dataset.tmReady === '1';
        set(persons, 'flex', collapsed ? '0 1 0%' : '0 1 35%');
        set(rules, 'flex', collapsed ? '1 1 100%' : '1 1 65%');
        set(persons, 'minWidth', '0');
        set(persons, 'overflow', 'hidden');
        set(persons, 'opacity', collapsed ? '0' : '1');
        set(persons, 'pointerEvents', collapsed ? 'none' : '');
        set(label, 'opacity', collapsed ? '1' : '0');
        set(label, 'pointerEvents', collapsed ? '' : 'none');
        set(label, 'maxHeight', collapsed ? '200px' : '0');
        // The grid on the left only follows its container once the animation
        // is over: make it fit its width at every frame meanwhile
        if (animate && box.dataset.tmState !== String(collapsed)) {
            const api = findGridApi(rules.querySelector(AG_GRIDS) ?? rules);
            const end = performance.now() + 900;
            const follow = () => {
                try { api?.sizeColumnsToFit?.(); } catch { /* grid is gone */ }
                pageWindow.dispatchEvent(new Event('resize'));
                if (performance.now() < end) requestAnimationFrame(follow);
            };
            follow();
        }
        box.dataset.tmState = String(collapsed);
        if (!animate) {
            requestAnimationFrame(() => requestAnimationFrame(() => {
                const transition = (props) => props.map(p => `${p} ${PERSONS_ANIMATION}`).join(', ');
                persons.style.transition = transition(['flex-basis', 'opacity']);
                rules.style.transition = transition(['flex-basis']);
                label.style.transition = transition(['opacity', 'max-height']);
                box.dataset.tmReady = '1';
            }));
        }
        const icon = btn.querySelector('i');
        const iconClass = collapsed ? 'fa-solid fa-chevron-left' : 'fa-solid fa-chevron-right';
        if (icon.className !== iconClass) icon.className = iconClass;
        const title = collapsed ? 'Show the persons of the selected rule' : 'Hide the persons, to give the rules more room';
        if (btn.title !== title) btn.title = title;
    }

    function addPersonsToggle() {
        if (!onRulesTab()) return;
        document.querySelectorAll('helloid-stored-persons-in-rule').forEach(persons => {
            const rules = persons.parentElement?.querySelector(':scope > helloid-rules-grid');
            if (!rules) return;
            let box = persons.parentElement.querySelector(`:scope > .${PERSONS_TOGGLE_CLASS}`);
            if (!box) {
                box = document.createElement('div');
                box.className = PERSONS_TOGGLE_CLASS;
                Object.assign(box.style, { flex: '0 0 auto', alignSelf: 'flex-start', margin: '0 4px', display: 'flex',
                    flexDirection: 'column', alignItems: 'center', gap: '8px' });
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'btn btn-default btn-xs';
                btn.style.height = '24px';
                btn.appendChild(document.createElement('i'));
                // The title, turned 90 degrees counter-clockwise, under the button
                const label = document.createElement('h4');
                label.textContent = 'Persons';
                Object.assign(label.style, { margin: '0', writingMode: 'vertical-rl', transform: 'rotate(180deg)', fontWeight: 'bold',
                    whiteSpace: 'nowrap', overflow: 'hidden', cursor: 'pointer', userSelect: 'none' });
                const toggle = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    GM_setValue(PERSONS_COLLAPSED_KEY, GM_getValue(PERSONS_COLLAPSED_KEY, false) !== true);
                    addPersonsToggle();
                };
                btn.addEventListener('click', toggle);
                label.addEventListener('click', toggle);
                box.append(btn, label);
                persons.before(box);
            }
            applyPersonsCollapsed(persons, rules, box);
        });
    }


    // =====================================================================
    // All grids: resizable columns
    // =====================================================================

    // Every AG Grid table in HelloID, on any page or tab
    const AG_GRIDS = 'ag-grid-angular';

    const isGridApi = (a) => a && typeof a.getColumnDefs === 'function';

    // Grid API reachable from an AG Grid object, if any. Where exactly it
    // lives depends on the AG Grid version, so try the known places.
    function gridApiFrom(o) {
        if (!o || typeof o !== 'object') return null;
        let fromBean;
        try { fromBean = o.getBean?.('gridApi') ?? o.context?.getBean?.('gridApi'); } catch { /* no such bean */ }
        const candidates = [
            o,
            o.api,
            o.gridApi,
            o.beans?.gridApi,                       // v32+
            o.gos?.api,                             // v31
            o.gridOptionsService?.api,              // v29-v30
            o.gridOptionsWrapper?.gridOptions?.api, // older
            o.gridOptions?.api,
            fromBean,
        ];
        return candidates.find(isGridApi) ?? null;
    }

    // The object for the order and widths of columns, the same way: since
    // v31 the grid API itself, before that a column API (or its model)
    const isColumnApi = (a) => a && typeof a.getAllDisplayedColumns === 'function' &&
        ['moveColumns', 'applyColumnState'].some(name => typeof a[name] === 'function');
    function columnApiFrom(o) {
        if (!o || typeof o !== 'object') return null;
        const bean = (name) => {
            try { return o.getBean?.(name) ?? o.context?.getBean?.(name); } catch { return null; /* no such bean */ }
        };
        const candidates = [
            o,
            o.columnApi,
            o.api,
            o.gridApi,
            o.beans?.columnApi,
            o.gos?.columnApi,
            o.gridOptionsService?.columnApi,
            o.gridOptionsWrapper?.gridOptions?.columnApi,
            o.gridOptions?.columnApi,
            bean('columnApi'),
            o.columnModel,
            o.columnController,
        ];
        return candidates.find(isColumnApi) ?? null;
    }

    // AG Grid stores its objects on DOM elements under keys like
    // "__ag_grid_instance" and "__AG_<random>" (the latter holds e.g. the
    // header cell component). Search those, one level deep.
    function findOnGrid(gridEl, from) {
        const els = [gridEl, ...gridEl.querySelectorAll('.ag-root-wrapper, .ag-header-cell')];
        for (const el of els) {
            for (const key of Object.keys(el)) {
                if (!/^__ag/i.test(key)) continue;
                const value = el[key];
                const found = from(value) ??
                    (value && typeof value === 'object'
                        ? Object.values(value).map(from).find(Boolean)
                        : null);
                if (found) return found;
            }
        }
        return null;
    }
    const findGridApi = (gridEl) => findOnGrid(gridEl, gridApiFrom);
    const findColumnApi = (gridEl, api) => columnApiFrom(api) ?? findOnGrid(gridEl, columnApiFrom);

    // Minimum widths we need for some columns (room for our buttons), per
    // grid API: { colId: px }. Set through the column definitions, so the
    // grid keeps them, also when it fits the columns to its width again.
    const minColumnWidths = new WeakMap();
    // Maximum widths, the same way (an upper limit that stays while the
    // other limits are dropped, see withResizable)
    const maxColumnWidths = new WeakMap();

    const columnKey = (d) => d.colId ?? d.field;

    function needsResizable(defs, mins = {}, maxs = {}) {
        return defs.some(d => d.children
            ? needsResizable(d.children, mins, maxs)
            : d.resizable !== true || d.maxWidth !== maxs[columnKey(d)] ||
              d.minWidth !== mins[columnKey(d)] ||
              (mins[columnKey(d)] != null && (d.width ?? 0) < mins[columnKey(d)]));
    }

    // Some columns are fixed-width (minWidth === maxWidth), which blocks
    // resizing even with resizable: true. Drop both limits; each column
    // keeps its current width as starting point. Only our own minimum
    // widths stay.
    function withResizable(defs, mins = {}, maxs = {}) {
        return defs.map(d => {
            if (d.children) return { ...d, children: withResizable(d.children, mins, maxs) };
            const min = mins[columnKey(d)];
            return {
                ...d,
                resizable: true,
                minWidth: min,
                maxWidth: maxs[columnKey(d)],
                ...(min != null && (d.width ?? 0) < min ? { width: min } : {}),
            };
        });
    }

    function setMaxColumnWidth(api, colId, px) {
        const maxs = maxColumnWidths.get(api) ?? {};
        if (maxs[colId] === px) return;
        maxs[colId] = px;
        maxColumnWidths.set(api, maxs);
        applyResizable(api);
    }

    // Business rules > Rules: columns that don't need more room than this
    // (px), by column ID; the rest of the grid gets what they leave
    const RULES_MAX_WIDTHS = { configuredEntitlementCount: 125, personInRuleLastEvaluationCount: 125, '0': 125, '1': 135 };

    function limitRulesColumns() {
        if (!onRulesTab()) return;
        document.querySelectorAll('helloid-rules-grid ag-grid-angular').forEach(gridEl => {
            const api = findGridApi(gridEl);
            if (!api?.getColumnDefs()) return;
            Object.entries(RULES_MAX_WIDTHS).forEach(([id, px]) => setMaxColumnWidth(api, id, px));
        });
    }

    function setMinColumnWidth(api, colId, px) {
        const mins = minColumnWidths.get(api) ?? {};
        if (mins[colId] >= px) return;
        mins[colId] = px;
        minColumnWidths.set(api, mins);
        applyResizable(api);
    }

    // Column widths (px) for grids whose own widths don't fit their
    // content, by page and header text. The columns start at these widths
    // and keep them when the grid fits its columns to its width; the
    // "fill" column, if any, takes the space that's left (at least
    // fillMin). requires: only grids that have a column with this header.
    const PAGE_COLUMN_WIDTHS = [
        {
            route: NOTIFICATIONS_ROUTE,
            fill: 'Name',
            fillMin: 250,
            widths: {
                'System': 370,
                'Event': 270,
                'Notification System': 180,
                'Enabled': 95,
                'Last changed on': 160,
            },
        },
        {
            route: PERSON_RULES_ROUTE,
            requires: PERSON_RULES_GRID,
            widths: {
                'Name': 250,
                'Entitlements': 210,
            },
        },
    ];

    const pageWidthGrids = new WeakSet(); // grids that have their widths

    function applyPageColumnWidths() {
        PAGE_COLUMN_WIDTHS.filter(c => location.hash.includes(c.route)).forEach(({ widths, fill, fillMin, requires }) => {
            const byHeader = Object.fromEntries(
                Object.entries(widths).map(([header, px]) => [header.toLowerCase(), px]));
            document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
                if (pageWidthGrids.has(gridEl) || !hasHeader(gridEl, requires)) return;
                const headers = [...gridEl.querySelectorAll('.ag-header-cell')];
                const api = headers.length && findGridApi(gridEl);
                if (!api) return; // grid not ready yet; the observer will retry
                pageWidthGrids.add(gridEl);

                // Per column ID: what to change in its definition
                const props = {};
                let fillId;
                headers.forEach(h => {
                    const text = h.textContent.trim().toLowerCase();
                    const id = h.getAttribute('col-id');
                    if (fill && text === fill.toLowerCase()) {
                        fillId = id;
                        props[id] = { flex: 1 };
                    } else if (byHeader[text]) {
                        props[id] = { width: byHeader[text], flex: undefined, suppressSizeToFit: true };
                    }
                });
                setColumnProps(api, props);
                if (fillId != null) setMinColumnWidth(api, fillId, fillMin);
            });
        });
    }

    function setColumnProps(api, props) {
        const merge = (defs) => defs.map(d => d.children
            ? { ...d, children: merge(d.children) }
            : { ...d, ...props[columnKey(d)] });
        const defs = api.getColumnDefs();
        if (defs) setColumnDefs(api, merge(defs));
    }

    // Set while we update the columns, so the resulting newColumnsLoaded
    // event doesn't trigger another update (endless loop if the grid puts
    // a default minWidth back).
    let applyingResizable = false;

    function applyResizable(api) {
        if (applyingResizable) return;
        const defs = api.getColumnDefs();
        const mins = minColumnWidths.get(api);
        const maxs = maxColumnWidths.get(api);
        if (!defs || !needsResizable(defs, mins, maxs)) return;
        setColumnDefs(api, withResizable(defs, mins, maxs));
    }

    function setColumnDefs(api, newDefs) {
        applyingResizable = true;
        try {
            if (typeof api.setGridOption === 'function') {
                api.setGridOption('columnDefs', newDefs); // v31+
            } else {
                api.setColumnDefs(newDefs);
            }
        } finally {
            applyingResizable = false;
        }
    }

    const STYLE_ID = 'tm-helloid-ux-styles';

    // Line on the right edge of each header cell, where the resize handle
    // is. An inset shadow instead of a border, so the cell size doesn't change.
    const HEADER_SEPARATOR = 'inset -1px 0 0 #f0f0f0';

    const STYLES = `
        ${AG_GRIDS} .ag-header-cell {
            box-shadow: ${HEADER_SEPARATOR};
        }

        /* Target systems list view: full width, only as tall as its content
           (in a flex row, setupSystemList() also gives it a row of its own) */
        .${SYSTEM_LIST_CLASS} {
            width: 100%;
            flex: 0 0 auto;
        }
        .tm-system-toolbar {
            display: flex;
            align-items: center;
            gap: 10px;
            margin-bottom: 10px;
        }
        .tm-system-toolbar .tm-view-toggle { margin-left: auto; }
        /* Two classes, so it wins over HelloID's own .card width */
        .${SYSTEM_LIST_CLASS} .tm-system-table-card {
            width: 100%;
            box-sizing: border-box;
            padding: 0;
            margin-bottom: 10px;
        }
        /* Scrolls both ways; the height is set by fitListHeight() */
        .tm-system-scroller { overflow: auto; }
        .${SYSTEM_LIST_CLASS} table {
            table-layout: fixed;
            width: 100%;
            margin-bottom: 0;
        }
        /* Positioning context for the pinned buttons */
        .${SYSTEM_LIST_CLASS} td { position: relative; }
        .${SYSTEM_LIST_CLASS} th,
        .${SYSTEM_LIST_CLASS} td {
            vertical-align: middle !important;
            text-align: left;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
        /* Narrow number/icon columns: centered, little side padding, and
           no "..." (a short number never needs it) */
        .${SYSTEM_LIST_CLASS} th.tm-center,
        .${SYSTEM_LIST_CLASS} td.tm-center {
            text-align: center !important;
            padding-left: 2px !important;
            padding-right: 2px !important;
            text-overflow: clip;
        }
        /* Header stays visible while scrolling. Sticky is also the
           positioning context for the resize handles. The bottom line is
           a shadow too: a table border would scroll away with the rows. */
        .${SYSTEM_LIST_CLASS} th {
            position: sticky;
            top: 0;
            z-index: 2;
            color: #000 !important; /* HelloID's table headers are grey */
            background-color: #fff;
            box-shadow: ${HEADER_SEPARATOR}, inset 0 -2px 0 #ddd;
        }
        .${RESIZE_HANDLE_CLASS} {
            position: absolute;
            top: 0;
            right: 0;
            width: 6px;
            height: 100%;
            cursor: col-resize;
            z-index: 1;
        }
        .${SYSTEM_LIST_CLASS} .tm-system-icon {
            width: 20px !important;
            height: 20px !important;
            object-fit: contain;
            vertical-align: middle;
            margin-right: 6px;
        }
        .${SYSTEM_LIST_CLASS} .tm-system-extras {
            display: inline-flex;
            vertical-align: middle;
            margin-left: 6px;
        }
        /* Entitlements > History: the two moments in HelloID's filter card */
        .${HISTORY_RANGE_CLASS} {
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            gap: 6px;
            padding: 0 10px;
        }
        .${HISTORY_RANGE_CLASS} label {
            display: flex;
            flex-direction: column;
            margin: 0;
            font-weight: normal;
        }
        .${HISTORY_RANGE_CLASS} .card-header { font-weight: bold; }
        .${HISTORY_RANGE_CLASS} input { width: 200px; }

        .tm-progress { display: flex; align-items: center; gap: 6px; }
        .tm-progress .progress { flex: 1; height: 10px; margin: 0; }

        /* Our own dialog (see showDialog) */
        .${DIALOG_CLASS} {
            width: min(800px, 92vw);
            max-height: 85vh;
            padding: 20px;
            border: none;
            border-radius: 6px;
            box-shadow: 0 10px 40px rgba(0, 0, 0, .3);
            color: inherit;
        }
        .${DIALOG_CLASS}[open] { display: flex; flex-direction: column; gap: 15px; }
        .${DIALOG_CLASS}::backdrop { background: rgba(0, 0, 0, .4); }
        .${DIALOG_CLASS} h5 { margin: 0; }
        /* The message: scrolls, wraps, and can be selected */
        .${DIALOG_CLASS} pre {
            flex: 1;
            min-height: 0;
            overflow: auto;
            margin: 0;
            padding: 0;
            border: none;
            background: none;
            font: inherit;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
            user-select: text;
        }
        /* Errors in the message (see error); warnings are only bold */
        .${DIALOG_CLASS} .tm-error { color: #c9302c; }
        /* Content of its own instead of a message (see showDialog) */
        .tm-dialog-content { flex: 1; min-height: 0; overflow: auto; }
        .tm-dialog-content ul { padding-left: 20px; }
        .tm-dialog-content li { margin: 6px 0; }
        .tm-dialog-footer { display: flex; gap: 8px; }

        /* Target system from GitHub: like HelloID's "Create System" for
           source systems (see showGithubPicker) */
        .${DIALOG_CLASS}.tm-github { width: min(1500px, 95vw); height: min(900px, 90vh); max-height: none; }
        .tm-github-header { display: flex; align-items: center; justify-content: space-between; }
        .tm-github-body { flex: 1; min-height: 0; display: flex; gap: 20px; }
        .tm-github-list { flex: 0 0 25%; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
        .tm-github-search { display: flex; gap: 6px; }
        .tm-github-repos { flex: 1; min-height: 0; overflow: auto; border-top: 1px solid #e5e5e5; }
        .tm-github-repo {
            display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 6px;
            border: none; border-bottom: 1px solid #e5e5e5; background: none; text-align: left;
        }
        .tm-github-repo:hover { background: #f5f5f5; }
        .tm-github-repo.active { background: #e8f0fe; }
        .tm-github-repo img { width: 32px; height: 32px; object-fit: contain; flex: none; }
        .tm-github-repo-text { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
        .tm-github-repo-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .tm-github-badges { display: flex; flex-wrap: wrap; gap: 3px; }
        .tm-github .badge { font-weight: normal; }
        .tm-github-badges .badge { max-width: 120px; overflow: hidden; text-overflow: ellipsis; }
        .tm-github-detail { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
        .tm-github-message { margin: auto; text-align: center; }
        .tm-github-info { display: flex; align-items: center; gap: 12px; }
        .tm-github-icon { width: 48px; height: 48px; object-fit: contain; }
        .tm-github-title { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; }
        .tm-github-files { display: grid; grid-auto-flow: column; grid-template-rows: repeat(3, auto); gap: 2px 24px; }
        .tm-github-file { white-space: nowrap; }
        .tm-github-file i { width: 15px; }
        .tm-github-readme { flex: 1; min-height: 0; width: 100%; border: 1px solid #e5e5e5; border-radius: 4px; }
        .tm-github-setup { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 10px; }
        .tm-github-setup > label, .tm-github-setup > div > label:not(.tm-github-check) { margin: 6px 0 0; font-weight: bold; }
        .tm-github-check { display: block; font-weight: normal; margin: 2px 0; }
        .tm-github-table { margin: 0; }
        .tm-github-table td:first-child { width: 180px; }
        .tm-github-setup ul { margin: 4px 0 8px; padding-left: 20px; }
        .tm-github-table td { vertical-align: middle; }
        .tm-github-table select { max-width: 520px; }
        .tm-github-sets { display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
        .tm-github-set { width: 100%; padding: 6px 8px; border: 1px solid #e5e5e5; border-radius: 4px; }
        .tm-github-set-off { opacity: .6; }
        .tm-github-set-head { display: flex; align-items: center; gap: 8px; }
        .tm-github-set-head input[type="text"] { flex: 1; }
        .tm-github-set-head select { flex: 0 0 auto; width: auto; }
        .tm-github-set .tm-github-table { margin-top: 6px; }
        .tm-github .tm-github-new { margin-left: 6px; background: #f0ad4e; color: #fff; }
        .tm-github-status { margin-right: auto; align-self: center; }
        /* Copy: the color of the main button, lighter */
        .tm-dialog-copy { opacity: .55; }
        .tm-dialog-copy:hover, .tm-dialog-copy:focus { opacity: .8; }

        /* Import: what to import (see chooseImport) */
        .tm-choose-group { display: flex; flex-direction: column; gap: 2px; margin: 10px 0; }
        .tm-choose-item { display: block; margin: 0; font-weight: normal; }
        .tm-choose-name { display: flex; flex-direction: column; gap: 4px; margin: 10px 0; }
        .tm-choose-problem { margin-right: auto; align-self: center; }
        .tm-decision { margin: 4px 0 8px 12px; }
        .tm-decision > div { white-space: pre-line; }
        .tm-decision pre { margin: 2px 0 4px; font-size: 90%; }

        /* Password fields: the eye button (see addRevealButtons) */
        .tm-reveal-password {
            position: absolute;
            z-index: 2;
            width: 24px;
            height: 24px;
            padding: 0;
            border: none;
            background: none;
            color: #888;
            line-height: 24px;
            cursor: pointer;
        }
        .tm-reveal-password:hover { color: #333; }

        /* Filter panels show all items now (see the slice patch), so the
           "Maximum of 50 entries shown" warning no longer applies. */
        helloid-filter-panels i.fa-warning[title^="Maximum of ${FILTER_PANEL_LIMIT} entries"] {
            display: none;
        }
    `;

    function addStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = STYLES;
        (document.head ?? document.documentElement).appendChild(style);
    }

    const resizableGrids = new WeakSet();

    function makeGridsResizable() {
        document.querySelectorAll(AG_GRIDS).forEach(gridEl => {
            if (resizableGrids.has(gridEl)) return;

            const api = findGridApi(gridEl);
            if (!api) return; // grid not ready yet; the observer will retry

            resizableGrids.add(gridEl);
            applyResizable(api);
            // If the page sets new columns later, make those resizable too
            api.addEventListener?.('newColumnsLoaded', () => applyResizable(api));
        });
    }

    // =====================================================================
    // Service Automation: "Last used" and "Last requested" columns
    // =====================================================================
    // A column in the list of delegated forms (the last submission of each
    // form) and in the list of products (the last request of each). The
    // dates come from HelloID's activity and request history, read in full
    // from its Service Automation API server, whose address the portal
    // gives. Read only. When it can't be read, the cells stay empty and
    // their tooltip says why.

    const USAGE_PAGE_SIZE = 1000;
    const USAGE_MAX_PAGES = 200;
    const USAGE_MAX_AGE_MS = 5 * 60 * 1000;
    const USAGE_WIDTH = 170;
    const USAGE_MIN_WIDTH = 120;
    const USAGE_SHRINK_TO = 100; // other columns don't get narrower than this
    // The place and width of the column are set when it is added, and
    // checked after these times (ms), as the page may size its columns later
    const USAGE_CHECKS = [200, 1000, 3000];
    // HelloID may hide the column when it sets up its grid (a state that
    // doesn't know it). Within this time (ms) it is shown again, and no
    // more often than this per time the column is added.
    const USAGE_SHOW_MS = 15000;
    const USAGE_MAX_SHOWS = 5;
    const USAGE_TOKEN_MAX_AGE_MS = 5 * 60 * 1000; // a token is valid for 10 minutes
    const USAGE_MAX_ADDS = 10; // per grid: no endless loop if it keeps dropping the column

    //   page:    the address (only the list itself)
    //   fields:  columns the list has, so another grid is left alone
    //   module:  whose API server the portal is asked for
    //   queries: what is read; the rows of all of them count together
    const USAGE_COLUMNS = [
        {
            colId: 'tm-last-used',
            page: new RegExp('^/admin/delegatedforms/?$', 'i'),
            fields: ['name', 'isEnabled'],
            rowId: (row) => row.id,
            header: 'Last used',
            none: 'No activity found',
            title: 'The last time this form was submitted. Opening a form does not count.',
            module: 'activity',
            path: '/service/activity/api/activities/delegated-forms',
            queries: [{ 'filters.SubmissionStates[0]': 'Submitted' }],
            latest: latestSubmissions,
        },
        {
            colId: 'tm-last-requested',
            page: new RegExp('^/admin/selfservice/products/?$', 'i'),
            fields: ['name', 'description'],
            rowId: (row) => row.selfServiceProductGuid,
            header: 'Last requested',
            none: 'No requests found',
            title: 'The last time this product was requested, whatever became of the request ' +
                   '(denied, withdrawn and recertification included).',
            module: 'product',
            path: '/service/product/api/requests/history',
            // Whether "false" leaves recertifications out is not known
            queries: [{ onlyrecertification: 'false' }, { onlyrecertification: 'true' }],
            latest: latestRequests,
        },
    ];
    const USAGE_RETENTION = 'Counts only what HelloID still has: older entries may have been removed.';

    // colId -> { time, loading, latest, incomplete, failure, warned, api }
    const usageStates = new Map();

    const usageKey = (guid) => (typeof guid === 'string' ? guid.toLowerCase() : '');

    // Keeps the latest time per ID (UTC, also without a time zone in it)
    function keepLatest(latest, guid, time) {
        const key = usageKey(guid);
        if (!key || typeof time !== 'string') return;
        const ms = Date.parse(/(z|[+-]\d\d:?\d\d)$/i.test(time) ? time : `${time}Z`);
        if (!Number.isNaN(ms) && !(latest.get(key) >= ms)) latest.set(key, ms);
    }

    // Activities: the form and the time are in their events, and an
    // activity without a submission is only an opened form
    function latestSubmissions(activities, latest = new Map()) {
        activities.forEach(activity => {
            if (!Array.isArray(activity?.events)) return;
            activity.events
                .filter(e => e?.activityType === 'DelegatedFormSubmitted')
                .forEach(e => keepLatest(latest, e.delegatedFormId, e.addedAtUtc));
        });
        return latest;
    }

    function latestRequests(requests, latest = new Map()) {
        requests.forEach(r => keepLatest(latest, r?.selfServiceProductGUID, r?.requestedTime));
        return latest;
    }

    // Errors of ours: their message has no data in it, so it can be shown
    const usageError = (message) => Object.assign(new Error(message), { usage: true });

    async function usageJson(response, what) {
        if (!response.ok) throw usageError(`HelloID answered ${response.status} for ${what}`);
        try {
            return await response.json();
        } catch {
            throw usageError(`HelloID's answer for ${what} could not be read`);
        }
    }

    async function fetchFromPortal(path, what, accept = 'application/json, text/plain, */*') {
        const response = await origFetch.call(pageWindow, location.origin + path, {
            cache: 'no-store',
            headers: { Accept: accept },
            credentials: 'same-origin',
        });
        if (new URL(response.url).origin !== location.origin) throw usageError(`HelloID sent us elsewhere for ${what}`);
        return response;
    }

    // Where the portal says the API server of a module is. (The double
    // slash is how HelloID asks for it too.)
    async function serviceOrigin(module) {
        const what = 'the address of its API server';
        const answer = await usageJson(await fetchFromPortal(`//api/v3/sa/url/${module}`, what), what);
        let url = null;
        try { url = typeof answer === 'string' ? new URL(answer) : null; } catch { /* not an address */ }
        if (url?.protocol !== 'https:') throw usageError('HelloID did not give a secure address of its API server');
        return url.origin;
    }

    // The token the admin pages use for that API server. Only kept while a
    // column loads, and only sent to the address the portal gave.
    async function signedToken() {
        const what = 'the token of its API server';
        const token = await usageJson(
            await fetchFromPortal('/server/v2/security/token/signed', what, 'application/json'), what);
        if (typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
            throw usageError(`HelloID's answer for ${what} is not as expected`);
        }
        return token;
    }

    // A request with the token. It is renewed while there is much to do,
    // and once (per load; or per what "once" is) when it is refused.
    async function fetchWithToken(session, path, { headers = {}, ...init } = {}, once = session) {
        for (;;) {
            if (!session.token || Date.now() - session.tokenTime > USAGE_TOKEN_MAX_AGE_MS) {
                session.token = await signedToken();
                session.tokenTime = Date.now();
            }
            const response = await origFetch.call(pageWindow, session.origin + path, {
                ...init,
                cache: 'no-store',
                headers: { Accept: 'application/json, text/plain, */*', ...headers, Authorization: `Bearer ${session.token}` },
                credentials: 'omit',
                redirect: 'error', // the token goes nowhere else
            });
            if (response.status === 401 && !once.retried) {
                once.retried = true;
                session.token = null;
                continue;
            }
            return response;
        }
    }

    // One page of the history
    async function fetchUsagePage(session, path) {
        const answer = await usageJson(await fetchWithToken(session, path), 'the history');
        const data = answer?.Data;
        if (answer?.Success === false || !Array.isArray(data?.data) || typeof data.total !== 'number') {
            throw usageError("HelloID's answer for the history is not as expected");
        }
        return data;
    }

    // Reads everything. incomplete: there was more than could be read.
    async function fetchUsage(column) {
        const session = { origin: await serviceOrigin(column.module), token: null, tokenTime: 0, retried: false };
        const latest = new Map();
        let incomplete = false;
        for (const query of column.queries) {
            let read = 0;
            let total = Infinity;
            for (let page = 0; page < USAGE_MAX_PAGES && read < total; page++) {
                const params = new URLSearchParams({
                    language: 'EN', skip: read, take: USAGE_PAGE_SIZE, search: '', searchFields: '', ...query,
                });
                const data = await fetchUsagePage(session, `${column.path}?${params}`);
                total = data.total;
                if (!data.data.length) break;
                column.latest(data.data, latest);
                read += data.data.length; // also when HelloID gives fewer than asked for
            }
            if (read < total) incomplete = true;
        }
        return { latest, incomplete };
    }

    // Reads the dates, unless they were read (or failed) recently
    async function loadUsage(column, state) {
        if (state.loading || (state.time != null && Date.now() - state.time < USAGE_MAX_AGE_MS)) return;
        state.loading = true;
        try {
            Object.assign(state, await fetchUsage(column), { failure: null });
        } catch (e) {
            const reason = e?.usage ? e.message : 'the request failed';
            Object.assign(state, { latest: null, incomplete: false, failure: reason });
            if (!state.warned) {
                state.warned = true;
                console.warn(`[HelloID UX] Column "${column.header}" could not be filled: ${reason}`);
            }
        } finally {
            state.time = Date.now();
            state.loading = false;
        }
        try {
            state.api?.refreshCells?.({ columns: [column.colId], force: true });
        } catch { /* the grid is gone */ }
    }

    // Text and tooltip of a cell
    function usageCell(column, state, row) {
        const key = usageKey(row && column.rowId(row));
        if (!key) return { text: '', title: '' };
        const explained = `${column.title}\n${USAGE_RETENTION}`;
        if (state.failure) return { text: '', title: `Could not be read: ${state.failure}.` };
        if (!state.latest) return { text: '', title: 'Loading...' };
        const part = state.incomplete ? '\nThe history could not be read in full, so there may be a later one.' : '';
        const time = state.latest.get(key);
        if (time != null) {
            const text = new Date(time).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
            return { text, title: `${explained}${part}` };
        }
        // Nothing in only a part of the history says nothing
        return { text: state.incomplete ? '' : column.none, title: `${explained}${part}` };
    }

    function usageColumnDef(column, state, hide = false) {
        return {
            colId: column.colId,
            headerName: column.header,
            headerTooltip: `${column.title}\n${USAGE_RETENTION}`,
            width: USAGE_WIDTH,
            minWidth: USAGE_MIN_WIDTH,
            flex: null, // also when the grid's defaults have one
            hide,
            suppressSizeToFit: true,
            sortable: false,
            resizable: true,
            // Not from the grid's defaults: it accepts only one of the two
            cellRendererFramework: null,
            // So the cell is drawn again when its row arrives or changes
            valueGetter: (p) => usageKey(p.data && column.rowId(p.data)),
            cellRenderer: (p) => {
                const { text, title } = usageCell(column, state, p.data);
                const span = document.createElement('span');
                span.textContent = text;
                span.title = title;
                return span;
            },
        };
    }

    const usageAdds = new WeakMap(); // grid API -> times the column was added

    const columnIdOf = (c) => c.getColId();

    // Moves the column to its place (a grid that has columns already puts
    // a new one last, wherever it is in the definitions): before the last
    // column if that is the one with the buttons (no field), else last
    function placeUsageColumn(columns, colId) {
        const shown = columns.getAllDisplayedColumns();
        const own = shown.find(c => columnIdOf(c) === colId);
        const last = shown.filter(c => c !== own).at(-1);
        if (!own || !last) return;
        const before = last.getColDef().field ? null : last;
        if (before ? shown.indexOf(own) === shown.indexOf(before) - 1 : shown.at(-1) === own) return;
        // Among all columns, also the hidden ones
        const all = (columns.getAllGridColumns?.() ?? shown).map(columnIdOf).filter(id => id !== colId);
        const at = before ? all.indexOf(columnIdOf(before)) : all.length;
        if (at < 0) return;
        if (columns.moveColumns) {
            columns.moveColumns([colId], at);
        } else {
            columns.applyColumnState({
                state: [...all.slice(0, at), colId, ...all.slice(at)].map(id => ({ colId: id })), applyOrder: true,
            });
        }
    }

    function setColumnWidth(columns, colId, width) {
        if (columns.setColumnWidth) columns.setColumnWidth(colId, width);
        else columns.setColumnWidths?.([{ key: colId, newWidth: width }], false, true, 'api');
    }

    // Makes the columns fit in the width of the grid: lets the grid do it,
    // or else (or when that isn't enough) narrows the widest columns that
    // show a value
    function fitUsageColumn(gridEl, api, columns, colId) {
        const range = api.getHorizontalPixelRange?.();
        const width = gridEl.querySelector('.ag-center-cols-viewport')?.clientWidth || (range ? range.right - range.left : 0);
        if (!(width > 0)) return; // not shown (yet)
        const shown = () => columns.getAllDisplayedColumns().filter(c => !c.getPinned?.());
        const excess = () => shown().reduce((sum, c) => sum + c.getActualWidth(), 0) - width;
        const own = shown().find(c => columnIdOf(c) === colId);
        if (!own) return;
        if (own.getActualWidth() > USAGE_WIDTH) setColumnWidth(columns, colId, USAGE_WIDTH);
        if (excess() > 0) api.sizeColumnsToFit?.();
        const narrowable = shown().filter(c => c.getColDef().field);
        for (let i = 0; i < narrowable.length && excess() > 0; i++) {
            const widest = narrowable.reduce((a, b) => (b.getActualWidth() > a.getActualWidth() ? b : a));
            const to = Math.max(USAGE_SHRINK_TO, Math.floor(widest.getActualWidth() - excess()));
            if (to >= widest.getActualWidth()) return;
            setColumnWidth(columns, columnIdOf(widest), to);
        }
    }

    const usageChecks = new WeakMap(); // grid API -> { moved, resized, timers }

    // A column the page hid (the user: see settleUsageColumn) is shown.
    // Hidden columns are not among the displayed ones.
    const isUsageHidden = (columns, colId) => (columns?.getColumn?.(colId) ??
        columns?.getAllGridColumns?.()?.find(c => columnIdOf(c) === colId))?.isVisible?.() === false;
    function showUsageColumn(columns, colId, checks) {
        if (!checks.mayShow() || !isUsageHidden(columns, colId)) return;
        checks.shows++;
        if (columns.setColumnsVisible) columns.setColumnsVisible([colId], true);
        else if (columns.setColumnVisible) columns.setColumnVisible(colId, true);
        else columns.applyColumnState?.({ state: [{ colId, hide: false }] });
    }

    // Puts the column in its place and in view. Only just after it was
    // added, and never against what the user drags or hides.
    function settleUsageColumn(gridEl, api, colId) {
        let checks = usageChecks.get(api);
        if (!checks) {
            checks = { moved: false, resized: false, hidden: false, timers: [], shows: 0, until: 0, busy: false, waiting: false };
            usageChecks.set(api, checks);
            const byUser = (e) => /^(ui|autosizeColumns$)/i.test(e?.source ?? '');
            api.addEventListener?.('columnMoved', (e) => { if (byUser(e)) checks.moved = true; });
            api.addEventListener?.('columnResized', (e) => { if (byUser(e)) checks.resized = true; });
            api.addEventListener?.('columnVisible', (e) => {
                const list = e?.columns ?? [e?.column].filter(Boolean);
                if (/^(ui|toolPanel|columnMenu|contextMenu)/i.test(e?.source ?? '') && list.some(c => columnIdOf(c) === colId)) {
                    checks.hidden = e.visible === false;
                }
                checks.late();
            });
            // A grid that is set up late: checked again. (Not during a check,
            // so what a check changes doesn't cause another one.)
            // Later, as the grid says what it shows before it says who hid it.
            checks.mayShow = () => !checks.hidden && Date.now() <= checks.until && checks.shows < USAGE_MAX_SHOWS;
            checks.late = () => {
                if (checks.busy || checks.waiting || !checks.mayShow() || !checks.isHidden()) return;
                checks.waiting = true;
                setTimeout(() => {
                    checks.waiting = false;
                    if (checks.mayShow() && checks.isHidden()) checks.check();
                }, 0);
            };
            ['displayedColumnsChanged', 'newColumnsLoaded'].forEach(name => api.addEventListener?.(name, () => checks.late()));
        }
        checks.timers.forEach(clearTimeout);
        checks.shows = 0;
        checks.until = Date.now() + USAGE_SHOW_MS;
        checks.isHidden = () => {
            try {
                return isUsageHidden(findColumnApi(gridEl, api), colId);
            } catch {
                return false; // the grid is gone
            }
        };
        const check = () => {
            if (checks.busy) return;
            checks.busy = true;
            try {
                const columns = findColumnApi(gridEl, api);
                if (!columns) return;
                showUsageColumn(columns, colId, checks);
                if (!checks.moved) placeUsageColumn(columns, colId);
                if (!checks.resized) fitUsageColumn(gridEl, api, columns, colId);
            } catch { /* the grid is gone, or works in another way: it stays as it is */ } finally {
                checks.busy = false;
            }
        };
        checks.check = check;
        checks.timers = USAGE_CHECKS.map(ms => setTimeout(check, ms));
        check();
    }

    function addUsageColumn() {
        const column = USAGE_COLUMNS.find(c => c.page.test(location.pathname));
        if (!column) return;
        if (!usageStates.has(column.colId)) usageStates.set(column.colId, { time: null, latest: null });
        const state = usageStates.get(column.colId);
        try {
            for (const gridEl of document.querySelectorAll(AG_GRIDS)) {
                const api = findGridApi(gridEl);
                const defs = api?.getColumnDefs();
                if (!defs || !column.fields.every(f => defs.some(d => d.field === f))) continue;
                state.api = api;

                if (!defs.some(d => d.colId === column.colId)) {
                    const adds = usageAdds.get(api) ?? 0;
                    if (adds >= USAGE_MAX_ADDS) return;
                    usageAdds.set(api, adds + 1);
                    // Before the last column, if that is the one with the buttons
                    const at = defs.at(-1).field ? defs.length : defs.length - 1;
                    setColumnDefs(api, [...defs.slice(0, at), usageColumnDef(column, state, usageChecks.get(api)?.hidden === true), ...defs.slice(at)]);
                    setMinColumnWidth(api, column.colId, USAGE_MIN_WIDTH);
                    settleUsageColumn(gridEl, api, column.colId);
                }
                loadUsage(column, state);
                return;
            }
        } catch {
            if (state.warned) return;
            state.warned = true;
            console.warn(`[HelloID UX] Column "${column.header}" could not be added`);
        }
    }

    // =====================================================================
    // Notifications: export and import
    // =====================================================================
    // Notification Configurations: an Export button in each row (next to
    // the copy button), and Export all and Import buttons next to
    // HelloID's +. Notification Systems: an Export button on each tile,
    // and an Import button next to the +.
    // The files work like those of target systems. What a file refers to
    // (target systems, notification systems, templates) is in it by ID
    // and by name, so the import finds it again in another environment.
    // The import shows what differs, downloads a backup of what it
    // overwrites, and writes after a confirmation. A new notification
    // starts disabled.

    const NOTIFICATION_SYSTEMS_ROUTE = '/notifications/systems';
    const NOTIFICATION_SYSTEM_PATH = (id) => `${NOTIFICATION_SYSTEMS_PATH}/${encodeURIComponent(id)}`;
    const NOTIFICATION_PATH = (id) => `${NOTIFICATIONS_PATH}/${encodeURIComponent(id)}`;
    const ALL_NOTIFICATIONS_PATH = `${NOTIFICATIONS_PATH}?skip=0&take=${SETTINGS.fetchAllTake}&enabled=false&disabled=false`;
    const NOTIFICATION_ROW_EXPORT_CLASS = 'tm-notification-export';
    const NOTIFICATION_HEADER_CLASS = 'tm-notification-header';
    // What the export adds to a notification, for another environment;
    // left out again on import
    const NOTIFICATION_NAMES = ['systemName', 'notificationSystemName', 'notificationSystemBuiltin', 'notificationTemplateName',
        'customEventName'];

    // The custom events (of the notifications): a notification of a custom
    // event has its ID, which is another one in another environment. The
    // export adds its name, and the import finds it by ID, or else by name.
    const CUSTOM_EVENT_LIST_PATH = `/service/notifications/api/custom-events?take=${SETTINGS.fetchAllTake}`;
    async function readCustomEvents() {
        const answer = await fetchFromGateway(CUSTOM_EVENT_LIST_PATH).catch(e => {
            console.warn('[HelloID UX] Could not read the custom events', e);
            return null;
        });
        return Array.isArray(answer) ? answer : answer?.pageData ?? [];
    }
    const withCustomEventName = (notification, events) => (!notification?.customEventId ? notification : {
        ...notification,
        customEventName: events.find(e => e?.customEventId === notification.customEventId)?.name ?? null,
    });
    // The custom event here for a notification of a file, or undefined
    const customEventHere = (notification, events) => events.find(e => e?.customEventId === notification.customEventId) ??
        (typeof notification.customEventName === 'string'
            ? events.find(e => typeof e?.name === 'string' && e.name.trim() === notification.customEventName.trim()) : undefined);

    const fileSafe = (name) => String(name).replace(/[\\/:*?"<>|]+/g, '_').trim();
    const isoDate = () => new Date().toISOString().slice(0, 10);
    const exportedBy = () => `HelloID UX improvements ${typeof GM_info !== 'undefined' ? GM_info.script.version : ''}`.trim();

    // Values in nested objects, by a dotted key ("text.required"), as
    // HelloID's forms name them
    const getIn = (obj, path) => path.split('.').reduce((o, k) => (isPlainObject(o) ? o[k] : undefined), obj);
    function setIn(obj, path, value) {
        const keys = path.split('.');
        const last = keys.pop();
        const parent = keys.reduce((o, k) => (isPlainObject(o) ? o[k] : undefined), obj);
        if (isPlainObject(parent) && last in parent) parent[last] = value;
    }

    // A variable or the like that says it is a secret ({ name, value,
    // secret: true }, or bit 1 of the options of the admin pages): these
    // values of it are the secret
    const SECRET_PARTS = /^(value|realValue|resolvesTo)$/i;
    const isMarkedSecret = (o) => Object.keys(o).some(key => (/^secret$/i.test(key) && o[key] === true) ||
        (/^options$/i.test(key) && Number.isInteger(o[key]) && (o[key] & 1) === 1));
    const isSecretPart = (o, key) => SECRET_PARTS.test(key) && isMarkedSecret(o);
    const isTextList = (v) => Array.isArray(v) && v.length > 0 && v.every(item => typeof item === 'string');
    // In lists: what defines something has no values, and a script or a
    // label isn't a secret because of its name
    const DEFINITION_NAME = /^(scripts|scriptConfigurationForm|formSchema|fieldGroup|templateOptions)$/i;
    const NOT_A_VALUE = /script|label|title|placeholder/i;

    // Values with their secrets as "***": the password fields of the form
    // (fields), any value whose name says so, and whatever is marked as a
    // secret, also in lists. names: false for what only describes
    // something (forms, mappings, permissions and such): what is in those
    // has names with such a word in them, so only what is marked counts.
    function maskValues(values, fields, { names = true } = {}) {
        if (SETTINGS.exportSecrets || (!isPlainObject(values) && !Array.isArray(values))) return values;
        const copy = structuredClone(values);
        const walk = (o, byName, inList) => {
            if (Array.isArray(o)) {
                o.forEach(item => walk(item, byName, true));
            } else if (isPlainObject(o)) {
                Object.keys(o).forEach(key => {
                    const value = o[key];
                    const named = byName && SECRET_NAME.test(key);
                    const isValue = named && !NOT_A_VALUE.test(key);
                    if (isSecretPart(o, key)) {
                        if (value != null && value !== '') o[key] = EXPORT_MASK;
                    } else if (isValue && isTextList(value)) {
                        o[key] = value.map(() => EXPORT_MASK);
                    } else if (named && (isValue || !inList) && isFilled(value)) {
                        o[key] = EXPORT_MASK;
                    } else {
                        walk(value, byName && !(inList && DEFINITION_NAME.test(key)), inList);
                    }
                });
            }
        };
        walk(copy, names, false);
        (fields ?? []).filter(f => f?.templateOptions?.type === 'password' && f.key)
            .forEach(f => { if (isFilled(getIn(copy, f.key))) setIn(copy, f.key, EXPORT_MASK); });
        return copy;
    }

    // Where a value has "***" in it, also in a text that is JSON; null:
    // nowhere. Not in what only describes a value: there it is a text.
    const TEXT_ONLY = /^(templateOptions|label|title|placeholder|description)$/i;
    function maskedPath(value, path = '') {
        if (value === EXPORT_MASK) return path || '(all of it)';
        if (typeof value === 'string' && value.includes(`"${EXPORT_MASK}"`)) {
            try {
                const parsed = JSON.parse(value);
                return typeof parsed === 'object' ? maskedPath(parsed, path) : null;
            } catch {
                return null;
            }
        }
        const inside = Array.isArray(value) ? value.map((item, i) => [`${path}[${i}]`, item])
            : isPlainObject(value) ? Object.keys(value).filter(key => !TEXT_ONLY.test(key)).map(key => [path ? `${path}.${key}` : key, value[key]])
            : [];
        for (const [where, item] of inside) {
            const found = maskedPath(item, where);
            if (found !== null) return found;
        }
        return null;
    }
    const hasMask = (value) => maskedPath(value) !== null;
    // The last check of everything that is sent to HelloID: what was left
    // out of a file is never written as if it were the value
    function refuseMasked(body, what) {
        const path = body === undefined ? null : maskedPath(body);
        if (path === null) return;
        throw new Error(`Not sent: ${what} would write "${EXPORT_MASK}" (a secret that was left out of the file) as the value of ${path}.`);
    }

    // Which entry of a list here an entry of the file's list is: by GUID,
    // or else by name (if only one has it). Never by its place, and not by
    // a number only: that is another item in another environment.
    const ENTRY_GUID = /^(?!0{8}-)[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
    function entriesHere(list, current) {
        const found = new Map();
        const here = new Set((Array.isArray(current) ? current : []).filter(isPlainObject));
        const take = (entry, match) => {
            if (!match) return;
            found.set(entry, match);
            here.delete(match);
        };
        const ids = (o) => Object.keys(o).filter(key => /^(id|guid|automationVariableGuid)$/i.test(key) && o[key] != null)
            .map(key => String(o[key]).trim().toLowerCase());
        const guids = (o) => ids(o).filter(id => ENTRY_GUID.test(id));
        const shareOne = (a, b) => a.some(id => b.includes(id));
        const entries = list.filter(isPlainObject);
        entries.forEach(entry => {
            const matches = [...here].filter(h => shareOne(guids(h), guids(entry)));
            if (matches.length === 1) take(entry, matches[0]);
        });
        const nameIn = (o) => {
            // (a field of a form has a key instead)
            const key = Object.keys(o).find(k => k.toLowerCase() === 'name' && isFilled(o[k])) ??
                (isPlainObject(o.templateOptions) && isFilled(o.key) ? 'key' : undefined);
            return key ? o[key].trim() : null;
        };
        const named = entries.filter(entry => nameIn(entry) !== null);
        const left = () => named.filter(entry => !found.has(entry));
        left().forEach(entry => take(entry, [...here].find(h => nameIn(h) === nameIn(entry) && shareOne(ids(h), ids(entry)))));
        left().filter((entry, _, all) => all.filter(e => nameIn(e) === nameIn(entry)).length === 1).forEach(entry => {
            const matches = [...here].filter(h => nameIn(h) === nameIn(entry));
            if (matches.length === 1) take(entry, matches[0]);
        });
        return found;
    }

    // Values the file left out ("***"), wherever they are and whatever tool
    // wrote the file, get the value they have here. isNew: what they are
    // for is made new, so they are empty (their names are added to emptied,
    // to tell the user). Otherwise a secret in a list whose entry can't be
    // found here is not emptied: that is an error, so what it is in is not
    // imported. empty: what a missing value is.
    function restoreValues(values, current, { isNew = current === null || current === undefined, emptied = [], empty = '' } = {}) {
        if (!isPlainObject(values) && !Array.isArray(values)) return values;
        const refuse = (label, why) => new Error(`a secret that the file left out ("${EXPORT_MASK}") in the list "${label || 'values'}" ${why}`);
        const lost = 'is of an entry that can\'t be found here by its ID or a unique name; importing it would empty the secret';
        const missing = (label, value) => {
            if (isNew) emptied.push(label);
            return value;
        };
        const restored = (value, here, label) => {
            if (value === EXPORT_MASK) return here ?? missing(label, empty);
            if (Array.isArray(value)) return restoredList(value, here, label);
            if (!isPlainObject(value)) return value;
            return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
                restored(item, isPlainObject(here) && Object.hasOwn(here, key) ? here[key] : undefined, label ? `${label}.${key}` : key)]));
        };
        const restoredList = (list, here, label) => {
            if (list.includes(EXPORT_MASK)) {
                if (!list.every(item => item === EXPORT_MASK)) throw refuse(label, 'is among other values, so which one it is can\'t be told');
                if (Array.isArray(here)) return here;
                if (!isNew) throw refuse(label, 'is not here; importing it would empty the secret');
                return missing(label, []);
            }
            const found = entriesHere(list, here);
            return list.map(item => {
                if (!hasMask(item)) return item;
                const match = found.get(item);
                if (!match && !isNew) throw refuse(label, lost);
                return restored(item, match, label);
            });
        };
        return restored(structuredClone(values), current, '');
    }

    // For what is made new: which of these values the file has no secret for
    function secretsNote(list) {
        const emptied = [];
        list.forEach(values => restoreValues(values, null, { isNew: true, emptied }));
        return emptied.length ? emptiedNote(emptied) : '';
    }
    const emptiedNote = (emptied) => `empty, as the file has no secrets: ${[...new Set(emptied)].join(', ')}`;

    // A notification system with the secrets of its configuration as "***"
    function maskNotificationSystem(system) {
        const config = system?.systemConfiguration;
        if (SETTINGS.exportSecrets || !isPlainObject(config)) return system;
        return { ...system, systemConfiguration: { ...config, data: maskValues(config.data, config.fields) } };
    }

    // The key HelloID gives a target system in a notification's data
    // references: its name, with only the letters and digits
    const dataReferenceKey = (name) => String(name).replace(/[^A-Za-z0-9]/g, '');

    // By ID, or else (another environment) by name
    const byIdOrName = (items, id, name) => items.find(i => i?.systemId === id) ??
        (typeof name === 'string' ? items.find(i => i?.displayName?.trim() === name.trim()) : undefined);

    // A JSON file, with a save dialog where the browser has one (it has to
    // open right at the click, so before collecting), and the progress in
    // a card. Like exportSystem, for the other exports.
    async function saveJsonExport(title, fileName, steps, collect, notice = () => '') {
        let handle = null;
        if (typeof pageWindow.showSaveFilePicker === 'function') {
            try {
                handle = await pageWindow.showSaveFilePicker({
                    suggestedName: fileName,
                    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
                });
            } catch (e) {
                if (e?.name === 'AbortError') return false; // cancelled
                throw e;
            }
        }
        const all = [...steps, { key: 'save', label: 'Save the file' }];
        const progress = showProgress(title, all.map(step => step.label));
        const report = (key, state, detail) => progress.set(all.findIndex(step => step.key === key), state, detail);
        let data;
        try {
            data = await collect(report);
            const json = JSON.stringify(data, null, 2);
            report('save', 'busy');
            if (handle) {
                const writable = await handle.createWritable();
                await writable.write(json);
                await writable.close();
            } else {
                downloadFile(json, fileName);
            }
            report('save', 'done');
        } catch (e) {
            console.warn('[HelloID UX] Export failed', e);
            progress.failBusy();
            await progress.finish(error(`Export failed: ${e?.message ?? e}`));
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        const text = notice(data);
        if (text) await progress.finish(`Export finished.\n\n${text}`);
        else progress.close();
        return true;
    }

    // A small button that runs a job: a spinner while it runs, then a
    // check or a cross; an error is shown in a dialog
    function createActionButton(iconClass, title, run, className = 'btn btn-default btn-xs') {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = className;
        btn.title = title;
        const icon = document.createElement('i');
        icon.className = iconClass;
        btn.appendChild(icon);
        ['mousedown', 'dblclick'].forEach(type => btn.addEventListener(type, (e) => e.stopPropagation()));
        btn.addEventListener('click', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (btn.disabled) return;
            btn.disabled = true;
            icon.className = 'fa-solid fa-spinner fa-spin';
            let result = iconClass;
            try {
                if (await run()) result = 'fa-solid fa-check';
            } catch (err) {
                result = 'fa-solid fa-xmark';
                if (!err?.shown) {
                    console.warn(`[HelloID UX] ${title} failed`, err);
                    await showDialog(`${title}: failed`, error(String(err?.message ?? err)));
                }
            }
            icon.className = result;
            icon.style.color = result === 'fa-solid fa-check' ? '#28a745' : '';
            btn.disabled = false;
            setTimeout(() => {
                icon.className = iconClass;
                icon.style.color = '';
                btn.tmRefresh?.(); // (a button that depends on its row: disabled again if need be)
            }, SETTINGS.copyFeedbackMs);
        });
        return btn;
    }

    // --- Notification configurations: export ---
    // identifiers: the notifications to export; null for all of them
    async function collectNotificationsExport(identifiers, report = () => {}) {
        report('lists', 'busy');
        const [senders, targets, ids] = await Promise.all([
            fetchFromGateway(NOTIFICATION_SYSTEMS_PATH),
            fetchSystems(),
            identifiers ?? fetchFromGateway(ALL_NOTIFICATIONS_PATH).then(list => (list.pageData ?? []).map(n => n.identifier)),
        ]);
        report('lists', 'done');

        report('notifications', 'busy', `0/${ids.length}`);
        const read = [];
        for (let i = 0; i < ids.length; i += USED_BY_BATCH) {
            read.push(...await Promise.all(ids.slice(i, i + USED_BY_BATCH).map(id => fetchFromGateway(NOTIFICATION_PATH(id)))));
            report('notifications', 'busy', `${read.length}/${ids.length}`);
        }
        const events = read.some(n => n?.customEventId) ? await readCustomEvents() : [];
        // The templates of the notification systems they use: for the
        // names of the templates, and their password fields
        const details = new Map(await Promise.all([...new Set(read.map(n => n.notificationSystemId).filter(Boolean))]
            .map(async id => [id, await fetchFromGateway(NOTIFICATION_SYSTEM_PATH(id)).catch(() => null)])));
        report('notifications', 'done');

        const notifications = read.map(n => {
            const sender = senders.find(s => s.systemId === n.notificationSystemId);
            const template = (details.get(n.notificationSystemId)?.notificationTemplates ?? [])
                .find(t => t.templateId === n.notificationTemplateId);
            return {
                ...withCustomEventName(n, events),
                notificationTemplateData: maskValues(n.notificationTemplateData, template?.fields),
                dataReferences: (n.dataReferences ?? []).map(r => ({
                    ...r, displayName: targets.find(s => s.systemId === r.systemId)?.displayName ?? null,
                })),
                systemName: targets.find(s => s.systemId === n.systemId)?.displayName ?? null,
                notificationSystemName: sender?.displayName ?? null,
                notificationSystemBuiltin: sender?.isBuiltin === true,
                notificationTemplateName: template?.displayName ?? null,
            };
        }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        return {
            exportedAt: new Date().toISOString(),
            exportedFrom: location.origin,
            exportedBy: exportedBy(),
            contents: 'notifications',
            secretsIncluded: SETTINGS.exportSecrets,
            notifications,
        };
    }

    const NOTIFICATION_EXPORT_STEPS = [
        { key: 'lists', label: 'Notification systems and target systems' },
        { key: 'notifications', label: 'Notifications' },
    ];

    const notificationsNotice = (data) =>
        warn(data.secretsIncluded ? 'The file has the SECRETS of the notifications in it.' : '');

    // One notification (identifiers of one, with its name), or all (null)
    function exportNotifications(identifiers, name) {
        const fileName = identifiers?.length === 1 && name
            ? `${fileSafe(name)} - ${identifiers[0]} - ${isoDate()}.json`
            : `Notification configurations - ${isoDate()}.json`;
        return saveJsonExport(`Export: ${name ?? 'all notification configurations'}`, fileName,
            NOTIFICATION_EXPORT_STEPS, (report) => collectNotificationsExport(identifiers, report), notificationsNotice);
    }

    // --- Notification configurations: import ---
    // Each notification of the file goes to the one it was exported from
    // (same ID), or else to the one with the same event and name, or else
    // it is made: disabled, with an ID of its own (as HelloID does).
    // auto: "Overwrite all" (see makeAuto)
    async function importNotificationsData(data, { auto = null } = {}) {
        if (data?.contents !== 'notifications' || !Array.isArray(data.notifications)) {
            throw new Error('The file is not an export of notification configurations.');
        }
        const header = `File: export of ${data.notifications.length} notification(s) from ${data.exportedFrom ?? '?'}, ` +
                       `${data.exportedAt ?? '?'}`;

        const [senders, targets, list] = await Promise.all([
            fetchFromGateway(NOTIFICATION_SYSTEMS_PATH), fetchSystems(), fetchFromGateway(ALL_NOTIFICATIONS_PATH)]);
        const here = list.pageData ?? [];
        const details = new Map();
        const detailOf = async (id) => {
            if (!details.has(id)) details.set(id, await fetchFromGateway(NOTIFICATION_SYSTEM_PATH(id)));
            return details.get(id);
        };

        const entries = []; // the notifications that can be imported (see below)
        const work = [];    // { label, body, isNew }
        const same = [];
        const skipped = []; // texts
        const notes = [];
        const taken = new Set();
        const fileIds = new Set(data.notifications.map(n => n?.identifier).filter(Boolean));
        let events = null; // the custom events, once one is needed
        for (const notification of data.notifications.filter(isPlainObject)) {
            const label = `"${notification.name}" (${notification.event ?? notification.action ?? '?'})`;
            const problems = [];
            // What sends it: by ID or name, or else the built-in one
            let sender = byIdOrName(senders, notification.notificationSystemId, notification.notificationSystemName) ??
                (notification.notificationSystemBuiltin ? senders.find(s => s.isBuiltin) : undefined);
            if (!sender && auto?.pending('notificationSystem', notification.notificationSystemName)) {
                // (made earlier in this "Overwrite all": it and its template are found when this is written)
                auto.need(notification.notificationSystemName);
                notes.push(`${label}: after notification system "${notification.notificationSystemName}" is made`);
                sender = { systemId: `pending:${notification.notificationSystemName}`, pending: true };
            }
            if (!sender) problems.push(`its notification system "${notification.notificationSystemName ?? notification.notificationSystemId}" is not in this HelloID environment`);
            let templateId = null;
            if (sender && !sender.pending && notification.notificationTemplateId) {
                const templates = (await detailOf(sender.systemId)).notificationTemplates ?? [];
                const template = templates.find(t => t.templateId === notification.notificationTemplateId) ??
                    templates.find(t => t.displayName === notification.notificationTemplateName);
                if (template) templateId = template.templateId;
                else problems.push(`its template "${notification.notificationTemplateName ?? notification.notificationTemplateId}" is not in notification system "${sender.displayName}"`);
            }
            // The target system of its event, if any
            let systemId = null;
            if (notification.systemId) {
                const system = byIdOrName(targets, notification.systemId, notification.systemName);
                if (system) systemId = system.systemId;
                else if (auto?.pending('system', notification.systemName)) {
                    // (made earlier in this "Overwrite all": found when it is written)
                    auto.need(notification.systemName);
                    notes.push(`${label}: after target system "${notification.systemName}" is made`);
                } else problems.push(`its target system "${notification.systemName ?? notification.systemId}" is not in this HelloID environment`);
            }
            // Its custom event, if any: by ID, else by name
            let customEventId = notification.customEventId ?? null;
            if (customEventId) {
                events ??= await readCustomEvents();
                const event = customEventHere(notification, events);
                if (event) customEventId = event.customEventId;
                else if (auto?.pending('customEvent', notification.customEventName)) {
                    auto.need(notification.customEventName);
                    notes.push(`${label}: after custom event "${notification.customEventName}" is made`);
                } else problems.push(`its custom event "${notification.customEventName ?? notification.customEventId}" is not in ` +
                                   'this HelloID environment (import the custom events first)');
            }
            if (problems.length) {
                skipped.push(`${label}: ${problems.join('; ')}`);
                continue;
            }
            // The data of target systems it uses: those that are here
            const later = []; // (systems made earlier in this "Overwrite all")
            const references = (notification.dataReferences ?? []).map(reference => {
                const system = byIdOrName(targets, reference.systemId, reference.displayName);
                if (!system && auto?.pending('system', reference.displayName)) {
                    auto.need(reference.displayName);
                    later.push(`"${reference.displayName}"`);
                    // (a stand-in: the notification changes once it is linked)
                    return { key: dataReferenceKey(reference.displayName), type: reference.type, systemId: `pending:${reference.displayName}` };
                }
                if (!system) return null;
                return {
                    key: system.systemId === reference.systemId ? reference.key : dataReferenceKey(system.displayName),
                    type: reference.type,
                    systemId: system.systemId,
                };
            });
            if (later.length) notes.push(`${label}: the data of ${later.join(', ')} is linked after it is made`);
            const missing = (notification.dataReferences ?? []).filter((r, i) => !references[i]);
            if (missing.length) {
                notes.push(`${label}: left out the data of target systems that are not here: ` +
                           missing.map(r => r.displayName ?? r.key).join(', '));
            }

            // By name: not one that another notification of the file has the
            // ID of, and the one of the same target system first (two can
            // have the same event and name)
            const byName = here.filter(n => !taken.has(n) && !fileIds.has(n.identifier) &&
                n.event === notification.event && n.name === notification.name);
            const match = here.find(n => !taken.has(n) && n.identifier === notification.identifier) ??
                byName.find(n => (n.systemId ?? null) === systemId) ?? byName[0];
            if (match) taken.add(match);
            const current = match ? await fetchFromGateway(NOTIFICATION_PATH(match.identifier)) : null;
            const rest = Object.fromEntries(Object.entries(notification)
                .filter(([key]) => !NOTIFICATION_NAMES.includes(key) && key !== 'lastChange' && key !== 'couldNotRead'));
            const emptied = [];
            let templateData;
            try {
                templateData = restoreValues(rest.notificationTemplateData,
                    current && (current.notificationTemplateData ?? {}), { emptied });
                const { notificationTemplateData, ...others } = rest;
                if (hasMask(others)) Object.assign(rest, restoreValues(others, current, { emptied }));
            } catch (e) {
                skipped.push(`${label}: ${e.message}`);
                continue;
            }
            if (emptied.length) notes.push(`${label}: ${emptiedNote(emptied)}`);
            const body = {
                ...rest,
                identifier: match?.identifier ?? crypto.randomUUID(),
                systemId,
                customEventId,
                notificationSystemId: sender.systemId,
                notificationTemplateId: templateId,
                notificationTemplateData: templateData,
                dataReferences: references.filter(Boolean),
                tenantUrl: location.origin,
                // A new one does nothing until it has been checked
                enabled: match ? rest.enabled === true : false,
            };
            entries.push({ label, body, isNew: !match, identifier: match?.identifier,
                same: Boolean(current && sameNotification(body, current)), overwrites: match?.name });
        }

        // What to import (see chooseImport): overwrite what matches or make
        // everything new, which notifications, and whether to keep their
        // links to the data of target systems
        if (entries.length) {
            const answer = auto ? { mode: 'overwrite', chosen: new Set([...entries.map((e, i) => String(i)), 'dataReferences']) }
                : await chooseImport('Import notifications: what to import', {
                intro: header + (skipped.length ? warn(`\n\nNot importable:\n${skipped.map(s => `  - ${s}`).join('\n')}`) : ''),
                modes: entries.some(e => !e.isNew) ? [
                    { value: 'overwrite', label: 'Overwrite the notifications that match (same ID, or same event and name)' },
                    { value: 'new', label: 'Import all as NEW notifications (disabled)' },
                ] : [],
                groups: [
                    {
                        title: 'Notifications',
                        items: entries.map((e, i) => ({
                            key: String(i),
                            label: e.label,
                            detail: e.isNew ? 'new' : e.same ? 'already as in the file' : `overwrites "${e.overwrites}"`,
                            checked: !e.same,
                        })),
                    },
                    {
                        title: 'Links to other things',
                        items: entries.some(e => e.body.dataReferences.length)
                            ? [{ key: 'dataReferences', label: 'Use the data of target systems (data references)' }] : [],
                    },
                ],
            });
            if (!answer) return false;
            entries.forEach((e, i) => {
                if (!answer.chosen.has(String(i))) {
                    if (e.same) same.push(e.label);
                    return;
                }
                const body = answer.chosen.has('dataReferences') ? e.body : { ...e.body, dataReferences: [] };
                if (answer.mode === 'new') {
                    work.push({ label: e.label, isNew: true, body: { ...body, identifier: crypto.randomUUID(), enabled: false } });
                } else if (e.same && body === e.body) {
                    same.push(e.label);
                } else {
                    work.push({ ...e, body });
                }
            });
        }

        const list2 = (lines) => lines.map(line => `  - ${line}`).join('\n');
        const added = work.filter(w => w.isNew);
        const changed = work.filter(w => !w.isNew);
        const summary = [
            header,
            added.length ? `New (made DISABLED: enable them yourself once checked):\n${list2(added.map(w => w.label))}` : '',
            changed.length ? `Overwritten:\n${list2(changed.map(w => w.label))}` : '',
            same.length ? `Already as in the file:\n${list2(same)}` : '',
            skipped.length ? warn(`Not imported:\n${list2(skipped)}`) : '',
            notes.length ? warn(`Note:\n${list2(notes)}`) : '',
        ].filter(Boolean).join('\n\n');
        if (auto && !work.length) return skipped.length ? auto.skip(skipped.join('; ')) : auto.same();
        if (!work.length) {
            await showDialog('Import notifications', `${summary}\n\nNothing to import.`);
            return true;
        }
        if (auto?.plan) {
            return auto.planned({ ids: changed.map(w => w.identifier),
                lines: [...added.map(w => `${w.label}: new, DISABLED`), ...changed.map(w => `${w.label}: overwrite`)],
                notes: [...skipped.map(text => `not imported: ${text}`), ...notes] });
        }
        if (!auto && !await showDialog('Import notifications', `${summary}\n\n` +
            (changed.length ? 'A backup of the notifications that are overwritten is downloaded first.' : ''),
            { confirm: true })) return false;

        if (changed.length && !auto) {
            const backup = await collectNotificationsExport(changed.map(w => w.identifier));
            downloadFile(JSON.stringify(backup, null, 2), `Notification configurations - backup before import - ${isoDate()}.json`);
        }
        const progress = auto ? quietProgress() : showProgress('Import notifications', work.map(w => `${w.label} (${w.isNew ? 'new' : 'overwrite'})`));
        let index = 0;
        try {
            for (const w of work) {
                progress.set(index, 'busy');
                await sendToGateway(NOTIFICATIONS_PATH, 'POST', w.body);
                progress.set(index++, 'done');
            }
        } catch (e) {
            progress.set(index, 'failed');
            await progress.finish(error(`Import failed: ${e?.message ?? e}`) +
                '\n\nThe notifications before it were imported; the ones after it were not.');
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish('Import finished.' + (added.length
            ? '\n\nThe new notifications are DISABLED. Check them, and enable them yourself.' : '') +
            '\n\nThe page reloads when you close this message.');
        reloadAfterImport();
        return true;
    }

    // --- Notification systems: export ---
    async function collectNotificationSystemExport(systemId, report = () => {}) {
        report('system', 'busy');
        const read = await fetchFromGateway(NOTIFICATION_SYSTEM_PATH(systemId));
        report('system', 'done');
        report('agents', 'busy');
        const id = encodeURIComponent(systemId);
        let agents;
        try {
            const [selected, summary] = await Promise.all([
                fetchFromGateway(AGENT_SELECTION_PATH(id)),
                fetchFromGateway(`/service/agent-repository/api/agents/selections/summary/${id}`),
            ]);
            agents = { selected, summary };
            report('agents', 'done');
        } catch (e) {
            console.warn('[HelloID UX] Export: could not read the agents', e);
            agents = { couldNotRead: true };
            report('agents', 'skipped');
        }
        return {
            exportedAt: new Date().toISOString(),
            exportedFrom: location.origin,
            exportedBy: exportedBy(),
            contents: 'notificationSystem',
            secretsIncluded: SETTINGS.exportSecrets,
            systemId: read.systemId,
            displayName: read.displayName,
            system: maskNotificationSystem(read),
            agents,
        };
    }

    function exportNotificationSystem(name) {
        const id = notificationSystemIds.get(name);
        if (!id) throw new Error(`The ID of "${name}" is not known yet. Reload the page and try again.`);
        return saveJsonExport(`Export: ${name}`, `${fileSafe(name)} - ${id} - ${isoDate()}.json`,
            [{ key: 'system', label: 'Notification system' }, { key: 'agents', label: 'Agents' }],
            (report) => collectNotificationSystemExport(id, report),
            (data) => warn(data.secretsIncluded ? 'The file has the SECRETS of the notification system in it.' : ''));
    }

    // --- Notification systems: import ---
    // Into the system it was exported from (same ID), or else the one
    // with the same name (the built-in one: the built-in one here), or
    // else a new one (HelloID only makes PowerShell systems).
    const NOTIFICATION_GENERAL_FIELDS = ['description', 'displayName', 'icon', 'executeOnPremise'];

    // forceNew: make a new system, also when the file's system is here
    // (the user chose so, see chooseImport)
    // auto: "Overwrite all" (see makeAuto)
    async function importNotificationSystemData(data, { forceNew = false, auto = null } = {}) {
        const file = data.system;
        const header = `File: export of "${file.displayName}" from ${data.exportedFrom ?? '?'}, ${data.exportedAt ?? '?'}`;
        const senders = await fetchFromGateway(NOTIFICATION_SYSTEMS_PATH);
        const found = forceNew ? undefined : senders.find(s => s.systemId === file.systemId) ??
            (file.isBuiltin ? senders.find(s => s.isBuiltin)
                : senders.find(s => !s.isBuiltin && s.displayName?.trim() === file.displayName?.trim()));
        const created = !found;
        if (created && file.isBuiltin) {
            throw new Error('The file is of the built-in notification system, and this HelloID environment has none to import it into.');
        }

        const readCurrent = async (id) => ({
            ...(await fetchFromGateway(NOTIFICATION_SYSTEM_PATH(id))),
            agentSelection: await fetchFromGateway(AGENT_SELECTION_PATH(encodeURIComponent(id))).catch(() => []),
        });
        const current = created ? null : await readCurrent(found.systemId);
        const fileAgents = Array.isArray(data.agents?.selected) ? data.agents.selected : null;

        // The scripts: those of the file, matched by ID or else by name;
        // one the system doesn't have keeps the file's ID (HelloID gives
        // every system the same ID for its "Default script"). The system's
        // other scripts stay. All in one request, as HelloID saves them.
        const scriptFields = ({ scriptId, displayName, script }) => ({ scriptId, displayName, script });
        const scriptsFor = (system) => {
            const theirs = system?.notificationScripts ?? [];
            const match = (s) => theirs.find(o => o.scriptId === s.scriptId) ?? theirs.find(o => o.displayName === s.displayName);
            const mine = (file.notificationScripts ?? []).map(s => ({
                ...scriptFields(s), scriptId: match(s)?.scriptId ?? s.scriptId ?? crypto.randomUUID(),
            }));
            return [...theirs.filter(t => !mine.some(m => m.scriptId === t.scriptId)).map(scriptFields), ...mine];
        };
        // The system as it is once the scripts are written
        const withScripts = (system) => ({ ...system, notificationScripts: scriptsFor(system) });

        // The templates point at scripts: those of the file, by ID or
        // else by name, among the scripts the system has
        const templatesFor = (system) => {
            const scripts = system?.notificationScripts ?? [];
            const fileScripts = file.notificationScripts ?? [];
            const problems = [];
            const templates = (file.notificationTemplates ?? []).map(template => {
                const fileScript = fileScripts.find(s => s.scriptId === template.scriptId);
                const script = scripts.find(s => s.scriptId === template.scriptId) ??
                    scripts.find(s => s.displayName === fileScript?.displayName);
                if (!script) problems.push(`template "${template.displayName}": its script "${fileScript?.displayName ?? template.scriptId}" is not in the system`);
                return { ...template, scriptId: script?.scriptId ?? template.scriptId };
            });
            // The system's own templates that the file doesn't have stay
            const match = (t, list) => list.find(o => o.templateId === t.templateId) ?? list.find(o => o.displayName === t.displayName);
            const kept = (system?.notificationTemplates ?? []).filter(t => !match(t, templates));
            const merged = [...kept, ...templates.map(t => ({ ...t, templateId: match(t, system?.notificationTemplates ?? [])?.templateId ?? t.templateId }))];
            return { merged, problems };
        };

        // What differs, as the parts to choose from
        const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
        const fileConfig = isPlainObject(file.systemConfiguration) ? file.systemConfiguration : null;
        const currentConfig = current?.systemConfiguration;
        const emptied = []; // the secrets of a new one that are empty
        const configValues = (config) => restoreValues(fileConfig?.data, config && (config.data ?? {}), { isNew: created, emptied }) ?? {};
        const templateWork = current ? templatesFor(withScripts(current)) : null;
        const names = (items) => items.map(item => `"${item.displayName}"`).join(', ');
        const differs = {
            general: created || NOTIFICATION_GENERAL_FIELDS.some(f => !sameJson(file[f], current[f])),
            agents: Boolean(fileAgents) && !sameAgentSelection(fileAgents, current?.agentSelection),
            form: Boolean(fileConfig) && Array.isArray(fileConfig.fields) &&
                (created || !sameJson(fileConfig.fields, currentConfig?.fields)),
            values: Boolean(fileConfig) && isPlainObject(fileConfig.data) &&
                (created || !sameJson(configValues(currentConfig), currentConfig?.data)),
            scripts: (file.notificationScripts ?? []).length > 0 &&
                (created || !sameJson(scriptsFor(current), (current.notificationScripts ?? []).map(scriptFields))),
            templates: (file.notificationTemplates ?? []).length > 0 &&
                (created || !sameJson(templateWork.merged, current.notificationTemplates)),
        };
        const PARTS = [
            { key: 'general', label: 'General settings', detail: 'name, description, icon, execute on-premises' },
            { key: 'form', label: 'Configuration form' },
            { key: 'values', label: 'Configuration values' },
            { key: 'scripts', label: 'Scripts', detail: `${names(file.notificationScripts ?? [])}; the system's other scripts stay` },
            { key: 'templates', label: 'Templates', detail: `${names(file.notificationTemplates ?? [])}; the system's other templates stay` },
        ];
        // Nothing differs: said so, unless the file can still be imported
        // as a new system (not the built-in one: there is one of it)
        const alreadyHas = `${header}\n\n"${found?.displayName}" already has what the file has.`;
        const anyDiffers = Object.values(differs).some(Boolean);
        if (!anyDiffers && file.isBuiltin) {
            if (auto) return auto.same();
            await showDialog('Import notification system', alreadyHas);
            return true;
        }

        if (auto && !created && !anyDiffers) return auto.same();
        // What to do (overwrite, or a new system), and what to import
        const answer = auto ? { mode: 'overwrite', name: created ? file.displayName : null,
            chosen: new Set([...PARTS.map(part => part.key), 'agents']) } : await chooseImport('Import notification system: what to import', {
            intro: `${header}\n\n` + (created
                ? `A NEW notification system (PowerShell) will be made${forceNew ? '' : ': this HelloID environment has none that matches the file'}.`
                : `The file matches "${found.displayName}" in this HelloID environment.` +
                  (anyDiffers ? '' : ` ${strong('It already has what the file has.')} You can still import the file as a new system.`)),
            modes: created || file.isBuiltin ? [] : [
                { value: 'overwrite', label: `Overwrite "${found.displayName}" where it differs from the file` },
                { value: 'new', label: 'Import the file as a NEW notification system', parts: false },
            ],
            name: {
                label: 'Name of the new notification system',
                value: created ? file.displayName : `${file.displayName} (copy)`,
                when: (mode) => created || mode === 'new',
            },
            groups: [
                { title: 'Parts', items: PARTS.filter(part => differs[part.key]).map(part => ({ ...part, fixed: created && part.key === 'general' })) },
                { title: 'Links to other things', items: differs.agents ? [{ key: 'agents', label: 'Agents for on-premises execution' }] : [] },
            ],
        });
        if (!answer) return false;
        if (answer.mode === 'new') {
            return importNotificationSystemData({ ...data, system: { ...file, systemId: null, displayName: answer.name } }, { forceNew: true });
        }
        const name = answer.name ?? file.displayName;
        Object.keys(differs).forEach(key => { differs[key] = differs[key] && answer.chosen.has(key); });
        const general = { ...Object.fromEntries(NOTIFICATION_GENERAL_FIELDS.map(f => [f, file[f]])), displayName: name };
        if (auto && !Object.values(differs).some(Boolean)) return auto.same();
        if (!Object.values(differs).some(Boolean)) {
            await showDialog('Import notification system',
                anyDiffers ? `${header}\n\nNothing was chosen, so nothing was imported.` : alreadyHas);
            return true;
        }
        if ((created || (differs.general && found.displayName !== name)) && await fetchFromGateway(
            `${NOTIFICATION_SYSTEMS_PATH}/exists?name=${encodeURIComponent(name)}`) === true) {
            throw new Error(`Another notification system is already named "${name}". Nothing was imported.`);
        }

        const list2 = (lines) => lines.map(line => `  - ${line}`).join('\n');
        // (templates point at the scripts the system will have: those of the file only when they are imported)
        const problemsNow = differs.templates && !created
            ? templatesFor(differs.scripts ? withScripts(current) : current).problems : [];
        const chosenParts = [...PARTS, { key: 'agents', label: 'Agents for on-premises execution' }]
            .filter(part => differs[part.key]).map(part => part.label + (part.detail ? ` (${part.detail})` : ''));
        if (auto?.plan) {
            return auto.planned({ isNew: created, id: found?.systemId, name: found?.displayName ?? name,
                lines: [created ? 'a new notification system, with:' : 'overwrites:', ...chosenParts.map(label => `  - ${label}`)],
                notes: [...problemsNow, created && differs.values && secretsNote([fileConfig?.data])].filter(Boolean) });
        }
        if (!auto && !await showDialog('Import notification system', `${header}\n\n` +
            (created ? `A NEW notification system "${name}" (PowerShell) will be made, with:\n`
                : `This will overwrite in "${found.displayName}":\n`) + list2(chosenParts) +
            (problemsNow.length ? warn(`\n\nTemplates that point at a script the system doesn't have keep pointing at it:\n${list2(problemsNow)}`) : '') +
            (created ? '' : '\n\nA backup of the current notification system is downloaded first.'),
        { confirm: true })) return false;

        if (!created && !auto) {
            const backup = await collectNotificationSystemExport(found.systemId);
            downloadFile(JSON.stringify(backup, null, 2),
                `${fileSafe(found.displayName)} - backup before import - ${found.systemId} - ${isoDate()}.json`);
        }
        const generalDiffers = differs.general;
        const formDiffers = differs.form;
        const dataDiffers = differs.values;
        const scriptsDiffer = differs.scripts;
        const templatesDiffer = differs.templates;
        const steps = [
            ...(created ? ['Create new notification system'] : []),
            ...(generalDiffers ? ['General settings'] : []),
            ...(differs.agents ? ['Agents for on-premises execution'] : []),
            ...(formDiffers ? ['Configuration form'] : []),
            ...(dataDiffers ? ['Configuration values'] : []),
            // The form without its values: its defaults where the system has no value
            ...(formDiffers && !dataDiffers ? ['Configuration values (defaults of the form)'] : []),
            ...(scriptsDiffer ? ['Scripts'] : []),
            ...(templatesDiffer ? ['Templates'] : []),
        ];
        const progress = auto ? quietProgress() : showProgress(`Import: ${file.displayName}`, steps);
        let index = 0;
        const step = async (work) => {
            progress.set(index, 'busy');
            await work();
            progress.set(index++, 'done');
        };
        let id = found?.systemId;
        try {
            if (created) {
                await step(async () => {
                    // (a PUT without a body, unlike the other requests)
                    id = await sendToGateway(`${NOTIFICATION_SYSTEMS_PATH}/add`, 'PUT');
                    if (typeof id !== 'string' || !id) throw new Error('HelloID did not return the ID of the new notification system.');
                });
            }
            if (generalDiffers) await step(() => sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/general`, 'POST', general));
            if (steps.includes('Agents for on-premises execution')) {
                await step(() => sendToGateway(AGENT_SELECTION_PATH(encodeURIComponent(id)), 'POST', fileAgents));
            }
            if (formDiffers) {
                await step(() => sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/configuration/form`, 'POST', fileConfig.fields));
            }
            if (dataDiffers) {
                await step(() => sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/configuration/data`, 'POST',
                    configValues(currentConfig)));
            }
            // A new system: as it was made (its default script and template)
            const target = created ? await readCurrent(id) : current;
            if (formDiffers && !dataDiffers) {
                await step(async () => {
                    const values = valuesOrDefaults(fileConfig.fields, target.systemConfiguration?.data);
                    if (!sameJson(values, target.systemConfiguration?.data ?? {})) {
                        await sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/configuration/data`, 'POST', values);
                    }
                });
            }
            if (scriptsDiffer) {
                await step(() => sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/scripts`, 'POST',
                    { scripts: scriptsFor(target) }));
            }
            if (templatesDiffer) {
                await step(async () => {
                    const { merged } = templatesFor(scriptsDiffer ? withScripts(target) : target);
                    await sendToGateway(`${NOTIFICATION_SYSTEM_PATH(id)}/templates`, 'POST', { templates: merged });
                });
            }
        } catch (e) {
            progress.set(index, 'failed');
            await progress.finish(error(`Import failed: ${e?.message ?? e}`) +
                '\n\nThe steps before it were done; the ones after it were not.');
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish('Import finished.' + warn(created && emptied.length ? `\n\nNote: ${emptiedNote(emptied)}.` : '') +
            '\n\nThe page reloads when you close this message.');
        reloadAfterImport();
        return true;
    }

    // --- The buttons ---
    function addNotificationButtons() {
        // Notification Configurations: Export all and Import next to the +
        const addNotification = document.querySelector('a[data-cy="add-notification"]');
        if (addNotification && !addNotification.parentElement.querySelector(`.${NOTIFICATION_HEADER_CLASS}`)) {
            const exportAll = createActionButton('fa-solid fa-download', 'Export all notification configurations to a JSON file',
                () => exportNotifications(null), `btn btn-xs btn-default ${NOTIFICATION_HEADER_CLASS}`);
            const importButton = createActionButton('fa-solid fa-upload', 'Import notification configurations from an exported JSON file',
                () => importFiles(['notifications']), `btn btn-xs btn-default ${NOTIFICATION_HEADER_CLASS}`);
            addNotification.before(exportAll, importButton);
        }

        // Its grid: an Export button in each row, with the copy button
        if (location.hash.includes(NOTIFICATIONS_ROUTE)) {
            document.querySelectorAll(AG_GRIDS).forEach(grid => {
                if (!hasHeader(grid, 'Notification System')) return;
                const nameId = [...grid.querySelectorAll('.ag-header-cell')]
                    .find(h => h.textContent.trim().toLowerCase() === 'name')?.getAttribute('col-id');
                if (!nameId) return;
                grid.querySelectorAll(`div.ag-body-viewport div[role="row"] div[col-id="${CSS.escape(nameId)}"]`).forEach(cell => {
                    const group = cell.querySelector(`.${PINNED_CLASS}`);
                    if (!group || group.querySelector(`.${NOTIFICATION_ROW_EXPORT_CLASS}`)) return; // (after the copy button)
                    // The row at click time: the grid reuses its cells
                    const btn = createActionButton('fa-solid fa-download', 'Export this notification configuration to a JSON file', () => {
                        const index = parseInt(cell.closest('[role="row"]')?.getAttribute('row-index'), 10);
                        const row = findGridApi(grid)?.getDisplayedRowAtIndex?.(index)?.data;
                        if (!row?.identifier) throw new Error('The notification of this row could not be found.');
                        return exportNotifications([row.identifier], row.name);
                    });
                    btn.classList.add(NOTIFICATION_ROW_EXPORT_CLASS);
                    group.prepend(btn);
                    cell.style.setProperty("padding-right", `${8 + 28 * group.children.length}px`, "important");
                });
            });
        }

        // Notification Systems: Import next to the +, Export on each tile
        if (location.hash.includes(NOTIFICATION_SYSTEMS_ROUTE)) {
            const addSystem = document.querySelector('helloid-notification-systems-overview h4 + button.btn-complete');
            if (addSystem && !addSystem.parentElement.querySelector(`.${NOTIFICATION_HEADER_CLASS}`)) {
                const importButton = createActionButton('fa-solid fa-upload', 'Import a notification system from an exported JSON file',
                    () => importFiles(['notificationSystem']), `btn btn-xs btn-default ${NOTIFICATION_HEADER_CLASS}`);
                // The header spreads its items out: keep this one with the +
                importButton.style.marginLeft = 'auto';
                addSystem.before(importButton);
            }
            document.querySelectorAll('helloid-notification-system-tile').forEach(tile => {
                const configure = tile.querySelector('button[title="configure" i]');
                if (!configure || tile.querySelector(`.${NOTIFICATION_ROW_EXPORT_CLASS}`)) return;
                const name = () => {
                    const heading = tile.querySelector('h5.card-title');
                    return (heading?.title || heading?.textContent || '').trim();
                };
                const btn = createActionButton('fa-solid fa-download', 'Export this notification system to a JSON file',
                    () => exportNotificationSystem(name()), configure.className);
                btn.classList.add(NOTIFICATION_ROW_EXPORT_CLASS);
                configure.before(btn);
            });
        }
    }

    // =====================================================================
    // Source systems: export, import, template
    // =====================================================================
    // Each source system tile gets an Export button and a Template button
    // (which catalog template the system was made from, and its latest
    // release); the page gets an Import button next to HelloID's +.
    // The file has the system as HelloID returns it (scripts, configuration
    // form and values, mappings, thresholds, template), and its agents.
    // The import goes to the system it was exported from (same ID, or
    // else the same name), or makes a new one. HelloID makes a source
    // system only from a catalog template; the template of the file is
    // looked for by name (its latest release), then by the catalog ID in
    // the file, and else "Source Template" is used. Which template a
    // system was made from (repositoryMetaData) can't be changed after.

    const SOURCE_SYSTEMS_PATH = '/service/provisioning-api/api/source-systems';
    const SOURCE_SYSTEM_PATH = (id) => `${SOURCE_SYSTEMS_PATH}/${encodeURIComponent(id)}`;
    const SOURCE_CATALOG_PATH = `/service/provisioning-api/api/systems-catalog/source?take=${SETTINGS.fetchAllTake}`;
    const CATALOG_ENTRY_PATH = (id) => `/service/provisioning-api/api/systems-catalog/${encodeURIComponent(id)}`;
    const SOURCE_TEMPLATE = { name: 'HelloID-Conn-Prov-Source-Template', id: 670931336 };
    const SOURCE_TILE_CLASS = 'tm-source-tile-button';
    const SOURCE_HEADER_CLASS = 'tm-source-header';

    // The configuration form and values are JSON in a text
    const parseJsonText = (text, fallback) => {
        try { return typeof text === 'string' && text ? JSON.parse(text) : fallback; } catch { return fallback; }
    };
    const formFields = (system) => {
        const form = parseJsonText(system?.scriptConfigurationForm, []);
        return Array.isArray(form) ? form : [];
    };

    // A source system with the secrets of its configuration as "***"
    function maskSourceSystem(system) {
        if (SETTINGS.exportSecrets) return system;
        const values = parseJsonText(system.scriptConfiguration, null);
        return !isPlainObject(values) ? system
            : { ...system, scriptConfiguration: JSON.stringify(maskValues(values, formFields(system))) };
    }

    async function sourceCatalog() {
        const list = await fetchFromGateway(SOURCE_CATALOG_PATH);
        return Array.isArray(list?.pageData) ? list.pageData : Array.isArray(list) ? list : [];
    }

    // --- Export ---
    async function collectSourceSystemExport(systemId, report = () => {}) {
        report('system', 'busy');
        const { repositoryMetaData, ...read } = await fetchFromGateway(SOURCE_SYSTEM_PATH(systemId));
        report('system', 'done');
        // The template: without its README (long, and in the catalog), with
        // its catalog ID (HelloID only gives its name)
        report('template', 'busy');
        let template = null;
        if (isPlainObject(repositoryMetaData)) {
            const { readmeHtml, ...rest } = repositoryMetaData;
            const entry = (await sourceCatalog().catch(() => [])).find(c => c?.name === rest.name);
            template = { ...rest, repositoryId: entry?.id ?? null };
        }
        report('template', 'done');
        report('agents', 'busy');
        const id = encodeURIComponent(systemId);
        let agents;
        try {
            const [selected, summary] = await Promise.all([
                fetchFromGateway(AGENT_SELECTION_PATH(id)),
                fetchFromGateway(`/service/agent-repository/api/agents/selections/summary/${id}`),
            ]);
            agents = { selected, summary };
            report('agents', 'done');
        } catch (e) {
            console.warn('[HelloID UX] Export: could not read the agents', e);
            agents = { couldNotRead: true };
            report('agents', 'skipped');
        }
        return {
            exportedAt: new Date().toISOString(),
            exportedFrom: location.origin,
            exportedBy: exportedBy(),
            contents: 'sourceSystem',
            secretsIncluded: SETTINGS.exportSecrets,
            systemId: read.systemId,
            displayName: read.displayName,
            system: maskSourceSystem({ ...read, repositoryMetaData: template }),
            agents,
        };
    }

    function exportSourceSystem(name) {
        const id = sourceSystemIds.get(name);
        if (!id) throw new Error(`The ID of "${name}" is not known yet. Reload the page and try again.`);
        return saveJsonExport(`Export: ${name}`, `${fileSafe(name)} - ${id} - ${isoDate()}.json`,
            [{ key: 'system', label: 'Source system' }, { key: 'template', label: 'Template' }, { key: 'agents', label: 'Agents' }],
            (report) => collectSourceSystemExport(id, report),
            (data) => warn(data.secretsIncluded ? 'The file has the SECRETS of the source system in it.' : ''));
    }

    // --- Template ---
    async function showSourceTemplate(name) {
        const id = sourceSystemIds.get(name);
        if (!id) throw new Error(`The ID of "${name}" is not known yet. Reload the page and try again.`);
        const meta = (await fetchFromGateway(SOURCE_SYSTEM_PATH(id))).repositoryMetaData;
        if (!isPlainObject(meta) || !meta.name) {
            await showDialog(`Template: ${name}`, `"${name}" has no template information: HelloID did not make it from ` +
                             'a catalog template, or does not say which one.');
            return true;
        }
        const entry = (await sourceCatalog()).find(c => c?.name === meta.name);
        const latest = entry ? await fetchFromGateway(CATALOG_ENTRY_PATH(entry.id)).catch(() => null) : null;
        const status = !entry ? warn('This template is not in the catalog of this HelloID environment (any more).')
            : !latest?.latestReleaseName ? 'The latest release could not be read from the catalog.'
            : latest.latestReleaseName === meta.release ? 'This is the latest release.'
            : strong(`A newer release is available: ${latest.latestReleaseName}` +
                     (latest.latestReleaseDate ? ` (${latest.latestReleaseDate.slice(0, 10)})` : '') + '.');
        await showDialog(`Template: ${name}`, [
            `Template: ${meta.displayName ?? meta.name} (${meta.name})`,
            `Release: ${meta.release ?? '?'}${meta.releaseSha ? ` (${meta.releaseSha})` : ''}`,
            `Repository: ${meta.url ?? '?'}`,
            ...(entry ? [`Catalog ID: ${entry.id}`] : []),
            '',
            status,
            '',
            'HelloID sets this when a source system is made from the catalog, and it cannot be changed afterwards.',
        ].join('\n'));
        return true;
    }

    // --- Import ---
    // The parts of a source system, each as written: key, label, what
    // HelloID has of it in a system (current), and the request
    const SOURCE_PARTS = [
        {
            key: 'general', label: 'General settings', detail: 'name, icon, description',
            of: (s) => ({ friendlyName: s.displayName, icon: s.icon, description: s.description }),
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/general`,
        },
        {
            key: 'form', label: 'Configuration form',
            of: (s) => ({ form: s.scriptConfigurationForm }),
            same: (a, b) => JSON.stringify(parseJsonText(a.form, null)) === JSON.stringify(parseJsonText(b.form, null)),
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/custom-configuration-form`,
        },
        {
            key: 'values', label: 'Configuration values',
            of: (s) => ({ config: s.scriptConfiguration }),
            same: (a, b) => JSON.stringify(parseJsonText(a.config, null)) === JSON.stringify(parseJsonText(b.config, null)),
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/custom-configuration`,
        },
        {
            key: 'scripts', label: 'Scripts', detail: 'persons, departments, execute on-premises',
            of: (s) => ({ executeOnPremises: s.executeOnPremises, personsScript: s.personsScript, departmentsScript: s.departmentsScript }),
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/powershell`,
        },
        {
            key: 'persons', label: 'Person mapping', mapping: true,
            of: (s) => s.mappingConfiguration?.personMappings ?? [],
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/mapping/persons`,
        },
        {
            key: 'contracts', label: 'Contract mapping', mapping: true,
            of: (s) => s.mappingConfiguration?.contractMappings ?? [],
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/mapping/contracts`,
        },
        {
            key: 'thresholds', label: 'Thresholds',
            of: (s) => s.thresholds ?? null,
            path: (id) => `${SOURCE_SYSTEM_PATH(id)}/thresholds`,
        },
    ];

    // The catalog template for a new system: the file's template by name
    // (HelloID makes it from its latest release), else its catalog ID,
    // else "Source Template". Answers the candidates, in that order, each
    // with why it is used; making the system tries them one by one.
    function sourceTemplateCandidates(meta, catalog) {
        const byName = (name) => catalog.find(c => c?.name === name);
        const candidates = [];
        const own = meta?.name && byName(meta.name);
        if (own) candidates.push({ id: own.id, label: `${own.displayName ?? own.name} (the template of the file, latest release)` });
        if (meta?.repositoryId && meta.repositoryId !== own?.id) {
            candidates.push({ id: meta.repositoryId, label: `catalog ID ${meta.repositoryId} (from the file)` });
        }
        const fallback = byName(SOURCE_TEMPLATE.name);
        candidates.push({ id: fallback?.id ?? SOURCE_TEMPLATE.id, label: 'Source Template (latest release)' });
        return uniqueBy(candidates, c => String(c.id));
    }

    // forceNew: make a new system, also when the file's system is here
    // auto: "Overwrite all" (see makeAuto)
    async function importSourceSystemData(data, { forceNew = false, auto = null } = {}) {
        const file = data.system;
        const header = `File: export of "${file.displayName}" from ${data.exportedFrom ?? '?'}, ${data.exportedAt ?? '?'}`;
        const systems = await fetchFromGateway(SOURCE_SYSTEMS_PATH);
        const list = Array.isArray(systems) ? systems : [];
        const found = forceNew ? undefined : byIdOrName(list, file.systemId, file.displayName);
        const created = !found;
        const current = created ? null : await fetchFromGateway(SOURCE_SYSTEM_PATH(found.systemId));
        const fileAgents = Array.isArray(data.agents?.selected) ? data.agents.selected : null;
        const currentAgents = created ? []
            : await fetchFromGateway(AGENT_SELECTION_PATH(encodeURIComponent(found.systemId))).catch(() => []);

        // The file's parts as they would be written (secrets left out of
        // the file keep the value they have here)
        const fileValues = parseJsonText(file.scriptConfiguration, null);
        const { scriptConfiguration: _values, ...rest } = file;
        const others = hasMask(rest) ? { ...file, ...restoreValues(rest, current) } : file;
        const restored = isPlainObject(fileValues)
            ? { ...others, scriptConfiguration: JSON.stringify(restoreValues(fileValues, parseJsonText(current?.scriptConfiguration, {}), { isNew: created })) }
            : others;
        const sameBody = (part, a, b) => (part.same ? part.same(a, b) : JSON.stringify(a ?? null) === JSON.stringify(b ?? null));
        const differs = Object.fromEntries(SOURCE_PARTS.map(part =>
            [part.key, created || !sameBody(part, part.of(restored), part.of(current))]));
        differs.agents = Boolean(fileAgents) && !sameAgentSelection(fileAgents, currentAgents);
        // (nothing differing: the file can still be imported as a new system)
        const anyDiffers = Object.values(differs).some(Boolean);
        const alreadyHas = `${header}\n\n"${found?.displayName}" already has what the file has.`;

        if (auto && !created && !anyDiffers) return auto.same();
        const catalog = created ? await sourceCatalog().catch(() => []) : [];
        const candidates = created ? sourceTemplateCandidates(file.repositoryMetaData, catalog) : [];
        const answer = auto ? { mode: 'overwrite', name: created ? file.displayName : null,
            chosen: new Set([...SOURCE_PARTS.map(part => part.key), 'agents']) } : await chooseImport('Import source system: what to import', {
            intro: `${header}\n\n` + (created
                ? `A NEW source system will be made${forceNew ? '' : ': this HelloID environment has none that matches the file'}, ` +
                  `from the catalog template ${candidates[0].label}.` +
                  (candidates.length > 1 ? ` If HelloID refuses that, then from ${candidates.slice(1).map(c => c.label).join(', then from ')}.` : '') +
                  '\nThe parts you choose replace what the template brings.'
                : `The file matches "${found.displayName}" in this HelloID environment.` +
                  (anyDiffers ? '' : ` ${strong('It already has what the file has.')} You can still import the file as a new system.`)),
            modes: created ? [] : [
                { value: 'overwrite', label: `Overwrite "${found.displayName}" where it differs from the file` },
                { value: 'new', label: 'Import the file as a NEW source system', parts: false },
            ],
            name: {
                label: 'Name of the new source system',
                value: created ? file.displayName : `${file.displayName} (copy)`,
                when: (mode) => created || mode === 'new',
            },
            groups: [
                {
                    title: 'Parts',
                    items: SOURCE_PARTS.filter(part => differs[part.key])
                        // (a new system gets its mappings when it is made)
                        .map(part => ({ key: part.key, label: part.label, detail: part.detail,
                            fixed: created && (part.mapping || part.key === 'general') })),
                },
                { title: 'Links to other things', items: differs.agents ? [{ key: 'agents', label: 'Agents for on-premises execution' }] : [] },
            ],
        });
        if (!answer) return false;
        if (answer.mode === 'new') {
            return importSourceSystemData({ ...data, system: { ...file, systemId: null, displayName: answer.name } }, { forceNew: true });
        }
        Object.keys(differs).forEach(key => { differs[key] = differs[key] && answer.chosen.has(key); });
        const name = answer.name ?? file.displayName;
        const source = { ...restored, displayName: differs.general || created ? name : current.displayName };
        if ((created || (differs.general && name !== found.displayName)) &&
            list.some(s => s?.displayName?.trim() === name.trim() && s.systemId !== found?.systemId)) {
            throw new Error(`Another source system is already named "${name}". Nothing was imported.`);
        }
        const parts = SOURCE_PARTS.filter(part => differs[part.key] && !(created && part.mapping));
        if (auto && !parts.length && !differs.agents && !created) return auto.same();
        if (!parts.length && !differs.agents && !created) {
            await showDialog('Import source system',
                anyDiffers ? `${header}\n\nNothing was chosen, so nothing was imported.` : alreadyHas);
            return true;
        }

        const list2 = (lines) => lines.map(line => `  - ${line}`).join('\n');
        const chosenLabels = [...SOURCE_PARTS, { key: 'agents', label: 'Agents for on-premises execution' }]
            .filter(part => differs[part.key]).map(part => part.label + (part.detail ? ` (${part.detail})` : ''));
        if (auto?.plan) {
            return auto.planned({ isNew: created, id: found?.systemId, name: found?.displayName ?? name,
                lines: [created ? 'a new source system, with:' : 'overwrites:', ...chosenLabels.map(label => `  - ${label}`)],
                notes: [created && secretsNote([fileValues])].filter(Boolean) });
        }
        if (!auto && !await showDialog('Import source system', `${header}\n\n` +
            (created ? `A NEW source system "${name}" will be made, with:\n` : `This will overwrite in "${found.displayName}":\n`) +
            list2(chosenLabels) +
            (created ? '' : '\n\nA backup of the current source system is downloaded first.'),
        { confirm: true })) return false;

        if (!created && !auto) {
            const backup = await collectSourceSystemExport(found.systemId);
            downloadFile(JSON.stringify(backup, null, 2),
                `${fileSafe(found.displayName)} - backup before import - ${found.systemId} - ${isoDate()}.json`);
        }
        const progress = auto ? quietProgress() : showProgress(`Import: ${name}`, [
            ...(created ? ['Create new source system'] : []),
            ...parts.map(part => part.label),
            // The form without its values: its defaults where the system has no value
            ...(differs.form && !differs.values ? ['Configuration values (defaults of the form)'] : []),
            ...(differs.agents ? ['Agents for on-premises execution'] : []),
        ]);
        let index = 0;
        const step = async (work) => {
            progress.set(index, 'busy');
            await work();
            progress.set(index++, 'done');
        };
        let id = found?.systemId;
        const notes = [];
        try {
            if (created) {
                await step(async () => {
                    // The template candidates in turn, until HelloID makes it
                    for (const [i, candidate] of candidates.entries()) {
                        try {
                            id = await sendToGateway(`${SOURCE_SYSTEMS_PATH}/new`, 'POST', {
                                repositoryId: candidate.id,
                                personMapping: SOURCE_PARTS.find(p => p.key === 'persons').of(source),
                                contractMapping: SOURCE_PARTS.find(p => p.key === 'contracts').of(source),
                            });
                            if (typeof id !== 'string' || !id) throw new Error('HelloID did not return the ID of the new source system.');
                            if (i > 0) notes.push(`made from ${candidate.label}, as HelloID refused ${candidates.slice(0, i).map(c => c.label).join(' and ')}`);
                            break;
                        } catch (e) {
                            if (i === candidates.length - 1) throw e;
                            console.warn(`[HelloID UX] Import: HelloID did not make the source system from ${candidate.label}`, e);
                        }
                    }
                });
            }
            for (const part of parts) {
                await step(() => sendToGateway(part.path(id), 'POST', part.of(source)));
            }
            if (differs.form && !differs.values) {
                await step(async () => {
                    // (a new system has the values of its template)
                    const had = parseJsonText((created ? await fetchFromGateway(SOURCE_SYSTEM_PATH(id)) : current).scriptConfiguration, {});
                    const values = valuesOrDefaults(formFields(source), had);
                    if (JSON.stringify(values) !== JSON.stringify(isPlainObject(had) ? had : {})) {
                        await sendToGateway(`${SOURCE_SYSTEM_PATH(id)}/custom-configuration`, 'POST', { config: JSON.stringify(values) });
                    }
                });
            }
            if (differs.agents) await step(() => sendToGateway(AGENT_SELECTION_PATH(encodeURIComponent(id)), 'POST', fileAgents));
        } catch (e) {
            progress.set(index, 'failed');
            await progress.finish(error(`Import failed: ${e?.message ?? e}`) +
                '\n\nThe steps before it were done; the ones after it were not.');
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish('Import finished.' + (notes.length ? warn(`\n\nNote: ${notes.join('; ')}.`) : '') +
            (created && data.secretsIncluded === false ? '\n\nThe file has no secrets: fill them in yourself.' : '') +
            '\n\nThe page reloads when you close this message.');
        reloadAfterImport();
        return true;
    }

    // --- The buttons ---
    function addSourceSystemButtons() {
        const addSystem = document.querySelector('helloid-source-overview h4 + button.btn-complete');
        if (addSystem && !addSystem.parentElement.querySelector(`.${SOURCE_HEADER_CLASS}`)) {
            const importButton = createActionButton('fa-solid fa-upload', 'Import a source system from an exported JSON file',
                () => importFiles(['sourceSystem']), `btn btn-xs btn-default ${SOURCE_HEADER_CLASS}`);
            // The header spreads its items out: keep this one with the +
            importButton.style.marginLeft = 'auto';
            addSystem.before(importButton);
        }
        document.querySelectorAll('helloid-source-system-tile').forEach(tile => {
            const configure = tile.querySelector('button[title="configure" i]');
            if (!configure || tile.querySelector(`.${SOURCE_TILE_CLASS}`)) return;
            const name = () => {
                const heading = tile.querySelector('h5.card-title');
                return (heading?.title || heading?.textContent || '').trim();
            };
            const exportButton = createActionButton('fa-solid fa-download', 'Export this source system to a JSON file',
                () => exportSourceSystem(name()), configure.className);
            const templateButton = createActionButton('fa-solid fa-circle-info',
                'Template: which catalog template this system was made from, and its latest release',
                () => showSourceTemplate(name()), configure.className);
            [exportButton, templateButton].forEach(btn => btn.classList.add(SOURCE_TILE_CLASS));
            configure.before(exportButton, templateButton);
        });
    }

    // =====================================================================
    // Import of the other exports (Export-HelloID.ps1)
    // =====================================================================
    // Business rules, toxic policies, custom events, schedules and the
    // settings pages get an Import button on their page. "Import HelloID
    // export files" in the Tampermonkey menu takes any export file (also
    // several at once, e.g. a whole export folder) and passes each to its
    // import. What a file points at (systems, entitlements, persons) is
    // found by ID, or else (another environment) by name. Like the other
    // imports: the changes are shown, a backup of what is overwritten is
    // downloaded, and nothing is written before a confirmation. What is
    // new starts disabled, where it has an on/off switch.

    let importBatch = null; // { reload } while the menu imports several files

    // The imports reload the page when they are done; in a batch only once,
    // at its end
    function reloadAfterImport() {
        if (importBatch) importBatch.reload = true;
        else location.reload();
    }

    // Several JSON files: [{ name, text }], or null (cancelled)
    async function pickImportFiles() {
        if (typeof pageWindow.showOpenFilePicker === 'function') {
            try {
                const handles = await pageWindow.showOpenFilePicker({
                    multiple: true,
                    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
                });
                return Promise.all(handles.map(async h => {
                    const file = await h.getFile();
                    return { name: file.name, text: await file.text() };
                }));
            } catch (e) {
                if (e?.name === 'AbortError') return null;
                if (e?.name === 'SecurityError') {
                    throw new Error('The browser did not open the file picker: it only does so right after a click on the page. ' +
                                    'Click the Import button again.');
                }
                throw e;
            }
        }
        return new Promise((resolve, reject) => {
            const input = document.createElement('input');
            input.type = 'file';
            input.multiple = true;
            input.accept = '.json,application/json';
            input.addEventListener('change', () => {
                const files = [...input.files];
                if (!files.length) resolve(null);
                else Promise.all(files.map(async f => ({ name: f.name, text: await f.text() }))).then(resolve, reject);
            });
            input.addEventListener('cancel', () => resolve(null));
            input.click();
        });
    }

    const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    const sameText = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim() === b.trim();
    const rowsOf = (answer) => (Array.isArray(answer) ? answer : Array.isArray(answer?.pageData) ? answer.pageData : []);
    // An ID in an answer: the text itself, or an object with one of these
    const idIn = (answer, ...keys) => (typeof answer === 'string' && answer ? answer
        : keys.map(k => answer?.[k]).find(v => typeof v === 'string' && v) ?? null);
    const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const exportHeader = (contents) => ({
        exportedAt: new Date().toISOString(),
        exportedFrom: location.origin,
        exportedBy: exportedBy(),
        contents,
    });
    // The keys whose values differ, as lines: 'name: "a" -> "b"', or only
    // the key for what is not a short value
    function keyChanges(wanted, current, keys) {
        const short = (v) => (v === null || ['string', 'number', 'boolean'].includes(typeof v)) && String(v).length <= 60;
        return keys.filter(k => !sameJson(wanted[k], current?.[k])).map(k =>
            (short(wanted[k]) && short(current?.[k]) ? `${k}: ${JSON.stringify(current?.[k] ?? null)} -> ${JSON.stringify(wanted[k])}` : k));
    }

    // Target and source systems here; find(id, name): the one for a system
    // of the file
    async function systemDirectory() {
        const [targets, sources] = await Promise.all([
            fetchSystems(),
            fetchFromGateway(SOURCE_SYSTEMS_PATH).catch(() => []),
        ]);
        const all = [...targets, ...rowsOf(sources)].filter(s => s?.systemId);
        return {
            all,
            find: (id, name) => all.find(s => s.systemId === id) ??
                (typeof name === 'string' ? all.find(s => sameText(s.displayName, name)) : undefined),
            nameOf: (id) => all.find(s => s.systemId === id)?.displayName ?? null,
        };
    }
    // The name a file gives a system ID (its list "systems")
    const fileSystemName = (data, id) => (Array.isArray(data?.systems) ? data.systems : [])
        .find(s => s?.systemId === id)?.displayName ?? null;

    // All entitlements that rules and policies can have; the result finds
    // the one here for an entitlement of a file (by ID, else by its
    // system, type and name), or null
    async function entitlementDirectory(systems) {
        const all = rowsOf(await fetchFromGateway(RULE_ENTITLEMENTS_PATH))
            .filter(row => row?.inTargetSystem !== false).map(row => ruleEntitlement(row, {}));
        return (entitlement, systemName) => {
            const e = ruleEntitlement(entitlement, {});
            const same = all.find(a => a.entitlementId === e.entitlementId);
            if (same) return same;
            const system = systems.find(e.systemIdentifier, systemName);
            if (!system) return null;
            const named = all.filter(a => a.systemIdentifier === system.systemId && a.type === e.type && a.displayName === e.displayName);
            return named.find(a => (a.permissionDefinitionDisplayName ?? null) === (e.permissionDefinitionDisplayName ?? null)) ??
                (named.length === 1 ? named[0] : null);
        };
    }
    const entitlementKey = (e) => `${e.systemIdentifier}|${e.type}|${e.displayName}|${e.permissionDefinitionDisplayName ?? ''}`;
    // Entitlements added and removed, as lines
    function entitlementChanges(wanted, current, systems) {
        const label = (e) => `${entitlementLabel(e)} of "${systems.nameOf(e.systemIdentifier) ?? e.systemIdentifier}"`;
        const mine = (wanted ?? []).map(e => ruleEntitlement(e, {}));
        const theirs = (current ?? []).map(e => ruleEntitlement(e, {}));
        return [
            ...mine.filter(e => !theirs.some(t => entitlementKey(t) === entitlementKey(e))).map(e => `+ ${label(e)}`),
            ...theirs.filter(t => !mine.some(e => entitlementKey(t) === entitlementKey(e))).map(t => `- ${label(t)}`),
        ];
    }

    // --- Items of a type (rules, toxic policies, custom events, schedules) ---
    // A type:
    //   contents, title, plural: the files and texts
    //   valid(data): is it a file of this type?
    //   context(): what all files need (systems, entitlements)
    //   list(ctx): the items here
    //   item(data): the item in a file; idOf/nameOf(item)
    //   prepare(data, match, ctx): { wanted, changes, problems, notes,
    //           blocked }; match: the item here (by ID, else name) or null;
    //           blocked: why it can't be imported
    //   write(plan, ctx): saves it
    //   backup(match, ctx): the item here as an export file
    async function importItems(type, files) {
        const ctx = await type.context();
        const here = await type.list(ctx);
        const plans = [];
        for (const { name, data } of files) {
            const item = type.item(data);
            plans.push({ file: name, data, item, label: `"${type.nameOf(item)}"`, ...await prepareItem(type, here, data, ctx) });
        }
        const blocked = plans.filter(p => p.blocked);
        const same = plans.filter(p => !p.blocked && p.match && !p.changes.length);
        const work = plans.filter(p => !p.blocked && !(p.match && !p.changes.length));
        const listed = (title, list, line) => (list.length ? `\n\n${title}:\n${list.map(p => `  - ${line(p)}`).join('\n')}` : '');
        const intro = `${files.length} file(s)` +
            warn(listed('Can not be imported', blocked, p => `${p.label}: ${p.blocked}`)) +
            listed('Already the same here', same, p => p.label);
        if (!work.length) {
            await showDialog(type.title, `${intro}\n\nNothing to import.`);
            return false;
        }
        const answer = await chooseImport(type.title, {
            intro,
            groups: [{
                title: type.plural,
                items: work.map((p, i) => ({
                    key: String(i),
                    label: `${p.label} (${p.match ? 'overwrite' : 'new'})`,
                    detail: p.match ? `${p.changes.length} change${p.changes.length === 1 ? '' : 's'}` : null,
                })),
            }],
        });
        if (!answer) return false;
        let chosen = work.filter((p, i) => answer.chosen.has(String(i)));
        if (!chosen.length) return false;

        // A type HelloID allows only so many of: for each new one that has
        // no room, the user chooses to replace one that is here, or to skip it
        if (type.limit) {
            const newOnes = chosen.filter(p => !p.match);
            let room = type.limit - here.length;
            if (newOnes.length > room) {
                const taken = new Set(chosen.filter(p => p.match).map(p => type.idOf(p.match)));
                for (const plan of newOnes) {
                    const free = here.filter(h => !taken.has(type.idOf(h)));
                    const modes = [
                        ...(room > 0 ? [{ value: 'add', label: `Add it (${room} place${room === 1 ? '' : 's'} left)` }] : []),
                        ...free.map(h => ({ value: `replace:${type.idOf(h)}`, label: `Replace "${type.nameOf(h)}"` })),
                        { value: 'skip', label: 'Skip it' },
                    ];
                    let mode = 'skip';
                    if (modes.length > 1) {
                        const pick = await chooseImport(`${type.title}: ${plan.label}`, {
                            intro: `HelloID allows at most ${type.limit} ${type.plural.toLowerCase()}, and this HelloID environment has ` +
                                   `${here.length}: ${here.map(h => `"${type.nameOf(h)}"`).join(', ')}.\n\n` +
                                   `What to do with ${plan.label} from the file?`,
                            modes,
                        });
                        if (!pick) return false;
                        mode = pick.mode;
                    }
                    if (mode === 'add') {
                        room--;
                    } else if (mode.startsWith('replace:')) {
                        const replaced = free.find(h => `replace:${type.idOf(h)}` === mode);
                        taken.add(type.idOf(replaced));
                        Object.assign(plan, { match: replaced, replaces: type.nameOf(replaced) },
                            await type.prepare(plan.data, replaced, ctx));
                    } else {
                        plan.skipped = true;
                    }
                }
                chosen = chosen.filter(p => !p.skipped);
                if (!chosen.length) return false;
            }
        }
        const how = (p) => (p.replaces ? `replaces "${p.replaces}"` : p.match ? 'overwrite' : 'new');

        const details = chosen.map(p => `${p.label} (${how(p)}):\n` +
            p.changes.map(c => `  - ${c}`).join('\n') +
            (p.problems.length ? warn(`\n  Left out:\n${p.problems.map(c => `    - ${c}`).join('\n')}`) : '') +
            (p.notes.length ? strong(`\n  Note: ${p.notes.join('; ')}`) : '')).join('\n\n');
        const overwritten = chosen.filter(p => p.match);
        if (!await showDialog(type.title, `${details}\n\n` +
            (overwritten.length ? 'A backup of what is overwritten is downloaded first.' : ''), { confirm: true })) return false;
        if (overwritten.length) {
            downloadFile(JSON.stringify({
                ...exportHeader('backups'),
                files: await Promise.all(overwritten.map(p => type.backup(p.match, ctx))),
            }, null, 2), `${type.plural} - backup before import - ${isoDate()}.json`);
        }

        const progress = showProgress(type.title, chosen.map(p => `${p.label} (${how(p)})`));
        const afterwards = [];
        let index = 0;
        try {
            for (const plan of chosen) {
                progress.set(index, 'busy');
                const told = plan.notes.length;
                await type.write(plan, ctx);
                // (what it has to say about it afterwards)
                plan.notes.slice(told).forEach(note => afterwards.push(`${plan.label}: ${note}`));
                progress.set(index++, 'done');
            }
        } catch (e) {
            progress.set(index, 'failed');
            await progress.finish(error(`Import failed: ${e?.message ?? e}`) +
                '\n\nThe items before it were imported; the ones after it were not.');
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish('Import finished.' + warn(afterwards.length ? `\n\n${afterwards.join('\n')}` : '') + (type.finishNote ? `\n\n${type.finishNote}` : '') +
            '\n\nThe page reloads when you close this message.');
        reloadAfterImport();
        return true;
    }

    // Titles and departments in a rule's condition are kept by their
    // external ID, with their source system: that is the one of the same
    // name here (another environment). notes: what can't be found.
    // ctx: "Overwrite all" (pending, need), for a source system it makes
    const EMPTY_ID = '00000000-0000-0000-0000-000000000000';
    function conditionHere(condition, systems, notes, ctx = null) {
        if (!isPlainObject(condition)) return condition;
        const copy = structuredClone(condition);
        const here = (entry) => {
            const id = entry?.source?.systemId ?? entry?.sourceSystemId;
            // (no source system: the empty ID, as HelloID itself has it)
            if (!id || id === EMPTY_ID) return entry;
            const name = entry.source?.displayName ?? entry.sourceSystemDisplayName;
            const system = systems.find(id, name);
            if (!system && ctx?.pending?.('system', name)) {
                ctx.need?.(name);
                const note = `the condition is linked to source system "${name}" after it is made`;
                if (!notes.includes(note)) notes.push(note);
                return entry;
            }
            if (!system) {
                notes.push(`"${entry.name ?? entry.displayName ?? entry.externalId}" in the condition is of source system "${name ?? id}", ` +
                           'which is not in this HelloID environment');
                return entry;
            }
            if (system.systemId === id) return entry;
            return {
                ...entry,
                ...(isPlainObject(entry.source) ? { source: { ...entry.source, systemId: system.systemId, displayName: system.displayName,
                    identificationKey: entry.source.identificationKey === id ? system.systemId : entry.source.identificationKey } } : {}),
                ...('sourceSystemId' in entry ? { sourceSystemId: system.systemId } : {}),
                ...('sourceSystemDisplayName' in entry ? { sourceSystemDisplayName: system.displayName } : {}),
            };
        };
        if (Array.isArray(copy.titleCondition?.titles)) copy.titleCondition.titles = copy.titleCondition.titles.map(here);
        if (Array.isArray(copy.departmentCondition?.departments)) copy.departmentCondition.departments = copy.departmentCondition.departments.map(here);
        return copy;
    }

    // Business rules: the condition and entitlements are saved as a DRAFT,
    // as everywhere in this script (a draft the rule has is replaced); name,
    // description and categories take effect right away (HelloID saves them
    // apart). The entitlements are found by their system, type and name.
    const RULE_IMPORT = {
        contents: 'businessRule',
        title: 'Import business rules',
        plural: 'Business rules',
        finishNote: 'The conditions and entitlements are saved as DRAFTS: check them, and publish them yourself in HelloID. ' +
            'Names, descriptions and categories took effect right away.',
        valid: (data) => isPlainObject(data.rule) && typeof data.rule.name === 'string',
        async context() {
            const systems = await systemDirectory();
            return { systems, entitlement: await entitlementDirectory(systems) };
        },
        list: async () => rowsOf(await sendToGateway(`${RULES_PATH}/overview`, 'POST',
            { search: '', skip: 0, take: SETTINGS.fetchAllTake, published: true, draft: true })),
        item: (data) => data.rule,
        idOf: (rule) => rule?.ruleId,
        nameOf: (rule) => rule?.name,
        async prepare(data, match, ctx) {
            const rule = data.rule;
            const problems = [];
            const notes = [];
            const entitlements = [];
            for (const e of rule.entitlements ?? []) {
                const systemName = fileSystemName(data, e.systemIdentifier);
                const found = ctx.entitlement(e, systemName);
                if (found) {
                    const { systemName: _, ...entitlement } = found;
                    if (!entitlements.some(x => x.entitlementId === entitlement.entitlementId)) entitlements.push(entitlement);
                } else if (ctx.pending?.('system', systemName)) {
                    // (a system made earlier in this "Overwrite all")
                    ctx.need?.(systemName);
                    const note = `the entitlements of "${systemName}" are linked after it is made`;
                    if (!notes.includes(note)) notes.push(note);
                } else {
                    problems.push(`${entitlementLabel(ruleEntitlement(e, {}))} of "${systemName ?? e.systemIdentifier}": not an entitlement here`);
                }
            }
            const condition = conditionHere(rule.condition ?? null, ctx.systems, notes, ctx);
            const wanted = { name: rule.name, description: rule.description ?? '', categories: rule.categories ?? [], condition, entitlements };
            const current = match ? await fetchFromGateway(RULE_PATH(match.ruleId)) : null;
            // Its latest state: the draft, when it has one (a save replaces it)
            const latest = current?.hasDraft && isPlainObject(current.draft)
                ? { condition: current.draft.condition ?? current.condition, entitlements: current.draft.entitlements ?? current.entitlements }
                : current;
            const draftChanges = !current ? [] : [...keyChanges(wanted, latest, ['condition']),
                ...entitlementChanges(entitlements, latest.entitlements, ctx.systems)];
            if (current?.hasDraft && draftChanges.length) notes.push('the rule has an unpublished draft: the import replaces it');
            const changes = !current ? ['a new rule, saved as a draft']
                : [...keyChanges(wanted, current, ['name', 'description', 'categories']).map(c => `${c} (takes effect right away, not as a draft)`),
                    ...draftChanges];
            return { wanted, current, changes, problems, notes };
        },
        async write(plan) {
            let ruleId = plan.current?.ruleId;
            if (!ruleId) {
                ruleId = idIn(await sendToGateway(`${RULES_PATH}/add`, 'PUT', {}), 'ruleId', 'id');
                if (!ruleId) throw new Error('HelloID did not say which rule it made.');
            }
            let rule = await fetchFromGateway(RULE_PATH(ruleId));
            // Name, description and categories are saved apart (as HelloID does)
            if (!plan.current || !sameJson(['name', 'description', 'categories'].map(k => rule[k]),
                ['name', 'description', 'categories'].map(k => plan.wanted[k]))) {
                await sendToGateway(`${RULES_PATH}/${encodeURIComponent(ruleId)}/general`, 'PUT', { ...rule, ...plan.wanted });
                rule = await fetchFromGateway(RULE_PATH(ruleId));
            }
            await sendToGateway(RULES_PATH, 'POST', { ...rule, ...plan.wanted });
        },
        async backup(match, ctx) {
            const rule = await fetchFromGateway(RULE_PATH(match.ruleId));
            const ids = [...new Set((rule.entitlements ?? []).map(e => e.systemIdentifier))];
            return { ...exportHeader('businessRule'), ruleId: rule.ruleId, name: rule.name, rule,
                systems: ids.map(id => ({ systemId: id, displayName: ctx.systems.nameOf(id) })) };
        },
    };

    // Toxic policies: the entitlements by their system, type and name
    const TOXIC_PATH = '/service/rules/api/toxic-combinations';
    const TOXIC_IMPORT = {
        contents: 'toxicPolicy',
        title: 'Import toxic policies',
        plural: 'Toxic policies',
        finishNote: 'New toxic policies are DISABLED. Check them, and enable them yourself.',
        valid: (data) => isPlainObject(data.policy) && typeof data.policy.name === 'string',
        context: RULE_IMPORT.context,
        list: async () => rowsOf(await fetchFromGateway(`${TOXIC_PATH}?take=${SETTINGS.fetchAllTake}`)),
        item: (data) => data.policy,
        idOf: (policy) => policy?.toxicCombinationId,
        nameOf: (policy) => policy?.name,
        async prepare(data, match, ctx) {
            const policy = data.policy;
            const problems = [];
            const notes = [];
            const map = (ids) => (ids ?? []).map(id => {
                const e = (data.entitlements ?? []).find(x => x?.entitlementId === id) ?? { entitlementId: id };
                const systemName = fileSystemName(data, e.systemIdentifier);
                const found = ctx.entitlement(e, systemName);
                if (!found && ctx.pending?.('system', systemName)) {
                    ctx.need?.(systemName);
                    const note = `the entitlements of "${systemName}" are linked after it is made`;
                    if (!notes.includes(note)) notes.push(note);
                } else if (!found) problems.push(`${e.displayName ? entitlementLabel(ruleEntitlement(e, {})) : `entitlement ${id}`}` +
                    `${systemName ? ` of "${systemName}"` : ''}: not an entitlement here`);
                return found?.entitlementId ?? null;
            }).filter(Boolean);
            const wanted = {
                name: policy.name,
                description: policy.description ?? '',
                enabled: match ? policy.enabled === true : false,
                type: policy.type,
                inputObjectIds: map(policy.inputObjectIds),
                outputObjectIds: map(policy.outputObjectIds),
            };
            const changes = !match ? ['a new toxic policy, disabled']
                : keyChanges(wanted, match, ['name', 'description', 'enabled', 'type', 'inputObjectIds', 'outputObjectIds']);
            return { wanted, changes, problems, notes };
        },
        async write(plan) {
            const id = plan.match?.toxicCombinationId ?? idIn(await sendToGateway(TOXIC_PATH, 'PUT', {}), 'toxicCombinationId', 'id');
            if (!id) throw new Error('HelloID did not say which toxic policy it made.');
            await sendToGateway(`${TOXIC_PATH}/configuration`, 'POST', { toxicCombinationId: id, ...plan.wanted });
        },
        async backup(match, ctx) {
            const ids = [...new Set([...(match.inputObjectIds ?? []), ...(match.outputObjectIds ?? [])])];
            const entitlements = !ids.length ? [] : rowsOf(await fetchFromGateway(`${TOXIC_PATH}/entitlements/by-ids?` +
                ids.map(id => `entitlementIds=${encodeURIComponent(id)}`).join('&')).catch(() => []));
            const systems = [...new Set(entitlements.map(e => e.systemIdentifier))];
            return { ...exportHeader('toxicPolicy'), toxicCombinationId: match.toxicCombinationId, name: match.name, policy: match,
                entitlements, systems: systems.map(id => ({ systemId: id, displayName: ctx.systems.nameOf(id) })) };
        },
    };

    // Custom events of the notifications: their system by ID or name
    const CUSTOM_EVENTS_PATH = '/service/notifications/api/custom-events';
    const CUSTOM_EVENT_IMPORT = {
        contents: 'customEvent',
        title: 'Import custom events',
        plural: 'Custom events',
        valid: (data) => isPlainObject(data.customEvent) && typeof data.customEvent.name === 'string',
        context: async () => ({ systems: await systemDirectory() }),
        list: async () => rowsOf(await fetchFromGateway(`${CUSTOM_EVENTS_PATH}?take=${SETTINGS.fetchAllTake}`)),
        item: (data) => data.customEvent,
        idOf: (event) => event?.customEventId,
        nameOf: (event) => event?.name,
        async prepare(data, match, ctx) {
            const event = data.customEvent;
            const system = event.systemId ? ctx.systems.find(event.systemId, data.systemName) : null;
            const notes = [];
            if (event.systemId && !system) {
                if (!ctx.pending?.('system', data.systemName)) {
                    return { blocked: `its system "${data.systemName ?? event.systemId}" is not in this HelloID environment` };
                }
                ctx.need?.(data.systemName);
                notes.push(`after system "${data.systemName}" is made`);
            }
            const wanted = { name: event.name, systemId: system?.systemId ?? null, action: event.action, conditions: event.conditions ?? [] };
            const changes = !match ? ['a new custom event'] : keyChanges(wanted, match, ['name', 'systemId', 'action', 'conditions']);
            return { wanted, changes, problems: [], notes };
        },
        async write(plan) {
            const id = plan.match?.customEventId ?? idIn(await sendToGateway(CUSTOM_EVENTS_PATH, 'POST', {}), 'customEventId', 'id');
            if (!id) throw new Error('HelloID did not say which custom event it made.');
            await sendToGateway(`${CUSTOM_EVENTS_PATH}/${encodeURIComponent(id)}`, 'POST', { customEventId: id, ...plan.wanted, isValid: null });
        },
        backup: async (match, ctx) => ({ ...exportHeader('customEvent'), customEventId: match.customEventId, name: match.name,
            systemName: ctx.systems.nameOf(match.systemId), customEvent: match }),
    };

    // Schedules of the snapshots: the hour in UTC, as in the file; their
    // tasks' systems by ID or name
    const SCHEDULE_PATH = '/service/scheduler/api/schedule';
    // The hour in a time zone at a UTC hour (today), and its offset
    function hourInZone(zone, utcHour) {
        const at = new Date();
        at.setUTCHours(utcHour, 0, 0, 0);
        let local = utcHour;
        try {
            local = Number(new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', hourCycle: 'h23' })
                .formatToParts(at).find(p => p.type === 'hour')?.value ?? utcHour) % 24;
        } catch { /* unknown zone: UTC */ }
        return { local, offset: ((local - utcHour + 36) % 24) - 12 };
    }
    const SCHEDULE_IMPORT = {
        contents: 'schedule',
        title: 'Import schedules',
        plural: 'Schedules',
        limit: 3, // HelloID allows no more
        finishNote: 'New schedules are DISABLED. Check them, and enable them yourself.',
        valid: (data) => isPlainObject(data.schedule) && typeof data.schedule.name === 'string',
        context: async () => ({ systems: await systemDirectory() }),
        list: async () => rowsOf(await fetchFromGateway(`${SCHEDULE_PATH}?timeZone=${encodeURIComponent(browserZone())}`)),
        item: (data) => data.schedule,
        idOf: (schedule) => schedule?.scheduleId,
        nameOf: (schedule) => schedule?.name,
        async prepare(data, match, ctx) {
            const schedule = data.schedule;
            const problems = [];
            const notes = [];
            const tasks = (schedule.tasks ?? []).filter(isPlainObject).map(task => {
                if (!task.systemId) return { type: task.type };
                const name = fileSystemName(data, task.systemId);
                const system = ctx.systems.find(task.systemId, name);
                if (!system && ctx.pending?.('system', name)) {
                    ctx.need?.(name);
                    notes.push(`the task for "${name}" is set after that system is made`);
                    return null;
                }
                if (!system) problems.push(`the task for "${name ?? task.systemId}": that system is not in this HelloID environment`);
                return system ? { type: task.type, systemId: system.systemId } : null;
            }).filter(Boolean);
            const wanted = {
                name: schedule.name,
                enabled: match ? schedule.enabled === true : false,
                useSpecificTimeZone: schedule.useSpecificTimeZone === true,
                selectedTimeZone: schedule.selectedTimeZone ?? null,
                observeDst: schedule.observeDst === true,
                hourOfDayUtc: schedule.hourOfDayUtc,
                tasks,
            };
            const current = match && { ...match, tasks: (match.tasks ?? []).map(t => (t.systemId ? { type: t.type, systemId: t.systemId } : { type: t.type })) };
            const changes = !match ? ['a new schedule, disabled']
                : keyChanges(wanted, current, ['name', 'enabled', 'useSpecificTimeZone', 'selectedTimeZone', 'observeDst', 'hourOfDayUtc', 'tasks']);
            return { wanted, changes, problems, notes };
        },
        async write(plan) {
            const zone = plan.wanted.useSpecificTimeZone && plan.wanted.selectedTimeZone ? plan.wanted.selectedTimeZone : browserZone();
            const { local, offset } = hourInZone(zone, plan.wanted.hourOfDayUtc);
            await sendToGateway(SCHEDULE_PATH, 'POST', {
                // (HelloID's own page makes the ID of a new one)
                scheduleId: plan.match?.scheduleId ?? crypto.randomUUID(),
                ...plan.wanted,
                lastRunTime: plan.match?.lastRunTime ?? null,
                hourOfDayLocal: local,
                timezoneOffsetHours: offset,
            });
        },
        backup: async (match, ctx) => ({ ...exportHeader('schedule'), scheduleId: match.scheduleId, name: match.name,
            timeZone: browserZone(), schedule: match,
            systems: [...new Set((match.tasks ?? []).map(t => t.systemId).filter(Boolean))]
                .map(id => ({ systemId: id, displayName: ctx.systems.nameOf(id) })) }),
    };

    const ITEM_IMPORTS = [RULE_IMPORT, TOXIC_IMPORT, CUSTOM_EVENT_IMPORT, SCHEDULE_IMPORT];

    // --- Settings pages ---
    // A settings page: the user ticks the parts to import. A type:
    //   contents, title, valid(data)
    //   load(): the page as it is here (an export file of it: the backup)
    //   plan(data, current, ctx): { parts: [{ key, label, changes,
    //           checked }], notes, steps(chosen) -> [{ name, run }] }
    async function importSetting(type, data) {
        const ctx = { systems: await systemDirectory() };
        const current = await type.load(ctx);
        const plan = await type.plan(data, current, ctx);
        const parts = plan.parts.filter(p => p.changes.length);
        const notes = plan.notes.length ? warn(`\n\n${plan.notes.map(n => `Note: ${n}`).join('\n')}`) : '';
        const header = `File: export from ${data.exportedFrom ?? '?'}, ${data.exportedAt ?? '?'}`;
        if (!parts.length) {
            await showDialog(type.title, `${header}\n\nThis HelloID environment already has the settings of the file.${notes}`);
            return true;
        }
        const answer = await chooseImport(type.title, {
            intro: header + notes,
            groups: [{ title: 'What to import', items: parts.map(p => ({ key: p.key, label: p.label,
                detail: `${p.changes.length} change${p.changes.length === 1 ? '' : 's'}`, checked: p.checked })) }],
        });
        if (!answer) return false;
        const chosen = parts.filter(p => answer.chosen.has(p.key));
        if (!chosen.length) return false;
        if (!await showDialog(type.title, chosen.map(p => `${p.label}:\n${p.changes.map(c => `  - ${c}`).join('\n')}`).join('\n\n') +
            '\n\nA backup of the settings here is downloaded first.', { confirm: true })) return false;
        downloadFile(JSON.stringify(current, null, 2), `${type.label} - backup before import - ${isoDate()}.json`);

        const steps = plan.steps(new Set(chosen.map(p => p.key)));
        const progress = showProgress(type.title, steps.map(s => s.name));
        let index = 0;
        try {
            for (const step of steps) {
                progress.set(index, 'busy');
                await step.run();
                progress.set(index++, 'done');
            }
        } catch (e) {
            progress.set(index, 'failed');
            await progress.finish(error(`Import failed: ${e?.message ?? e}`) +
                '\n\nThe steps before it were done; the ones after it were not.');
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish('Import finished.\n\nThe page reloads when you close this message.');
        reloadAfterImport();
        return true;
    }

    // Source > Configuration: primary contract, primary manager and display
    // name (one request), and the custom fields (added and changed by name).
    // HelloID saves the whole list of fields, and deletes what is not in
    // it: fields that are only here stay, unless deleting them is ticked.
    const CALCULATED_LAYERS_PATH = '/service/provisioning-integration/api/calculatedlayers';
    const CUSTOM_FIELDS_PATH = '/service/provisioning-integration/api/customfields';
    const LAYER_PARTS = [
        { key: 'primaryContractConfiguration', label: 'Primary contract' },
        { key: 'primaryManagerConfiguration', label: 'Primary manager' },
        { key: 'displayNameConfiguration', label: 'Display name' },
    ];
    const SOURCE_CONFIGURATION_IMPORT = {
        contents: 'sourceConfiguration',
        title: 'Import source configuration',
        label: 'Source configuration',
        valid: (data) => isPlainObject(data.calculatedLayers) || Array.isArray(data.customFields),
        load: async () => ({ ...exportHeader('sourceConfiguration'),
            calculatedLayers: await fetchFromGateway(`${CALCULATED_LAYERS_PATH}/config`),
            customFields: await fetchFromGateway(CUSTOM_FIELDS_PATH) }),
        plan(data, current) {
            const layers = isPlainObject(data.calculatedLayers) ? data.calculatedLayers : {};
            const fileFields = (Array.isArray(data.customFields) ? data.customFields : []).filter(f => f?.name);
            const hereFields = Array.isArray(current.customFields) ? current.customFields : [];
            const inFile = (field) => fileFields.find(f => f.name === field.name);
            // The whole list to save: update: the file's changes and new
            // fields; remove: without the fields only this environment has
            const fields = (update, remove) => [
                ...hereFields.filter(field => !remove || inFile(field)).map(field => ({ ...field,
                    ...(update && inFile(field) ? { displayName: inFile(field).displayName, type: inFile(field).type } : {}), selected: false })),
                ...(!update ? [] : fileFields.filter(f => !hereFields.some(h => h.name === f.name)).map(f => ({
                    // (HelloID's own page makes the ID of a new one)
                    customFieldIdentifier: crypto.randomUUID(), type: f.type, name: f.name, displayName: f.displayName, selected: false,
                }))),
            ];
            const fieldChanges = fileFields.flatMap(f => {
                const field = hereFields.find(h => h.name === f.name);
                if (!field) return [`custom field "${f.name}" (new)`];
                return keyChanges(f, field, ['displayName', 'type']).map(c => `custom field "${f.name}": ${c}`);
            });
            const onlyHere = hereFields.filter(h => !fileFields.some(f => f.name === h.name));
            return {
                parts: [
                    ...LAYER_PARTS.filter(p => p.key in layers).map(p => ({ ...p,
                        changes: sameJson(layers[p.key], current.calculatedLayers?.[p.key]) ? [] : [p.label.toLowerCase()] })),
                    { key: 'customFields', label: 'Custom fields', changes: fieldChanges },
                    { key: 'removeFields', label: 'Delete the custom fields that the file does not have',
                        changes: onlyHere.map(h => `delete custom field "${h.name}" (its values are lost)`),
                        // ("Overwrite all" asks this one apart)
                        optIn: { section: 'Custom fields that only this environment has', options: [
                            { value: true, label: 'Delete them', description: 'The fields are deleted, and their values are lost.' },
                            { value: false, label: 'Keep them', description: 'The fields stay as they are.' },
                        ] } },
                ],
                notes: [],
                steps: (chosen) => [
                    ...(LAYER_PARTS.some(p => chosen.has(p.key)) ? [{
                        name: LAYER_PARTS.filter(p => chosen.has(p.key)).map(p => p.label).join(', '),
                        run: () => sendToGateway(CALCULATED_LAYERS_PATH, 'POST', Object.fromEntries(LAYER_PARTS.map(p =>
                            [p.key, chosen.has(p.key) ? layers[p.key] : current.calculatedLayers?.[p.key]]))),
                    }] : []),
                    ...(chosen.has('customFields') || chosen.has('removeFields') ? [{ name: 'Custom fields',
                        run: () => sendToGateway(CUSTOM_FIELDS_PATH, 'POST', fields(chosen.has('customFields'), chosen.has('removeFields'))) }] : []),
                ],
            };
        },
    };

    // Source > Aggregation: the settings of automatic aggregation
    const AGGREGATION_PATH = '/service/provisioning-pipeline/api/aggregation/automatic/configuration';
    const AGGREGATION_IMPORT = {
        contents: 'aggregationConfiguration',
        title: 'Import aggregation configuration',
        label: 'Aggregation configuration',
        valid: (data) => isPlainObject(data.configuration?.configuration),
        load: async () => ({ ...exportHeader('aggregationConfiguration'), configuration: await fetchFromGateway(AGGREGATION_PATH) }),
        plan(data, current) {
            const wanted = data.configuration.configuration;
            const here = current.configuration?.configuration ?? {};
            return {
                parts: [{ key: 'aggregation', label: 'Automatic aggregation and suggestions',
                    changes: keyChanges(wanted, here, Object.keys(wanted)) }],
                notes: [],
                steps: () => [{ name: 'Automatic aggregation and suggestions', run: () => sendToGateway(AGGREGATION_PATH, 'POST',
                    { configuration: wanted, redetermineSuggestionsStatus: current.configuration?.redetermineSuggestionsStatus ?? null }) }],
            };
        },
    };

    // The person lifecycle: the days before each event
    const LIFECYCLE_PATH = '/service/provisioning-pipeline/api/person-lifecycle';
    const LIFECYCLE_IMPORT = {
        contents: 'personLifecycle',
        title: 'Import person lifecycle',
        label: 'Person lifecycle',
        valid: (data) => Array.isArray(data.configuration),
        load: async () => ({ ...exportHeader('personLifecycle'), configuration: await fetchFromGateway(LIFECYCLE_PATH) }),
        plan(data, current) {
            const wanted = data.configuration.filter(isPlainObject);
            const here = Array.isArray(current.configuration) ? current.configuration : [];
            const changes = [...new Set([...wanted, ...here].map(c => c.eventType))].flatMap(type => {
                const mine = wanted.find(c => c.eventType === type);
                const theirs = here.find(c => c.eventType === type);
                return sameJson(mine?.daysBefore, theirs?.daysBefore) ? []
                    : [`event ${type}: days before ${theirs?.daysBefore ?? '-'} -> ${mine?.daysBefore ?? '-'}`];
            });
            return {
                parts: [{ key: 'lifecycle', label: 'Days before the events', changes }],
                notes: [],
                steps: () => [{ name: 'Person lifecycle', run: () => sendToGateway(LIFECYCLE_PATH, 'POST', { configurations: wanted }) }],
            };
        },
    };

    // Persons excluded from provisioning: found by ID, else by external ID.
    // Persons excluded here that the file doesn't have are only included
    // again when that is ticked.
    const VAULT_PERSONS_PATH = (included) => '/service/provisioning-integration/api/vault/latest/persons' +
        `?skip=0&take=${SETTINGS.fetchAllTake}&search=&includedOnly=${included}&excludedOnly=${!included}`;
    const PERSON_PATH = (action, id) => `/service/provisioning-integration/api/vault/latest/person/${action}?personId=${encodeURIComponent(id)}`;
    const EXCLUDED_PERSONS_IMPORT = {
        contents: 'excludedPersons',
        title: 'Import excluded persons',
        label: 'Excluded persons',
        valid: (data) => Array.isArray(data.persons),
        load: async () => ({ ...exportHeader('excludedPersons'), persons: rowsOf(await fetchFromGateway(VAULT_PERSONS_PATH(false))) }),
        async plan(data, current) {
            const excluded = current.persons;
            const included = rowsOf(await fetchFromGateway(VAULT_PERSONS_PATH(true)));
            const matches = (a, b) => a.personId === b.personId || (a.externalId && a.externalId === b.externalId);
            const label = (p) => `${p.displayName ?? '?'}${p.externalId && !String(p.displayName).includes(p.externalId) ? ` (${p.externalId})` : ''}`;
            const fileOnes = data.persons.filter(isPlainObject);
            const toExclude = [];
            const notHere = [];
            fileOnes.forEach(p => {
                if (excluded.some(e => matches(e, p))) return;
                const found = included.find(i => i.personId === p.personId) ?? included.find(i => p.externalId && i.externalId === p.externalId);
                if (found) toExclude.push(found);
                else notHere.push(label(p));
            });
            const toInclude = excluded.filter(e => !fileOnes.some(p => matches(e, p)));
            return {
                parts: [
                    { key: 'exclude', label: 'Exclude the persons of the file', changes: toExclude.map(p => `exclude ${label(p)}`) },
                    // ("Overwrite all" does this without asking: the environment as in the file)
                    { key: 'include', label: 'Include again the persons excluded here that the file does not have',
                        changes: toInclude.map(p => `include ${label(p)}`) },
                ],
                notes: notHere.length ? [`not in this HelloID environment, so not excluded: ${notHere.join(', ')}`] : [],
                steps: (chosen) => [
                    ...(chosen.has('exclude') ? toExclude.map(p => ({ name: `Exclude ${label(p)}`,
                        run: () => sendToGateway(PERSON_PATH('exclude', p.personId), 'PUT', {}) })) : []),
                    ...(chosen.has('include') ? toInclude.map(p => ({ name: `Include ${label(p)}`,
                        run: () => sendToGateway(PERSON_PATH('include', p.personId), 'PUT', {}) })) : []),
                ],
            };
        },
    };

    // Reconciliation: the schedule, and the automatic actions per system
    // (systems by ID or name). The exclusions can't be imported: HelloID
    // makes those from the reports.
    const RECONCILIATION_SCHEDULE_PATH = '/service/scheduler/api/schedule/reconciliation/configuration';
    const RECONCILIATION_SYSTEMS_PATH = '/service/reconciliation/api/report/system-configuration';
    const RECONCILIATION_SCHEDULE_KEYS = ['enabled', 'scheduledOnDay', 'scheduledOnHour'];
    const RECONCILIATION_IMPORT = {
        contents: 'reconciliationConfiguration',
        title: 'Import reconciliation configuration',
        label: 'Reconciliation configuration',
        valid: (data) => isPlainObject(data.schedule) || Array.isArray(data.systemConfiguration),
        load: async (ctx) => {
            const [schedule, systemConfiguration, exclusions] = await Promise.all([
                fetchFromGateway(RECONCILIATION_SCHEDULE_PATH),
                fetchFromGateway(RECONCILIATION_SYSTEMS_PATH),
                sendToGateway('/service/reconciliation/api/exclusions?forBulkActions=false', 'POST',
                    { search: '', filters: [], skip: 0, take: SETTINGS.fetchAllTake }).catch(() => null),
            ]);
            const ids = rowsOf(systemConfiguration).map(s => s.systemId);
            return { ...exportHeader('reconciliationConfiguration'), schedule, systemConfiguration, exclusions,
                systems: ids.map(id => ({ systemId: id, displayName: ctx.systems.nameOf(id) })) };
        },
        plan(data, current, ctx) {
            const notes = [];
            const schedule = isPlainObject(data.schedule) ? data.schedule : null;
            const here = rowsOf(current.systemConfiguration);
            const wanted = [];
            const later = []; // (systems made earlier in this "Overwrite all": added when this is written)
            (Array.isArray(data.systemConfiguration) ? data.systemConfiguration : []).filter(isPlainObject).forEach(entry => {
                const name = fileSystemName(data, entry.systemId);
                const system = ctx.systems.find(entry.systemId, name);
                if (!system && ctx.pending?.('system', name)) {
                    ctx.need?.(name);
                    later.push(`"${name}" (new, after it is made)`);
                } else if (!system) notes.push(`"${name ?? entry.systemId}" is not in this HelloID environment: left out`);
                else wanted.push({ ...entry, systemId: system.systemId });
            });
            const nameOf = (id) => `"${ctx.systems.nameOf(id) ?? id}"`;
            const actions = ['automaticAccountCreate', 'automaticAccountEnable', 'automaticPermissionAdd'];
            const systemChanges = [
                ...later,
                ...wanted.flatMap(w => {
                    const h = here.find(x => x.systemId === w.systemId);
                    return !h ? [`${nameOf(w.systemId)} (new)`] : keyChanges(w, h, actions).map(c => `${nameOf(w.systemId)}: ${c}`);
                }),
                ...here.filter(h => !wanted.some(w => w.systemId === h.systemId)).map(h => `${nameOf(h.systemId)} (removed)`),
            ];
            const exclusions = rowsOf(data.exclusions);
            if (exclusions.length) notes.push(`the ${exclusions.length} exclusion(s) of the file can't be imported: HelloID makes them from the reports`);
            return {
                parts: [
                    ...(schedule ? [{ key: 'schedule', label: 'Schedule',
                        changes: keyChanges(schedule, current.schedule, RECONCILIATION_SCHEDULE_KEYS) }] : []),
                    ...(Array.isArray(data.systemConfiguration) ? [{ key: 'systems', label: 'Systems and their automatic actions', changes: systemChanges }] : []),
                ],
                notes,
                steps: (chosen) => {
                    const source = chosen.has('schedule') ? schedule : current.schedule;
                    const systems = chosen.has('systems') ? wanted : here;
                    return [
                        ...(chosen.has('systems') ? here.filter(h => !wanted.some(w => w.systemId === h.systemId)).map(h => ({
                            name: `Remove ${nameOf(h.systemId)}`,
                            run: () => sendToGateway(`${RECONCILIATION_SYSTEMS_PATH}/${encodeURIComponent(h.systemId)}`, 'DELETE'),
                        })) : []),
                        { name: 'Schedule and systems', run: () => sendToGateway(RECONCILIATION_SCHEDULE_PATH, 'POST', {
                            ...Object.fromEntries(RECONCILIATION_SCHEDULE_KEYS.map(k => [k, source?.[k] ?? null])),
                            enabled: source?.enabled === true,
                            clientTimeZone: browserZone(),
                            scheduleStatus: null,
                            scheduledOn: null,
                            selectedSystems: systems.map(s => s.systemId),
                        }) },
                        ...(chosen.has('systems') ? [{ name: 'Automatic actions per system',
                            run: () => sendToGateway(RECONCILIATION_SYSTEMS_PATH, 'POST', wanted.map(w => ({
                                systemId: w.systemId, ...Object.fromEntries(actions.map(a => [a, w[a] === true])) }))) }] : []),
                    ];
                },
            };
        },
    };

    const SETTING_IMPORTS = [SOURCE_CONFIGURATION_IMPORT, AGGREGATION_IMPORT, LIFECYCLE_IMPORT, EXCLUDED_PERSONS_IMPORT, RECONCILIATION_IMPORT];

    // --- Service Automation: the client ---
    // The objects of the admin pages (products, forms, variables and so
    // on) are on four kinds of servers: the portal (JSON, or forms of its
    // older pages), the Service Automation API server, and the server of
    // the dynamic forms. The portal says where the other two are; a token
    // is only sent there, and is only kept while something runs.
    // What has another shape than expected is an error: nothing is
    // written then.
    const SA_PAGE_SIZE = 1000;
    const SA_MAX_PAGES = 200;
    const SA_BATCH = 8; // reads at the same time
    const SA_GUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
    const isGuid = (v) => typeof v === 'string' && SA_GUID.test(v) && v !== '00000000-0000-0000-0000-000000000000';
    const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a !== '' && a.toLowerCase() === b.toLowerCase();
    const sameName = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim() !== '' &&
        a.trim().toLowerCase() === b.trim().toLowerCase();

    // The value of the header AngularAntiForgeryToken, which HelloID's own
    // pages send with everything they save as JSON: that of a cookie of the
    // portal. Read for each save, as HelloID may change it; not kept or
    // logged, and only sent to the portal and the servers it gave.
    const ANTI_FORGERY_COOKIE = 'XSRF-FORM-TOKEN';
    function getAntiForgeryToken() {
        const cookie = document.cookie.split(';').map(c => c.trim()).find(c => c.startsWith(`${ANTI_FORGERY_COOKIE}=`));
        let token = '';
        try { token = decodeURIComponent(cookie?.slice(ANTI_FORGERY_COOKIE.length + 1) ?? ''); } catch { /* not as expected */ }
        if (!/^[\x21-\x7e]+$/.test(token)) {
            throw new Error(`the anti-forgery token of HelloID (cookie ${ANTI_FORGERY_COOKIE}) is not here or not as expected. Reload the page, ` +
                            'sign in again if needed, and try again. Nothing was saved');
        }
        return token;
    }
    const antiForgeryHeader = () => ({ AngularAntiForgeryToken: getAntiForgeryToken() });

    // What an answer has in it: some have { Success, Message, Data }
    // around it, some don't
    function saData(answer, what) {
        if (!isPlainObject(answer) || !('Success' in answer)) return answer;
        if (answer.Success !== true) {
            const message = typeof answer.Message === 'string' ? answer.Message.slice(0, 300) : '';
            throw new Error(`HelloID refused ${what}${message ? `: ${message}` : ''}`);
        }
        return answer.Data;
    }
    const isHtml = (text) => /^\s*<(!doctype|html)/i.test(text);
    async function saJson(response, what) {
        if (!response.ok) throw new Error(`HelloID answered ${response.status} for ${what}`);
        let answer;
        try { answer = JSON.parse(await response.text()); } catch { throw new Error(`HelloID's answer for ${what} could not be read`); }
        return saData(answer, what);
    }
    // The answer of a save: JSON, or a text, or nothing. (Not its text when
    // it failed: what was sent may be in it.)
    async function saSaved(response, what) {
        const text = await response.text().catch(() => '');
        let answer = text;
        try { answer = JSON.parse(text); } catch { /* not JSON, also when it went well */ }
        if (!response.ok) {
            const message = isPlainObject(answer) && typeof answer.Message === 'string' ? `: ${answer.Message.slice(0, 300)}`
                // (a text only: HelloID says what is wrong; not for variables, as their value could be in it)
                : typeof answer === 'string' && answer !== text && !/variable/i.test(what) ? `: ${answer.slice(0, 300)}` : '';
            throw new Error(`HelloID answered ${response.status} for ${what}${message}`);
        }
        if (typeof answer === 'string' && isHtml(answer)) throw new Error(`HelloID answered with a page for ${what} (signed out?)`);
        return saData(answer, what);
    }

    // The rows in an answer, and how many there are in all (null: it
    // doesn't say, so these are all)
    function saRowsIn(answer, what) {
        if (Array.isArray(answer)) return { rows: answer, total: null };
        if (isPlainObject(answer) && Array.isArray(answer.data)) {
            if (Number.isInteger(answer.total)) return { rows: answer.data, total: answer.total };
        }
        throw new Error(`HelloID's answer for ${what} is not as expected`);
    }
    // All rows of a list, read in pages. A list that can't be read in full
    // is an error: what is missing in it would be made again.
    async function saAllRows(what, readPage) {
        const all = [];
        for (let page = 0; page < SA_MAX_PAGES; page++) {
            const { rows, total } = saRowsIn(await readPage(all.length, page + 1), what);
            all.push(...rows);
            if (total === null || all.length >= total) {
                if (!all.every(isPlainObject)) throw new Error(`HelloID's answer for ${what} is not as expected`);
                return all;
            }
            if (!rows.length) break;
        }
        throw new Error(`${what} could not be read in full`);
    }
    async function inBatches(items, work) {
        const results = [];
        for (let i = 0; i < items.length; i += SA_BATCH) results.push(...await Promise.all(items.slice(i, i + SA_BATCH).map(work)));
        return results;
    }

    // The controls of a form as a browser would send them, with the hidden
    // twins of checkboxes
    function formControls(form) {
        return [...form.elements].filter(el => el.name && !el.disabled && /^(input|select|textarea)$/i.test(el.tagName)).flatMap(el => {
            const type = /^input$/i.test(el.tagName) ? String(el.getAttribute('type') ?? 'text').toLowerCase() : el.tagName.toLowerCase();
            if (['submit', 'button', 'reset', 'image'].includes(type)) return [];
            if (type === 'select') {
                return [{ name: el.name, type, values: [...el.selectedOptions].map(o => o.value), options: [...el.options].map(o => o.value) }];
            }
            if (['checkbox', 'radio'].includes(type)) {
                return [{ name: el.name, type, value: el.hasAttribute('value') ? el.getAttribute('value') : 'on', checked: el.hasAttribute('checked') }];
            }
            return [{ name: el.name, type, value: type === 'file' ? '' : el.value }];
        });
    }
    // The value of one field: whether a checkbox is ticked, else its text
    // (undefined: the form has no such field)
    function formValue(form, name) {
        const own = form.controls.filter(c => c.name === name);
        const box = own.filter(c => c.type === 'checkbox');
        const radios = own.filter(c => c.type === 'radio');
        if (box.length === 1 && own.every(c => c === box[0] || c.type === 'hidden')) return box[0].checked;
        if (radios.length) return radios.find(c => c.checked)?.value ?? '';
        if (own.length === 1 && own[0].type === 'select') return own[0].values[0] ?? '';
        return own.length === 1 ? own[0].value.replace(/\r\n?/g, '\n') : undefined;
    }
    function setFormValue(form, name, value) {
        const own = form.controls.filter(c => c.name === name);
        const now = formValue(form, name);
        const unknown = () => new Error(`HelloID's page has no field "${name}" as expected`);
        if (now === undefined || (typeof now === 'boolean') !== (typeof value === 'boolean')) throw unknown();
        if (typeof now === 'boolean') {
            own.find(c => c.type === 'checkbox').checked = value;
        } else if (own.some(c => c.type === 'radio')) {
            if (!own.some(c => c.value === value)) throw unknown();
            own.forEach(c => { c.checked = c.value === value; });
        } else if (own[0].type === 'select') {
            if (!own[0].options.includes(value)) throw unknown();
            own[0].values = [value];
        } else {
            own[0].value = String(value ?? '');
        }
    }
    // [name, value, isFile], in the order of the form
    const formEntries = (form) => form.controls.flatMap(c => (c.type === 'select' ? c.values.map(v => [c.name, v, false])
        : ['checkbox', 'radio'].includes(c.type) && !c.checked ? []
        : [[c.name, c.type === 'file' ? '' : c.value.replace(/\r\n?|\n/g, '\r\n'), c.type === 'file']]));

    const REQUEST_TOKEN = '__RequestVerificationToken';
    function createSaClient() {
        const gateways = new Map(); // module -> session
        let formsServer = null;
        const what = (path) => path.split('?')[0];
        const gatewayFor = (module) => {
            if (!gateways.has(module)) {
                gateways.set(module, serviceOrigin(module).then(origin => ({ origin, token: null, tokenTime: 0 })));
            }
            return gateways.get(module);
        };
        // The portal's address of the dynamic forms server
        const formsFor = () => (formsServer ??= (async () => {
            const answer = await saJson(await fetchFromPortal('/server/v2/bootstrap', 'the portal\'s settings'), 'the portal\'s settings');
            const path = answer?.applicationSettings?.dynamicFormsServicePath;
            let url = null;
            try { url = typeof path === 'string' ? new URL(path) : null; } catch { /* not an address */ }
            if (url?.protocol !== 'https:' || url.username || url.password) {
                throw new Error('HelloID did not give a secure address of the dynamic forms server');
            }
            return { origin: url.origin, base: url.pathname.replace(/\/+$/, ''), token: null, tokenTime: 0 };
        })());
        const send = async (session, path, method, body) => {
            refuseMasked(body, `${method} ${what(path)}`);
            const response = await fetchWithToken(session, path, {
                method,
                headers: { 'Content-Type': 'application/json', ...antiForgeryHeader() },
                body: JSON.stringify(body),
            }, { retried: false });
            return saSaved(response, `${method} ${what(path)}`);
        };
        const readWithToken = async (session, path) => saJson(await fetchWithToken(session, path, {}, { retried: false }), what(path));
        return {
            portal: async (path) => saJson(await fetchFromPortal(path, what(path)), what(path)),
            async sendToPortal(path, method, body) {
                refuseMasked(body, `${method} ${what(path)}`);
                const response = await origFetch.call(pageWindow, location.origin + path, {
                    method,
                    cache: 'no-store',
                    headers: { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/json', ...antiForgeryHeader() },
                    body: JSON.stringify(body),
                    credentials: 'same-origin',
                    redirect: 'error',
                });
                return saSaved(response, `${method} ${what(path)}`);
            },
            gateway: async (module, path) => readWithToken(await gatewayFor(module), path),
            sendToGateway: async (module, path, method, body) => send(await gatewayFor(module), path, method, body),
            async forms(path) {
                const session = await formsFor();
                return readWithToken(session, session.base + path);
            },
            async sendToForms(path, method, body) {
                const session = await formsFor();
                return send(session, session.base + path, method, body);
            },
            // The form of a page that has this field, with what is in it
            async readForm(path, field) {
                const response = await fetchFromPortal(path, what(path), 'text/html');
                if (!response.ok) throw new Error(`HelloID answered ${response.status} for ${what(path)}`);
                const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
                const forms = [...doc.querySelectorAll('form')].map(el => ({ el, controls: formControls(el) }))
                    .filter(form => [REQUEST_TOKEN, field].every(name => form.controls.some(c => c.name === name)));
                if (forms.length !== 1) throw new Error(`HelloID's page ${what(path)} does not have the form that is expected`);
                const [{ el, controls }] = forms;
                const url = new URL(el.getAttribute('action') || path, location.origin + path);
                if (String(el.getAttribute('method')).toLowerCase() !== 'post' || url.origin !== location.origin ||
                    url.pathname.replace(/\/+$/, '').toLowerCase() !== what(path).replace(/\/+$/, '').toLowerCase()) {
                    throw new Error(`The form of HelloID's page ${what(path)} is not as expected`);
                }
                // (the page puts the script of a form in its editor, not in its field)
                const editors = [...el.querySelectorAll('#editor')];
                return { path: url.pathname + url.search, controls, multipart: /multipart/i.test(el.getAttribute('enctype') ?? ''),
                    editor: editors.length === 1 ? editors[0].textContent : undefined };
            },
            // Sends a form as a browser would, with every field in it
            async sendForm(form) {
                form.controls.forEach(c => refuseMasked(c.type === 'select' ? c.values : c.value, `${what(form.path)}, field ${c.name}`));
                let body;
                if (form.multipart) {
                    body = new (pageWindow.FormData ?? FormData)();
                    formEntries(form).forEach(([name, value, isFile]) => {
                        if (isFile) body.append(name, new Blob([], { type: 'application/octet-stream' }), '');
                        else body.append(name, value);
                    });
                } else {
                    body = new URLSearchParams(formEntries(form).map(([name, value]) => [name, value])).toString();
                }
                const response = await origFetch.call(pageWindow, location.origin + form.path, {
                    method: 'POST',
                    cache: 'no-store',
                    headers: { Accept: 'text/html', ...(form.multipart ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
                    body,
                    credentials: 'same-origin',
                });
                const where = new URL(response.url);
                if (where.origin !== location.origin || !/^\/admin(\/|$)/i.test(where.pathname)) {
                    throw new Error(`HelloID sent us elsewhere after ${what(form.path)} (signed out?)`);
                }
                if (!response.ok) throw new Error(`HelloID answered ${response.status} for POST ${what(form.path)}`);
                if (response.redirected) return;
                // The same page again: with what is wrong in it?
                const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
                const wrong = [...doc.querySelectorAll('.field-validation-error, .validation-summary-errors')]
                    .map(el => el.textContent.trim()).filter(Boolean);
                if (wrong.length) throw new Error(`HelloID did not save it: ${wrong.join('; ').slice(0, 300)}`);
            },
        };
    }

    // --- Service Automation: what objects point at ---
    // GUIDs are given by HelloID, so they are others in another
    // environment. An export has the names of what an object points at
    // (references), and the import finds those here by GUID, else by name.
    const SA_PATHS = {
        variables: '/server/v2/variable/library',
        productCategories: '/admin/selfservice/categories',
        applicationCategories: '/Admin/ApplicationCategories',
        formCategories: '/service/delegatedform/api/delegatedformscategories',
        delegatedForms: '/service/delegatedform/api/delegatedform',
        workflows: '/service/product/api/approval-workflows',
        dynamicForms: '/api/v1/dynamicforms',
        products: '/server/v2/admin/products',
        powerShell: '/Admin/PowerShell',
        agentPools: '/server/v2/admin/agentpools',
    };
    const enc = encodeURIComponent;
    const kendoRows = (client, path) => saAllRows(path, (skip, page) => client.portal(
        `${path}?take=${SA_PAGE_SIZE}&skip=${skip}&page=${page}&pageSize=${SA_PAGE_SIZE}`));
    const nameOfAny = (name) => (isPlainObject(name) ? Object.entries(name).sort(([a], [b]) => (b.toLowerCase() === 'en') - (a.toLowerCase() === 'en'))
        .map(([, text]) => text).find(isFilled) : name);
    // Every row must have what it is known by
    function asExpected(rows, what, ...tests) {
        if (!rows.every(row => isPlainObject(row) && tests.every(test => test(row)))) throw new Error(`HelloID's answer for ${what} is not as expected`);
        return rows;
    }
    const applicationCategoryName = (c) => [c?.NameEN, c?.fields?.NameEN, ...(Array.isArray(c?.LocalizedNames) ? c.LocalizedNames.map(n => n?.Text) : []),
        ...['DE', 'NL', 'FR', 'IT', 'ES'].flatMap(l => [c?.[`Name${l}`], c?.fields?.[`Name${l}`]])].find(isFilled);
    const SA_LISTS = {
        variables: async (c) => asExpected(saRowsIn(await c.portal(SA_PATHS.variables), 'the variables').rows, 'the variables',
            v => isFilled(v.name), v => Number.isInteger(v.options)),
        productCategories: async (c) => asExpected(await kendoRows(c, `${SA_PATHS.productCategories}/getall`), 'the categories',
            r => isGuid(r.SelfServiceCategoryGUID), r => isPlainObject(r.Name)),
        applicationCategories: async (c) => asExpected(await kendoRows(c, '/admin/applicationcategories/getCategoriesAsync'), 'the application categories',
            r => isGuid(r.ApplicationCategoryGUID), r => isFilled(applicationCategoryName(r))),
        formCategories: async (c) => asExpected(await saAllRows('the categories', skip => c.gateway('delegated-forms',
            `${SA_PATHS.formCategories}/paged?search=&skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the categories', r => isGuid(r.id), r => isPlainObject(r.name)),
        delegatedForms: async (c) => asExpected(await saAllRows('the delegated forms', skip => c.gateway('delegated-forms',
            `${SA_PATHS.delegatedForms}/getallforgrid?search=&skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the delegated forms', r => isGuid(r.id)),
        workflows: async (c) => asExpected(await saAllRows('the approval workflows', skip => c.gateway('product',
            `${SA_PATHS.workflows}/overview?skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the approval workflows', r => isGuid(r.approvalWorkflowGUID)),
        dynamicForms: async (c) => asExpected(await saAllRows('the dynamic forms', skip => c.forms(
            `${SA_PATHS.dynamicForms}grid?search=&skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the dynamic forms', r => isGuid(r.dynamicFormGUID)),
        products: async (c) => asExpected(await saAllRows('the products', skip => c.portal(
            `${SA_PATHS.products}/overview?skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the products', r => isGuid(r.selfServiceProductGuid)),
        powerShell: async (c) => asExpected(await kendoRows(c, '/admin/powershell/getall'), 'the PowerShell scripts', r => isGuid(r.PowerShellGUID)),
        agentPools: async (c) => asExpected(saRowsIn(await c.portal(SA_PATHS.agentPools), 'the agent pools').rows, 'the agent pools', r => isGuid(r.agentPoolGUID)),
        dataSources: async (c) => asExpected(await saAllRows('the data sources', skip => c.gateway('datasource',
            `/service/datasource/api/datasource?skip=${skip}&take=${SA_PAGE_SIZE}`)), 'the data sources', r => isGuid(r.dataSourceGUID)),
        // (without the show filters HelloID gives no groups, and only those
        // of the sources that are asked for)
        async groups(c) {
            const sources = saRowsIn(await c.portal('//server/v2/admin/group/getsources'), 'the sources of the groups').rows;
            if (!sources.every(isFilled)) throw new Error('HelloID\'s answer for the sources of the groups is not as expected');
            return asExpected(await saAllRows('the groups', skip => c.portal(`//server/v2/admin/group/getall?${new URLSearchParams({
                skip, take: SA_PAGE_SIZE, search: '', searchFields: '', cachebust: Date.now(), showEnabledGroups: true, showDisabledGroups: true,
                showDeletedGroups: false, showGroupsWithoutSource: true, selectedADSources: sources.join(',') })}`)), 'the groups', r => isGuid(r.groupGUID));
        },
        tasks: (c) => kendoRows(c, '/admin/automation/GetAllActive'),
        applications: (c) => kendoRows(c, '/admin/applications/getall'),
        systems: async (c) => saRowsIn(await c.portal('/server/v2/admin/provisioning/systems/getbyfilter?filter='), 'the systems').rows,
    };
    // label: for the user; contents: the kind of export file that makes
    // them; ids(row): the first one is what others point at
    const SA_REFERENCES = {
        groups: { label: 'group', ids: r => [r.groupGUID], name: r => r.name, extra: r => ({ source: r.source ?? null }),
            same: (row, ref) => (ref.source ?? null) === (row.source ?? null) },
        agentPools: { label: 'agent pool', ids: r => [r.agentPoolGUID], name: r => r.name },
        productCategories: { label: 'category', contents: 'saProductCategory', ids: r => [r.SelfServiceCategoryGUID], name: r => nameOfAny(r.Name) },
        formCategories: { label: 'category', contents: 'saDelegatedFormCategory', ids: r => [r.id], name: r => nameOfAny(r.name) },
        workflows: { label: 'approval workflow', contents: 'saApprovalWorkflow', ids: r => [r.approvalWorkflowGUID], name: r => r.name },
        dynamicForms: { label: 'dynamic form', contents: 'saDynamicForm', ids: r => [r.formOriginalGUID, r.dynamicFormGUID], name: r => r.name },
        dataSources: { label: 'data source', ids: r => [r.dataSourceGUID], name: r => r.name,
            extra: r => ({ type: r.type ?? null, nativeType: r.nativeType ?? null }),
            // (HelloID's own: whatever they are called there)
            same: (row, ref) => (ref.nativeType ?? null) === (row.nativeType ?? null),
            sameKind: (row, ref) => isFilledValue(ref.nativeType) && row.nativeType === ref.nativeType },
    };
    const isFilledValue = (v) => v !== null && v !== undefined && v !== '';

    // What an export or import needs: the client, the lists (read once),
    // and the names and IDs of what objects point at
    function saContext() {
        const client = createSaClient();
        const lists = new Map();
        const ctx = {
            client,
            list(kind) {
                if (!lists.has(kind)) lists.set(kind, SA_LISTS[kind](client));
                return lists.get(kind);
            },
            forget: (kind) => lists.delete(kind),
            // (forms: with the ID that others point at)
            async directory(kind) {
                const rows = await ctx.list(kind);
                if (kind !== 'dynamicForms' || rows.every(r => isGuid(r.formOriginalGUID))) return rows;
                const key = 'dynamicForms in full';
                if (!lists.has(key)) lists.set(key, inBatches(rows, async r => (isGuid(r.formOriginalGUID) ? r : readDynamicForm(r.dynamicFormGUID, ctx))));
                return lists.get(key);
            },
            // The names for an export: { kind: [{ id, name, ... }] }, of { kind: [ids] }
            async references(wanted) {
                const references = {};
                const couldNotRead = [];
                for (const [kind, ids] of Object.entries(wanted)) {
                    const used = [...new Set(ids.filter(isGuid))];
                    if (!used.length) continue;
                    const type = SA_REFERENCES[kind];
                    try {
                        const rows = await ctx.directory(kind);
                        references[kind] = used.flatMap(id => {
                            const row = rows.find(r => type.ids(r).some(i => sameId(i, id)));
                            return row ? [{ id, name: type.name(row), ...type.extra?.(row) }] : [];
                        });
                    } catch (e) {
                        couldNotRead.push(`the names of its ${type.label}s (${e?.message ?? e})`);
                    }
                }
                return { references, couldNotRead };
            },
        };
        return ctx;
    }

    // The one here for an ID of a file: { id, row } or { pending }, or
    // { problem }
    async function saReference(kind, id, data, ctx) {
        const type = SA_REFERENCES[kind];
        if (!isFilledValue(id) || (typeof id === 'string' && SA_GUID.test(id) && !isGuid(id))) return { id };
        const rows = await ctx.directory(kind);
        const own = rows.find(r => type.ids(r).some(i => sameId(i, id)));
        if (own) return { id: type.ids(own)[0], row: own };
        const list = data.references?.[kind];
        const ref = (Array.isArray(list) ? list : []).find(r => sameId(r?.id, id));
        if (!ref || !isFilled(ref.name)) return { problem: `its ${type.label} ${id} is not here, and the file does not say its name` };
        const kindHere = type.sameKind ? rows.filter(r => type.sameKind(r, ref)) : [];
        const named = kindHere.length ? kindHere : rows.filter(r => sameName(type.name(r), ref.name) && (type.same?.(r, ref) ?? true));
        if (named.length === 1) return { id: type.ids(named[0])[0], row: named[0] };
        if (named.length > 1) return { problem: `there are ${named.length} ${type.label}s named "${ref.name}" here` };
        if (type.contents && ctx.pending?.(type.contents, ref.name)) {
            ctx.need?.(saProvides(type.contents, ref.name));
            return { id: `pending:${ref.name}`, pending: ref.name };
        }
        return { problem: `its ${type.label} "${ref.name}" is not in this HelloID environment` };
    }
    const saProvides = (contents, name) => `${SA_NAMES[contents]} "${String(name).trim()}"`;

    // --- Service Automation: what can be imported ---
    // Each works as the items of Provisioning (see importItems), made from:
    //   contents, name ("product"), plural
    //   json: saved as JSON (needs the anti-forgery token)
    //   list(ctx): the rows here; idOf, nameOf: of a row and of an item
    //   keyOf: what it is found by without its ID (its name)
    //   read(id, ctx): the item, as the export has it
    //   points(item): { kind: [ids] }, what it points at
    //   plan({ data, item, current, ref, ctx }): { wanted, was, refuse,
    //           notes }; was: the same of what is here
    //   save({ wanted, current, item, ctx }) -> the ID
    const ordered = (value) => (Array.isArray(value) ? value.map(ordered) : isPlainObject(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, ordered(value[key])])) : value ?? null);
    const sameValue = (a, b) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
    const saChanges = (wanted, was) => {
        const differs = Object.keys(wanted).filter(key => !sameValue(wanted[key], was[key]));
        return keyChanges(Object.fromEntries(differs.map(key => [key, wanted[key]])), was, differs);
    };
    const pick = (item, keys) => Object.fromEntries(keys.map(key => [key, item?.[key] ?? null]));
    const sameEnvironment = (data) => data.exportedFrom === location.origin;

    function saImport(spec) {
        const keyOf = spec.keyOf ?? spec.nameOf;
        const label = `${spec.name[0].toUpperCase()}${spec.name.slice(1)}`;
        const type = {
            ...spec,
            title: `Import ${spec.plural.toLowerCase()}`,
            valid: (data) => isPlainObject(data.item) && isFilled(spec.nameOf(data.item)),
            context: async () => saContext(),
            item: (data) => data.item,
            provides: (item) => saProvides(spec.contents, spec.nameOf(item)),
            list: (ctx) => {
                spec.forgets?.forEach(ctx.forget);
                return spec.list(ctx);
            },
            // By ID, else by its name. Several with that name: it can't be told.
            async match(here, item, ctx) {
                const own = here.find(h => sameId(spec.idOf(h), spec.idOf(item)));
                const keys = spec.keysHere ? await spec.keysHere(here, ctx, own) : new Map(here.map(h => [h, keyOf(h)]));
                const named = here.filter(h => sameName(keys.get(h), keyOf(item)));
                if (own) {
                    if (named.some(h => h !== own)) {
                        throw new Error(`the one with its ID is "${spec.nameOf(own)}", and another one here is already called "${keyOf(item)}"`);
                    }
                    return own;
                }
                if (named.length > 1) throw new Error(`there are ${named.length} called "${keyOf(item)}" here`);
                return named[0] ?? null;
            },
            async prepare(data, match, ctx) {
                const blocked = (reason) => ({ blocked: reason, changes: [], problems: [], notes: [] });
                try {
                    const item = data.item;
                    if (spec.contents !== 'saVariable' && spec.mask !== false && hasMask(item)) return blocked('it has a secret that was left out of the file ("***")');
                    // Two of the file that go to the same one
                    ctx.claims ??= new Map();
                    const claim = match ? `id:${spec.idOf(match)}` : `name:${String(keyOf(item)).trim().toLowerCase()}`;
                    if ((ctx.claims.get(claim) ?? data) !== data) return blocked('another one of these files goes to the same one');
                    ctx.claims.set(claim, data);

                    const current = match ? await spec.read(spec.idOf(match), ctx) : null;
                    const missing = [];
                    const notes = [];
                    const ref = async (kind, id) => {
                        const found = await saReference(kind, id, data, ctx);
                        if (found.problem) missing.push(found.problem);
                        if (found.pending) notes.push(`its ${SA_REFERENCES[kind].label} "${found.pending}" is linked after it is made`);
                        return found.id ?? id;
                    };
                    const plan = await spec.plan({ data, item, current, ref, ctx });
                    notes.push(...plan.notes ?? []);
                    const changes = current ? plan.lines?.(plan.wanted, plan.was) ?? saChanges(plan.wanted, plan.was)
                        : [`a new ${spec.name}${plan.isNew ? `, ${plan.isNew}` : ''}`];
                    if (current && !changes.length) return { ...plan, current, changes, problems: [], notes: [] };
                    const refused = [...missing, ...plan.refuse ?? []];
                    if (refused.length) return blocked([...new Set(refused)].join('; '));
                    if (spec.json) getAntiForgeryToken(); // (can it be saved at all?)
                    return { ...plan, item, current, changes, problems: [], notes };
                } catch (e) {
                    return blocked(String(e?.message ?? e));
                }
            },
            async write(plan, ctx) {
                if (JSON.stringify(plan.wanted).includes('"pending:')) throw new Error('what it points at was not made');
                const id = await spec.save({ wanted: plan.wanted, current: plan.current, item: plan.item, ctx });
                // Did HelloID take it over? (It isn't written again.)
                try {
                    const now = await spec.read(id, ctx);
                    const left = saChanges(plan.wanted, (await spec.plan({ data: { item: now, exportedFrom: location.origin }, item: now,
                        current: now, ref: async (kind, refId) => (await saReference(kind, refId, {}, ctx)).id ?? refId, ctx })).was);
                    const names = left.map(line => line.split(':')[0]);
                    if (names.length) plan.notes.push(`after saving, HelloID has something else for: ${names.join(', ')}. Check it`);
                } catch (e) {
                    plan.notes.push(`saved, but it could not be read again to check it (${e?.message ?? e})`);
                }
            },
            async backup(match, ctx) {
                const item = await spec.read(spec.idOf(match), ctx);
                const { references, couldNotRead } = await ctx.references(spec.points?.(item) ?? {});
                return {
                    ...exportHeader(spec.contents),
                    secretsIncluded: SETTINGS.exportSecrets,
                    name: spec.nameOf(item),
                    item: spec.mask === false ? item : maskValues(item),
                    references,
                    ...(couldNotRead.length ? { couldNotRead } : {}),
                };
            },
            label,
        };
        return type;
    }
    // After making one: its ID, from the answer, or else the new row
    async function newIdOf(spec, ctx, answer, before, name) {
        const given = typeof answer === 'string' ? answer.trim() : spec.idOf(isPlainObject(answer) ? answer : {});
        if (isGuid(given)) return given;
        const rows = (await spec.list(ctx)).filter(r => !before.some(b => sameId(spec.idOf(b), spec.idOf(r))) && sameName(nameOfAny(spec.nameOf(r)), name));
        if (rows.length !== 1) throw new Error(`HelloID did not say that "${name}" was made: check whether it is there`);
        return spec.idOf(rows[0]);
    }

    const nonEmpty = (v) => isFilledValue(v) && v !== 0 && v !== false && !(Array.isArray(v) && !v.length) &&
        v !== '00000000-0000-0000-0000-000000000000';

    // Variables: only those of users. Only the changed ones are sent;
    // HelloID keeps the others. Never deletes one.
    const VARIABLE_SECRET = 1;
    const VARIABLE_BUILT_IN = 2;
    const isBuiltInVariable = (v) => (v.options & VARIABLE_BUILT_IN) !== 0;
    const VARIABLE_IMPORT = saImport({
        contents: 'saVariable', name: 'variable', plural: 'Variables', json: true, forgets: ['variables'],
        list: async (ctx) => (await ctx.list('variables')).filter(v => !isBuiltInVariable(v)),
        // (what uses a variable uses its name, and so does this)
        idOf: (v) => v?.name,
        nameOf: (v) => v?.name,
        async read(name, ctx) {
            const row = (await ctx.list('variables')).find(v => !isBuiltInVariable(v) && sameId(v.name, name));
            if (!row) throw new Error('the variable is not in the library');
            return row;
        },
        async plan({ item, current, ctx }) {
            const refuse = [];
            const notes = [];
            const secret = isMarkedSecret(item);
            const masked = secret && item.value === EXPORT_MASK;
            if (!Number.isInteger(item.options) || isBuiltInVariable(item)) refuse.push('it is not a variable of users');
            if (!['string', 'object'].includes(typeof item.value)) refuse.push('its value is not a text');
            if (nonEmpty(item.itemGuid)) refuse.push('it belongs to one item, and is not in the library for all');
            const all = await ctx.list('variables');
            if (!current && all.some(v => sameName(v.name, item.name))) refuse.push('HelloID has a built-in variable with that name');
            if (current && isMarkedSecret(current) !== secret) {
                refuse.push(`it is ${isMarkedSecret(current) ? 'a secret here, and not in the file' : 'not a secret here, and one in the file'}`);
            }
            // (HelloID's pages make the ID of a new one: of the same kind as the others)
            if (!current && !all.some(v => isGuid(v.id))) refuse.push('HelloID\'s variables have other IDs than expected');
            if (!current && masked) notes.push('its secret is EMPTY, as it is not in the file: fill it in');
            else if (masked) notes.push('its secret is not in the file: it stays as it is');
            if (current && secret && !masked && !SETTINGS.exportSecrets && item.value !== current.value) {
                notes.push('the backup does not have the secret that is here now (setting "Export: include secrets")');
            }
            const value = masked ? current?.value ?? '' : item.value ?? '';
            return {
                wanted: { name: item.name, value, secret }, was: { name: current?.name, value: current?.value ?? '', secret: Boolean(current && isMarkedSecret(current)) },
                refuse,
                notes,
                lines: (wanted, was) => (secret ? saChanges(wanted, was).map(line => line.split(':')[0]).map(key => (key === 'value' ? 'value (secret)' : key))
                    : saChanges(wanted, was)),
            };
        },
        async save({ wanted, current, item, ctx }) {
            const secret = isMarkedSecret(item);
            const row = current ? { ...current, name: wanted.name, value: wanted.value, isUpdated: true } : {
                ...item, id: crypto.randomUUID(), name: wanted.name, value: wanted.value,
                realValue: secret ? '' : wanted.value, resolvesTo: secret ? '' : item.resolvesTo ?? null,
                isNew: true, isAdded: true, isTemp: true, isUpdated: false, isDeleted: false,
            };
            await ctx.client.sendToPortal(`${SA_PATHS.variables}/update`, 'POST', { variables: [row] });
            ctx.forget('variables');
            const now = (await ctx.list('variables')).filter(v => !isBuiltInVariable(v) && sameName(v.name, wanted.name));
            if (now.length !== 1) throw new Error('HelloID did not save the variable');
            return now[0].name;
        },
    });

    // Categories of products: a form of an older page
    const SA_LANGUAGES = ['EN', 'DE', 'NL', 'FR', 'IT', 'ES'];
    const categoryShape = (c) => c && {
        ...Object.fromEntries(SA_LANGUAGES.map(l => [`Name.${l}`, c.Name?.[l] ?? ''])),
        IsEnabled: c.IsEnabled === true, UseFaIcon: c.UseFaIcon === true, FaIcon: c.FaIcon ?? '', Icon: c.Icon ?? '',
    };
    const PRODUCT_CATEGORY_IMPORT = saImport({
        contents: 'saProductCategory', name: 'self-service category', plural: 'Self-service categories', forgets: ['productCategories'],
        list: (ctx) => ctx.list('productCategories'),
        idOf: (c) => c?.SelfServiceCategoryGUID,
        nameOf: (c) => nameOfAny(c?.Name),
        async read(id, ctx) {
            const row = (await ctx.list('productCategories')).find(c => sameId(c.SelfServiceCategoryGUID, id));
            if (!row) throw new Error('the category is not in the list');
            // (the list only has the English name)
            const form = await ctx.client.readForm(`${SA_PATHS.productCategories}/edit/${enc(id)}`, 'Name.EN');
            if (!sameId(formValue(form, 'SelfServiceCategoryGUID'), id)) throw new Error('HelloID\'s page is of another category');
            const names = SA_LANGUAGES.map(l => [l, formValue(form, `Name.${l}`)]);
            if (names.some(([, name]) => typeof name !== 'string')) throw new Error('HelloID\'s page of the category does not have the fields that are expected');
            return { ...row, Name: Object.fromEntries(names) };
        },
        // (a name that a file doesn't have at all stays as it is: exports of 2026-11-30.3 only have the English one)
        plan: async ({ item, current }) => ({ was: categoryShape(current), wanted: categoryShape({ ...item,
            Name: Object.fromEntries(SA_LANGUAGES.map(l => [l, item.Name?.[l] ?? current?.Name?.[l] ?? ''])) }) }),
        async save({ wanted, current, ctx }) {
            const id = current?.SelfServiceCategoryGUID;
            const before = await ctx.list('productCategories');
            const form = await ctx.client.readForm(id ? `${SA_PATHS.productCategories}/edit/${enc(id)}` : `${SA_PATHS.productCategories}/create`, 'Name.EN');
            if (id && !sameId(formValue(form, 'SelfServiceCategoryGUID'), id)) throw new Error('HelloID\'s page is of another category');
            Object.entries(wanted).filter(([name]) => formValue(form, name) !== undefined || nonEmpty(wanted[name]))
                .forEach(([name, value]) => setFormValue(form, name, value));
            await ctx.client.sendForm(form);
            ctx.forget('productCategories');
            return id ?? newIdOf(PRODUCT_CATEGORY_IMPORT, ctx, null, before, wanted['Name.EN'] || Object.values(wanted).find(isFilled));
        },
    });

    // Categories of applications: also a form; those of HelloID itself
    // can't be changed
    const APPLICATION_CATEGORY_FIELDS = [...SA_LANGUAGES.map(l => `Name${l}`), 'Color', 'option0', 'option1'];
    const APPLICATION_CATEGORY_IMPORT = saImport({
        contents: 'saApplicationCategory', name: 'application category', plural: 'Application categories', forgets: ['applicationCategories'],
        list: (ctx) => ctx.list('applicationCategories'),
        idOf: (c) => c?.ApplicationCategoryGUID,
        nameOf: applicationCategoryName,
        async read(id, ctx) {
            const row = (await ctx.list('applicationCategories')).find(c => sameId(c.ApplicationCategoryGUID, id));
            if (!row) throw new Error('the category is not in the list');
            if (row.IsReadOnly === true) return { ...row, fields: null };
            const form = await ctx.client.readForm(`${SA_PATHS.applicationCategories}/Edit?ApplicationCategoryGUID=${enc(id)}`, 'NameEN');
            if (!sameId(formValue(form, 'ApplicationCategoryGUID'), id)) throw new Error('HelloID\'s page is of another category');
            return { ...row, fields: Object.fromEntries(APPLICATION_CATEGORY_FIELDS.map(f => [f, formValue(form, f)]).filter(([, v]) => v !== undefined)) };
        },
        async plan({ item, current }) {
            const refuse = item.IsReadOnly === true || current?.IsReadOnly === true ? ['it is one of HelloID itself, which can\'t be changed']
                : isPlainObject(item.fields) ? [] : ['the file is incomplete'];
            return { wanted: item.fields ?? {}, was: current?.fields ?? {}, refuse };
        },
        async save({ wanted, current, ctx }) {
            const id = current?.ApplicationCategoryGUID;
            const before = await ctx.list('applicationCategories');
            const form = await ctx.client.readForm(id ? `${SA_PATHS.applicationCategories}/Edit?ApplicationCategoryGUID=${enc(id)}`
                : `${SA_PATHS.applicationCategories}/Add`, 'NameEN');
            Object.entries(wanted).forEach(([name, value]) => setFormValue(form, name, value));
            await ctx.client.sendForm(form);
            ctx.forget('applicationCategories');
            return id ?? newIdOf(APPLICATION_CATEGORY_IMPORT, ctx, null, before, wanted.NameEN || Object.values(wanted).find(isFilled));
        },
    });

    // Categories of delegated forms
    const FORM_CATEGORY_IMPORT = saImport({
        contents: 'saDelegatedFormCategory', name: 'delegated form category', plural: 'Delegated form categories', json: true, forgets: ['formCategories'],
        list: (ctx) => ctx.list('formCategories'),
        idOf: (c) => c?.id,
        nameOf: (c) => nameOfAny(c?.name),
        async read(id, ctx) {
            const item = await ctx.client.gateway('delegated-forms', `${SA_PATHS.formCategories}/${enc(id)}`);
            return asExpected([item], 'the category', c => sameId(c.id, id), c => isPlainObject(c.name))[0];
        },
        async plan({ item, current }) {
            const names = (c) => c && { name: Object.fromEntries(Object.entries(c.name ?? {}).filter(([, text]) => isFilled(text))) };
            return { wanted: names(item), was: names(current) };
        },
        async save({ wanted, current, ctx }) {
            const before = await ctx.list('formCategories');
            const answer = await ctx.client.sendToGateway('delegated-forms', SA_PATHS.formCategories, 'POST',
                { id: current?.id ?? EMPTY_ID, name: wanted.name }); // (an ID of our own: HelloID looks for that one)
            ctx.forget('formCategories');
            return current?.id ?? newIdOf(FORM_CATEGORY_IMPORT, ctx, answer, before, nameOfAny(wanted.name));
        },
    });

    // Dynamic forms. Their schema is a definition, so nothing in it is
    // masked; the data sources in it are found again by name (HelloID's
    // own by their type). Saving makes a new version.
    async function readDynamicForm(id, ctx) {
        const item = await ctx.client.forms(`${SA_PATHS.dynamicForms}/${enc(id)}`);
        return asExpected([item], 'the dynamic form', f => isGuid(f.dynamicFormGUID), f => isGuid(f.formOriginalGUID), f => isFilled(f.name),
            f => typeof f.formSchema === 'string')[0];
    }
    function parseSchema(text) {
        let schema = text;
        if (typeof text === 'string') { try { schema = JSON.parse(text); } catch { schema = null; } }
        if (!Array.isArray(schema) && !isPlainObject(schema)) throw new Error('its form schema could not be read');
        return schema;
    }
    // Every GUID in a schema: [guid, the key it is at]
    const schemaGuids = (value, key = '') => (Array.isArray(value) ? value.flatMap(v => schemaGuids(v, key))
        : isPlainObject(value) ? Object.entries(value).flatMap(([k, v]) => schemaGuids(v, k)) : isGuid(value) ? [[value, key]] : []);
    const mapSchema = (value, map) => (Array.isArray(value) ? value.map(v => mapSchema(v, map))
        : isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapSchema(v, map)]))
        : isGuid(value) ? map.get(value.toLowerCase()) ?? value : value);
    const DATA_SOURCE_KEY = /data.?source/i;
    const DYNAMIC_FORM_IMPORT = saImport({
        contents: 'saDynamicForm', name: 'dynamic form', plural: 'Dynamic forms', json: true, mask: false, forgets: ['dynamicForms', 'dynamicForms in full'],
        list: (ctx) => ctx.directory('dynamicForms'),
        idOf: (f) => f?.formOriginalGUID,
        nameOf: (f) => f?.name,
        async read(id, ctx) {
            const row = (await ctx.directory('dynamicForms')).find(f => sameId(f.formOriginalGUID, id) || sameId(f.dynamicFormGUID, id));
            if (!row) throw new Error('the form is not in the list');
            const { formSchema, ...item } = await readDynamicForm(row.dynamicFormGUID, ctx);
            return { ...item, formSchema: parseSchema(formSchema) };
        },
        points: (f) => ({ dataSources: schemaGuids(f.formSchema).map(([id]) => id) }),
        async plan({ data, item, current, ref }) {
            const schema = parseSchema(item.formSchema);
            const named = Array.isArray(data.references?.dataSources) ? data.references.dataSources : [];
            const here = current ? new Set(schemaGuids(current.formSchema).map(([id]) => id.toLowerCase())) : new Set();
            const map = new Map();
            for (const [id, key] of schemaGuids(schema)) {
                if (map.has(id.toLowerCase()) || here.has(id.toLowerCase())) continue; // (the form here has it as well)
                if (DATA_SOURCE_KEY.test(key) || named.some(r => sameId(r?.id, id))) map.set(id.toLowerCase(), await ref('dataSources', id));
            }
            return { wanted: { name: item.name, formSchema: mapSchema(schema, map) },
                was: current && { name: current.name, formSchema: current.formSchema },
                notes: current ? ['saving makes a new version of the form'] : [] };
        },
        async save({ wanted, current, ctx }) {
            const before = await ctx.directory('dynamicForms');
            const body = { name: wanted.name, formSchema: JSON.stringify(wanted.formSchema) };
            const answer = await ctx.client.sendToForms(SA_PATHS.dynamicForms, 'POST', !current ? body : {
                ...pick(current, ['dynamicFormGUID', 'formOriginalGUID', 'name', 'version', 'options', 'isPendingDelete', 'isUpdated']),
                ...body, isUpdated: true,
            });
            DYNAMIC_FORM_IMPORT.forgets.forEach(ctx.forget);
            return current?.formOriginalGUID ?? newIdOf(DYNAMIC_FORM_IMPORT, ctx, answer, before, wanted.name);
        },
    });

    // Approval workflows. Which one is the default is not changed.
    const WORKFLOW_FIELDS = ['name', 'isEnabled', 'isDefaultEmailEnabled', 'hideApproveButtons', 'notifyRequester', 'specifyApprovers',
        'approvalOptionSelection', 'showAnticipatedApprovers', 'requestingUserMustApprove', 'approveCommentRequired', 'denyCommentRequired',
        'autoActionEnabled', 'autoActionUnit', 'autoActionTimerInUnits', 'autoOptionSelection', 'reminderEnabled', 'reminderTimeout'];
    const byOrder = (a, b) => (a.order - b.order) || (a.selectorType - b.selectorType);
    const scopeShape = (s) => ({ selectorType: s.selectorType, order: s.order, value: s.value ?? null, objectGUID: s.objectGUID ?? null });
    const scopesOf = (w) => [...w.userAccountScopes].sort(byOrder).map(scopeShape);
    const APPROVAL_WORKFLOW_IMPORT = saImport({
        contents: 'saApprovalWorkflow', name: 'approval workflow', plural: 'Approval workflows', json: true, forgets: ['workflows'],
        list: (ctx) => ctx.list('workflows'),
        idOf: (w) => w?.approvalWorkflowGUID,
        nameOf: (w) => w?.name,
        async read(id, ctx) {
            const item = await ctx.client.gateway('product', `${SA_PATHS.workflows}/${enc(id)}`);
            return asExpected([item], 'the approval workflow', w => sameId(w.approvalWorkflowGUID, id), w => Array.isArray(w.userAccountScopes),
                w => w.userAccountScopes.every(s => isPlainObject(s) && Number.isInteger(s.selectorType) && Number.isInteger(s.order)))[0];
        },
        points: (w) => ({ groups: w.userAccountScopes.map(s => s.objectGUID) }),
        async plan({ data, item, current, ref }) {
            const refuse = WORKFLOW_FIELDS.filter(key => !(key in item)).map(key => `the file does not have its ${key}`);
            if (!Array.isArray(item.userAccountScopes) || !item.userAccountScopes.every(isPlainObject)) throw new Error('the file does not have its approvers');
            const scopes = scopesOf(item);
            for (const scope of scopes) {
                if (isGuid(scope.objectGUID) && (data.references?.groups ?? []).some(r => sameId(r?.id, scope.objectGUID))) {
                    scope.objectGUID = await ref('groups', scope.objectGUID);
                } else if ((nonEmpty(scope.objectGUID) || nonEmpty(scope.value)) && !sameEnvironment(data)) {
                    refuse.push(`an approver (selector ${scope.selectorType}) is a user, or a value, that only means something in the other environment`);
                }
            }
            if (item.userAccountScopes.some(s => s.corrupted === true)) refuse.push('HelloID says that one of its approvers is corrupted');
            return {
                wanted: { ...pick(item, WORKFLOW_FIELDS), userAccountScopes: scopes },
                was: current && { ...pick(current, WORKFLOW_FIELDS), userAccountScopes: scopesOf(current) },
                refuse,
                notes: item.isDefault === true && current?.isDefault !== true ? ['it is the default one in the file; which one is the default here stays as it is'] : [],
            };
        },
        async save({ wanted, current, ctx }) {
            const before = await ctx.list('workflows');
            const free = [...current?.userAccountScopes ?? []];
            const scopes = wanted.userAccountScopes.map(scope => {
                const index = free.findIndex(s => sameValue(scopeShape(s), scope)) >= 0 ? free.findIndex(s => sameValue(scopeShape(s), scope))
                    : free.findIndex(s => s.order === scope.order && s.selectorType === scope.selectorType);
                const own = index >= 0 ? free.splice(index, 1)[0] : null;
                const { selectorType, order, value, objectGUID } = scope;
                return own ? { id: own.id, selectorType, order, value, objectGUID, corrupted: false }
                    : value === null && objectGUID === null ? { selectorType, order } : { selectorType, order, value, objectGUID };
            });
            const answer = await ctx.client.sendToGateway('product', SA_PATHS.workflows, 'POST', {
                approvalWorkflowGUID: current?.approvalWorkflowGUID ?? crypto.randomUUID(),
                ...pick(wanted, WORKFLOW_FIELDS),
                isDefault: current?.isDefault === true,
                userAccountScopes: scopes,
            });
            ctx.forget('workflows');
            return current?.approvalWorkflowGUID ?? newIdOf(APPROVAL_WORKFLOW_IMPORT, ctx, answer, before, wanted.name);
        },
    });

    // PowerShell scripts: a form, which also has the script. New ones
    // start disabled.
    const SCRIPT_FIELDS = ['Name', 'Description', 'Enabled', 'Script'];
    const SCRIPT_IMPORT = saImport({
        contents: 'saPowerShellScript', name: 'PowerShell script', plural: 'PowerShell scripts', mask: false, forgets: ['powerShell'],
        list: (ctx) => ctx.list('powerShell'),
        idOf: (s) => s?.PowerShellGUID,
        nameOf: (s) => s?.Name,
        async read(id, ctx) {
            const row = (await ctx.list('powerShell')).find(s => sameId(s.PowerShellGUID, id));
            if (!row) throw new Error('the script is not in the list');
            const form = await ctx.client.readForm(`${SA_PATHS.powerShell}/Edit?PowerShellGUID=${enc(id)}`, 'Script');
            if (!sameId(formValue(form, 'PowerShellGUID'), id)) throw new Error('HelloID\'s page is of another script');
            const fields = { ...Object.fromEntries(SCRIPT_FIELDS.map(f => [f, formValue(form, f)])), Script: formValue(form, 'Script') || form.editor };
            if (Object.values(fields).some(v => v === undefined)) throw new Error('HelloID\'s page of the script does not have the fields that are expected');
            return { PowerShellGUID: row.PowerShellGUID, T4eScript: row.T4eScript ?? null, ...fields };
        },
        async plan({ item, current }) {
            const shape = (s) => s && { ...pick(s, SCRIPT_FIELDS), Script: String(s.Script ?? '').replace(/\r\n?/g, '\n') };
            return {
                wanted: { ...shape(item), Enabled: current ? item.Enabled === true : false }, was: shape(current),
                refuse: [...(typeof item.Script === 'string' ? [] : ['the file does not have the script']),
                    ...(item.T4eScript === true || current?.T4eScript === true ? ['it is one of HelloID itself'] : []),
                    ...(current && !isFilled(item.Script) && isFilled(current.Script)
                        ? ['its script is empty in the file (exports of 2026-11-30.3 are), and not here'] : [])],
                isNew: 'disabled',
                notes: ['what is on its Variables tab is not in the file'],
            };
        },
        async save({ wanted, current, ctx }) {
            const id = current?.PowerShellGUID;
            const before = await ctx.list('powerShell');
            const form = await ctx.client.readForm(id ? `${SA_PATHS.powerShell}/Edit?PowerShellGUID=${enc(id)}` : `${SA_PATHS.powerShell}/create`, 'Script');
            SCRIPT_FIELDS.forEach(name => setFormValue(form, name, wanted[name] ?? ''));
            await ctx.client.sendForm(form);
            ctx.forget('powerShell');
            return id ?? newIdOf(SCRIPT_IMPORT, ctx, null, before, wanted.Name);
        },
    });

    // Products: found by GUID, else by their code (SKU), which can't be
    // changed. What HelloID's page sends for segregation, forms, old-style
    // actions and the variables of actions is not known, so a product with
    // those is not written: a wrong guess could take them away. New ones
    // are Disabled.
    const PRODUCT_FIELDS = ['name', 'description', 'approvalWorkflowGUID', 'agentPoolGUID', 'showPrice', 'price', 'code', 'visibility',
        'requestCommentOption', 'hasRiskFactor', 'multipleRequestOption', 'icon', 'faIcon', 'useFaIcon', 'categories', 'returnOnUserDisable',
        'limitType', 'allowManagerOverrideForTimeLimit'];
    const PRODUCT_UPDATE_FIELDS = ['managedByGroupGUID', 'sourceIdentifier', 'maxCount', 'riskFactor'];
    const PRODUCT_VISIBILITY_DISABLED = 0;
    const PRODUCT_NOT_KNOWN = { segregation: 'segregation', actions: 'old-style actions', dynamicFormGUID: 'a form' };
    const JOB_FIELDS = ['name', 'script', 'runInCloud', 'order', 'state'];
    const orNull = (v) => (nonEmpty(v) ? v : null);
    const jobShapes = (jobs) => jobs.map(j => ({ ...pick(j, JOB_FIELDS), includedVariableNames: orNull(j.includedVariableNames), agentPoolId: orNull(j.agentPoolId) }))
        .sort((a, b) => (a.state - b.state) || (a.order - b.order) || String(a.name).localeCompare(String(b.name)));
    const productShape = (p) => p && { ...pick(p, [...PRODUCT_FIELDS, ...PRODUCT_UPDATE_FIELDS]),
        code: typeof p.code === 'string' ? p.code.trim().toUpperCase() : null, // (as HelloID stores it)
        // (seconds; without a limit HelloID fills in one that means nothing)
        ownershipMaxDuration: nonEmpty(p.limitType) ? p.ownershipMaxDuration ?? null : null,
        categories: [...p.categories ?? []].sort(), groups: (p.groups ?? []).map(g => g.groupGUID).sort(), jobs: jobShapes(p.jobs ?? []),
        // (compared, not written: see PRODUCT_NOT_KNOWN)
        ...Object.fromEntries(['segregation', 'actions', 'dynamicFormGUID'].map(key => [key, orNull(p[key])])) };
    const PRODUCT_IMPORT = saImport({
        contents: 'saProduct', name: 'product', plural: 'Products', json: true, forgets: ['products'],
        list: (ctx) => ctx.list('products'),
        idOf: (p) => p?.selfServiceProductGUID ?? p?.selfServiceProductGuid,
        nameOf: (p) => nameOfAny(p?.name),
        keyOf: (p) => p?.code,
        async keysHere(here, ctx) {
            ctx.codes ??= new Map();
            const read = await inBatches(here.filter(h => !ctx.codes.has(PRODUCT_IMPORT.idOf(h))), async h => [PRODUCT_IMPORT.idOf(h),
                (await ctx.client.portal(`${SA_PATHS.products}/product/${enc(PRODUCT_IMPORT.idOf(h))}`))?.code]);
            read.forEach(([id, code]) => ctx.codes.set(id, code));
            return new Map(here.map(h => [h, ctx.codes.get(PRODUCT_IMPORT.idOf(h))]));
        },
        async read(id, ctx) {
            const path = `${SA_PATHS.products}/product/${enc(id)}`;
            const product = asExpected([await ctx.client.portal(path)], 'the product',
                p => sameId(p.selfServiceProductGUID, id), p => isPlainObject(p.name), p => Array.isArray(p.categories))[0];
            const [groups, actions, jobs] = [
                asExpected(await saAllRows('the groups of the product', skip => ctx.client.portal(`${path}/groups?take=${SA_PAGE_SIZE}&skip=${skip}&search=`)),
                    'the groups of the product', g => isGuid(g.groupGUID)),
                saRowsIn(await ctx.client.portal(`/server/v2/productaction/getall/${enc(id)}`), 'the actions of the product').rows,
                asExpected(saRowsIn(await ctx.client.gateway('product', `/service/product/api/products/${enc(id)}/jobs`), 'the actions of the product').rows,
                    'the actions of the product', j => typeof j.script === 'string', j => Number.isInteger(j.state)),
            ];
            return { ...product, groups, actions, jobs };
        },
        points: (p) => ({ groups: [...p.groups.map(g => g.groupGUID), p.managedByGroupGUID], workflows: [p.approvalWorkflowGUID],
            agentPools: [p.agentPoolGUID, ...p.jobs.map(j => j.agentPoolId)], productCategories: p.categories, dynamicForms: [p.dynamicFormGUID] }),
        async plan({ item, current, ref }) {
            if (!Array.isArray(item.categories) || !Array.isArray(item.jobs) || !Array.isArray(item.groups) || !Array.isArray(item.actions)) {
                throw new Error('the file is incomplete');
            }
            const refuse = [];
            const notes = [];
            if (!isFilled(item.code)) refuse.push('it has no code (SKU)');
            else if (!current && !/^[a-z0-9]+$/i.test(item.code.trim())) refuse.push('its code (SKU) has something else than letters and digits, which HelloID does not accept');
            if (current && !sameName(item.code, current.code)) refuse.push(`its code (SKU) is "${current.code}" here: HelloID can't change that`);
            if (item.categories.some(c => !isGuid(c))) refuse.push('its categories are not given as expected');
            for (const [key, text] of Object.entries(PRODUCT_NOT_KNOWN)) {
                if (nonEmpty(item[key]) || nonEmpty(current?.[key])) {
                    refuse.push(`it has ${text}${nonEmpty(item[key]) ? '' : ' here'}, and how HelloID wants those saved is not known yet`);
                }
            }
            if ([...item.jobs, ...current?.jobs ?? []].some(j => nonEmpty(j.includedVariableNames))) {
                refuse.push('an action of it has variables, and how HelloID wants those saved is not known yet');
            }
            const wanted = productShape(item);
            wanted.categories = [];
            for (const id of item.categories) wanted.categories.push(await ref('productCategories', id));
            wanted.categories.sort();
            wanted.groups = [];
            for (const group of item.groups) wanted.groups.push(await ref('groups', group.groupGUID));
            wanted.groups.sort();
            for (const job of wanted.jobs) job.agentPoolId = orNull(await ref('agentPools', job.agentPoolId));
            wanted.approvalWorkflowGUID = await ref('workflows', item.approvalWorkflowGUID);
            wanted.agentPoolGUID = await ref('agentPools', item.agentPoolGUID);
            wanted.managedByGroupGUID = await ref('groups', item.managedByGroupGUID);
            wanted.dynamicFormGUID = orNull(await ref('dynamicForms', item.dynamicFormGUID));
            if (!current && item.visibility !== PRODUCT_VISIBILITY_DISABLED) {
                wanted.visibility = PRODUCT_VISIBILITY_DISABLED;
                notes.push(`its visibility is Disabled until you have checked it (${item.visibility} in the file)`);
            }
            return { wanted, was: productShape(current), refuse, notes, isNew: 'visibility Disabled' };
        },
        async save({ wanted, current, ctx }) {
            const before = await ctx.list('products');
            const path = `${SA_PATHS.products}/`;
            const free = [...current?.jobs ?? []];
            const jobs = wanted.jobs.map(job => {
                const index = [free.findIndex(j => j.name === job.name && j.state === job.state), free.findIndex(j => j.state === job.state && j.order === job.order)]
                    .find(i => i >= 0);
                const own = index === undefined ? null : free.splice(index, 1)[0];
                return { id: own?.id ?? null, ...pick(job, JOB_FIELDS),
                    ...(nonEmpty(job.agentPoolId) || nonEmpty(own?.agentPoolId) ? { agentPoolId: job.agentPoolId ?? null } : {}), temporaryId: own?.temporaryId ?? crypto.randomUUID() };
            });
            const body = (product, list) => ({ ...pick(product, PRODUCT_FIELDS),
                ...(nonEmpty(product.limitType) ? { ownershipMaxDuration: product.ownershipMaxDuration } : {}),
                // (all its groups: one that is left out is taken away)
                groups: product.groups.map(groupGUID => ({ groupGUID })), segregation: [], actions: [], jobs: list });
            const update = (id, product, list) => ctx.client.sendToPortal(path, 'POST', { ...body(product, list), ...pick(product, PRODUCT_UPDATE_FIELDS),
                selfServiceProductGUID: id });
            if (current) {
                await update(current.selfServiceProductGUID, { ...wanted, code: current.code }, jobs);
                return current.selfServiceProductGUID;
            }
            const answer = await ctx.client.sendToPortal(path, 'POST', body(wanted, jobs));
            ctx.forget('products');
            const id = await newIdOf(PRODUCT_IMPORT, ctx, answer, before, nameOfAny(wanted.name));
            // The rest goes with an update, as on HelloID's page
            if (PRODUCT_UPDATE_FIELDS.some(key => nonEmpty(wanted[key]))) {
                const made = await PRODUCT_IMPORT.read(id, ctx);
                await update(id, { ...wanted, code: made.code }, made.jobs.map(j => ({ id: j.id ?? null, ...pick(j, JOB_FIELDS),
                    ...(nonEmpty(j.agentPoolId) ? { agentPoolId: j.agentPoolId } : {}), temporaryId: j.temporaryId ?? null })));
            }
            return id;
        },
    });

    // Delegated forms: with their access groups, categories, dynamic form
    // and script. New ones start disabled. The dynamic form itself is not
    // saved along (HelloID's page does, which may make a version).
    const FORM_FIELDS = ['name', 'slug', 'isEnabled', 'hideSummary', 'icon'];
    const DELEGATED_JOB_FIELDS = ['name', 'script', 'runInCloud', 'includedVariableNames', 'agentPoolId'];
    const jobShape = (j) => j && { ...pick(j, DELEGATED_JOB_FIELDS), includedVariableNames: [...j.includedVariableNames ?? []].sort() };
    const DELEGATED_FORM_IMPORT = saImport({
        contents: 'saDelegatedForm', name: 'delegated form', plural: 'Delegated forms', json: true, forgets: ['delegatedForms'],
        list: (ctx) => ctx.list('delegatedForms'),
        idOf: (f) => f?.id,
        nameOf: (f) => f?.name,
        async read(id, ctx) {
            const item = await ctx.client.gateway('delegated-forms', `${SA_PATHS.delegatedForms}/${enc(id)}`);
            return asExpected([item], 'the delegated form', f => sameId(f.id, id), f => Array.isArray(f.accessGroups) && f.accessGroups.every(isGuid),
                f => Array.isArray(f.categories) && f.categories.every(isGuid))[0];
        },
        points: (f) => ({ groups: f.accessGroups, formCategories: f.categories, dynamicForms: [f.dynamicFormId], agentPools: [f.job?.agentPoolId] }),
        async plan({ item, current, ref, ctx }) {
            const refuse = [];
            const notes = [];
            if (!Array.isArray(item.accessGroups) || !item.accessGroups.every(isGuid) || !Array.isArray(item.categories) || !item.categories.every(isGuid)) {
                throw new Error('the file is incomplete (access groups or categories)');
            }
            if (!isPlainObject(item.job) || typeof item.job.script !== 'string') refuse.push('the file does not have its script');
            if (current && !isPlainObject(current.job)) refuse.push('the form here has no script of its own (it has a task): that can\'t be overwritten');
            if (nonEmpty(item.automationTaskId) || nonEmpty(current?.automationTaskId)) refuse.push('it runs a task, and tasks can\'t be imported');
            if (!isGuid(item.dynamicFormId)) refuse.push('the file does not have its dynamic form');
            if (isFilled(item.slug) && (await ctx.list('delegatedForms')).some(f => sameName(f.slug, item.slug) && !sameId(f.id, current?.id))) {
                refuse.push(`another delegated form here has its identifier "${item.slug}"`);
            }
            const names = item.job?.includedVariableNames ?? [];
            if (names.length) {
                const variables = await ctx.list('variables');
                for (const name of names.filter(n => !variables.some(v => sameName(v.name, n)))) {
                    if (ctx.pending?.('saVariable', name)) {
                        ctx.need?.(saProvides('saVariable', name));
                        notes.push(`its variable "${name}" is made first`);
                    } else {
                        refuse.push(`its variable "${name}" is not in this HelloID environment`);
                    }
                }
            }
            const refs = async (kind, ids) => {
                const found = [];
                for (const id of ids) found.push(await ref(kind, id));
                return found.sort();
            };
            const shape = (f) => f && { ...pick(f, FORM_FIELDS), accessGroups: [...f.accessGroups].sort(), categories: [...f.categories].sort(),
                dynamicFormId: f.dynamicFormId, job: jobShape(f.job) };
            const wanted = {
                ...shape(item),
                accessGroups: await refs('groups', item.accessGroups),
                categories: await refs('formCategories', item.categories),
                dynamicFormId: await ref('dynamicForms', item.dynamicFormId),
            };
            if (wanted.job) wanted.job.agentPoolId = await ref('agentPools', item.job.agentPoolId);
            if (!current) wanted.isEnabled = false;
            const was = shape(current);
            // (the form here by the ID that others point at)
            if (was && isGuid(was.dynamicFormId)) was.dynamicFormId = (await saReference('dynamicForms', was.dynamicFormId, {}, ctx)).id ?? was.dynamicFormId;
            if (!current && !item.accessGroups.length) notes.push('it has no access groups');
            return { wanted, was, refuse, notes, isNew: 'disabled' };
        },
        async save({ wanted, current, ctx }) {
            const before = await ctx.list('delegatedForms');
            const post = (body) => ctx.client.sendToGateway('delegated-forms', SA_PATHS.delegatedForms, 'POST', body);
            const { job, ...form } = wanted;
            const fullJob = (id) => ({ id, ...pick(job, DELEGATED_JOB_FIELDS) });
            if (current) {
                await post({ ...form, id: current.id, job: fullJob(current.job.id) });
                return current.id;
            }
            const answer = await post({ ...form, job: pick(job, ['script', 'runInCloud']) });
            ctx.forget('delegatedForms');
            const id = await newIdOf(DELEGATED_FORM_IMPORT, ctx, answer, before, wanted.name);
            // Its name, variables and agent pool go with an update, as on HelloID's page
            const made = await DELEGATED_FORM_IMPORT.read(id, ctx);
            const name = job.name ?? made.job?.name ?? null;
            if (made.job?.id && !sameValue(jobShape(made.job), { ...jobShape(job), name })) {
                await post({ ...form, id, job: { ...fullJob(made.job.id), name } });
            }
            return id;
        },
    });

    // In the order of the import: what others point at comes first
    const SA_IMPORTS = [VARIABLE_IMPORT, PRODUCT_CATEGORY_IMPORT, FORM_CATEGORY_IMPORT, APPLICATION_CATEGORY_IMPORT, DYNAMIC_FORM_IMPORT,
        APPROVAL_WORKFLOW_IMPORT, SCRIPT_IMPORT, PRODUCT_IMPORT, DELEGATED_FORM_IMPORT];
    // Only exported: how HelloID wants them saved is not known. One file
    // with all of them.
    const SA_EXPORTS = [
        { contents: 'saDataSources', plural: 'Data sources', list: 'dataSources' },
        { contents: 'saTasks', plural: 'Tasks', list: 'tasks' },
        { contents: 'saSystems', plural: 'Systems', list: 'systems' },
        { contents: 'saApplications', plural: 'Applications', list: 'applications' },
        { contents: 'saGroups', plural: 'Groups', list: 'groups' },
        { contents: 'saAgentPools', plural: 'Agent pools', list: 'agentPools' },
    ];
    const SA_NAMES = Object.fromEntries(SA_IMPORTS.map(type => [type.contents, type.name]));
    const isSaKind = (kind) => SA_IMPORTS.some(t => t.contents === kind) || SA_EXPORTS.some(t => t.contents === kind);

    // Texts that are JSON themselves (the variables of a task): masked in
    // the JSON
    const maskTexts = (value) => {
        if (Array.isArray(value)) return value.map(maskTexts);
        if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, maskTexts(v)]));
        if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
        const parsed = parseJsonText(value, null);
        if (!isPlainObject(parsed) && !Array.isArray(parsed)) return value;
        const masked = maskValues(maskTexts(parsed));
        return sameJson(masked, parsed) ? value : JSON.stringify(masked);
    };
    async function collectSaList(type, ctx) {
        const rows = await ctx.list(type.list);
        return {
            ...exportHeader(type.contents),
            secretsIncluded: SETTINGS.exportSecrets,
            items: SETTINGS.exportSecrets ? rows : maskValues(maskTexts(rows)),
        };
    }

    // Scripts with what looks like a secret in their text: that can't be
    // masked, so the user is told which ones
    const SECRET_IN_SCRIPT = /(secret|passw|pwd|token|api[-_]?key|private[-_]?key|credential)\w*["'\]]*\s*[=:]\s*["'][^"'$\s][^"']{3,}["']/i;
    const scriptsWithSecrets = (value) => (Array.isArray(value) ? value.some(scriptsWithSecrets)
        : isPlainObject(value) ? Object.entries(value).some(([key, v]) => (typeof v === 'string' && /script/i.test(key) ? SECRET_IN_SCRIPT.test(v) : scriptsWithSecrets(v)))
        : false);
    // What to say about an export: scripts, and variables whose name says
    // they are a secret while they are not marked as one
    function saNotice(files) {
        const scripts = files.flatMap(f => (f.item ? (scriptsWithSecrets(f.item) ? [f.name] : [])
            : (f.items ?? []).filter(scriptsWithSecrets).map(i => i.name ?? i.Name ?? KIND_LABELS[f.contents])));
        const variables = files.filter(f => f.contents === 'saVariable' && SECRET_NAME.test(f.name) && !isMarkedSecret(f.item) && isFilled(f.item.value))
            .map(f => f.name);
        const partial = files.filter(f => f.couldNotRead?.length).map(f => `${f.name}: ${f.couldNotRead.join('; ')}`);
        const list = (names) => [...new Set(names)].map(n => `\n  - ${n}`).join('');
        return (SETTINGS.exportSecrets ? strong('\n\nThe file has the SECRETS in it.') : '') +
            (scripts.length ? warn(`\n\nThese have a script with what may be a secret in its text, which is in the file:${list(scripts)}`) : '') +
            (variables.length ? warn(`\n\nThese variables are not marked as a secret, so their value is in the file:${list(variables)}`) : '') +
            (partial.length ? warn(`\n\nExported, but not in full (an import elsewhere refuses what it can't find by name):${list(partial)}`) : '');
    }

    // The parts of an export of Service Automation (see everythingParts)
    function saParts(kinds) {
        const ctx = saContext();
        return [
            ...SA_IMPORTS.map(type => ({ kind: type.contents, label: type.plural, list: async () => type.list(ctx), nameOf: type.nameOf,
                read: (row) => type.backup(row, ctx) })),
            ...SA_EXPORTS.map(type => ({ kind: type.contents, label: type.plural, single: true, list: async () => [type], nameOf: () => type.plural,
                read: () => collectSaList(type, ctx) })),
        ].filter(part => !kinds || kinds.includes(part.kind));
    }

    // --- Any export file ---
    // What a file is: its "contents", or a target system export (which has
    // none); null for anything else
    function importKind(data) {
        if (!isPlainObject(data)) return null;
        if (!data.contents && isPlainObject(data.configuration) && typeof data.templateIdentifier === 'string') return 'targetSystem';
        return typeof data.contents === 'string' ? data.contents : null;
    }
    // The order in which a batch imports: what others point at comes first
    const IMPORT_ORDER = ['targetSystem', 'sourceSystem', 'notificationSystem', 'customEvent', 'notifications', 'businessRule',
        'toxicPolicy', 'schedule', 'sourceConfiguration', 'aggregationConfiguration', 'personLifecycle', 'excludedPersons',
        'reconciliationConfiguration', ...SA_IMPORTS.map(type => type.contents)];
    // Files of Export-HelloID.ps1 of Service Automation come from HelloID's
    // public API, which has another form for everything: not converted, so
    // never imported. (Also by their kind: no kind of ours is called so.)
    const PUBLIC_API_KINDS = ['variable', 'delegatedForm', 'delegatedFormCategory', 'dynamicForm', 'dataSource', 'product', 'productCategory',
        'automationTask', 'group', 'agentPool'];
    const isPublicApiFile = (data) => isPlainObject(data) && (data.source === 'publicApi' || PUBLIC_API_KINDS.includes(data.contents));
    const itemImport = (kind) => [...ITEM_IMPORTS, ...SA_IMPORTS].find(t => t.contents === kind);
    // The item here for one of a file: by its ID, else by its name
    const itemHere = async (type, here, item, ctx) => (type.match ? type.match(here, item, ctx)
        : here.find(h => type.idOf(h) && type.idOf(h) === type.idOf(item)) ??
          here.find(h => sameText(type.nameOf(h), type.nameOf(item))) ?? null);
    // With what its import would do (or why it can't be imported)
    async function prepareItem(type, here, data, ctx) {
        let match = null;
        try {
            match = await itemHere(type, here, type.item(data), ctx);
        } catch (e) {
            return { match, blocked: String(e?.message ?? e), changes: [], problems: [], notes: [] };
        }
        return { match, ...await type.prepare(data, match, ctx) };
    }
    const SINGLE_IMPORTS = {
        targetSystem: (data) => importData(data),
        sourceSystem: (data) => importSourceSystemData(data),
        notificationSystem: (data) => importNotificationSystemData(data),
        notifications: (data) => importNotificationsData(data),
    };
    // Whether a file of those has what its import needs
    const SINGLE_VALID = {
        targetSystem: () => true, // (see importKind)
        sourceSystem: (data) => isPlainObject(data.system) && typeof data.system.displayName === 'string',
        notificationSystem: (data) => isPlainObject(data.system) && typeof data.system.displayName === 'string',
        notifications: (data) => Array.isArray(data.notifications),
    };
    // Notification files (Export everything has one per notification) as
    // one import: one choice and one confirmation for all of them
    function mergeNotificationFiles(files) {
        const ofKind = files.filter(f => f.kind === 'notifications');
        if (ofKind.length < 2) return files;
        const merged = {
            ...ofKind[0].data,
            secretsIncluded: ofKind.some(f => f.data.secretsIncluded === true),
            notifications: ofKind.flatMap(f => f.data.notifications),
        };
        const first = files.indexOf(ofKind[0]);
        const rest = files.filter(f => f.kind !== 'notifications');
        rest.splice(first, 0, { name: `${ofKind.length} notification files`, data: merged, kind: 'notifications' });
        return rest;
    }

    // What a page imports, in words: "business rules", "notifications or ..."
    const pageKinds = (kinds) => kinds.map(k => (KIND_LABELS[k] ?? k).toLowerCase()).join(' or ');
    const KIND_LABELS = {
        targetSystem: 'Target systems', sourceSystem: 'Source systems', notificationSystem: 'Notification systems',
        customEvent: 'Custom events', notifications: 'Notifications', businessRule: 'Business rules',
        toxicPolicy: 'Toxic policies', schedule: 'Schedules', sourceConfiguration: 'Source configuration',
        aggregationConfiguration: 'Aggregation configuration', personLifecycle: 'Person lifecycle',
        excludedPersons: 'Excluded persons', reconciliationConfiguration: 'Reconciliation configuration',
        ...Object.fromEntries([...SA_IMPORTS, ...SA_EXPORTS].map(type => [type.contents, type.plural])),
    };

    // --- Overwrite all (the menu, several files) ---
    // Every file is read and compared first, without writing anything. The
    // special cases are chosen in one dialog, and all changes are shown in
    // one overview. After a confirmation, a backup of everything that will
    // be touched is downloaded, and then everything is imported, the
    // overview showing how each item goes. A failure doesn't stop the
    // others; what needs an item that failed is not done.

    // What the imports get instead of their dialogs:
    //   plan: only work out what would change (nothing is written)
    //   decide(key, spec): the answer to a special case; spec: section,
    //       item, detail, options [{ value, label, description }], default.
    //       Each one is collected for the decisions dialog.
    //   pending(kind, name): is it made earlier in this run (kind: system,
    //       customEvent)? need(name): this item needs it
    //   skip(reason), same(), planned({ lines, notes, isNew, name, id, ids }):
    //       what an import answers instead of doing it
    function makeAuto({ plan, answers = {}, pending = () => false }) {
        const auto = {
            plan,
            decisions: [],
            needs: new Set(),
            decide(key, spec) {
                if (!auto.decisions.some(d => d.key === key)) auto.decisions.push({ key, ...spec });
                return key in answers ? answers[key] : spec.default;
            },
            pending: (kind, name) => plan && pending(kind, name),
            need: (name) => { if (name) auto.needs.add(name); },
            skip: (reason) => ({ skip: reason }),
            same: () => ({ same: true }),
            planned: (result) => ({ planned: result }),
        };
        return auto;
    }
    // The progress of an import that runs within the overview
    const quietProgress = () => ({ set() {}, failBusy() {}, close() {}, finish: async () => {} });

    // A line of the overview, from what an import answered (see makeAuto).
    // status: todo (⏳), same (✅), note (⚠️: done with a note), skip (❌)
    function overviewEntry(result, base) {
        const lines = (texts) => (texts ?? []).flatMap(text => withoutMarks(String(text)).split('\n'))
            .map(text => text.trimEnd()).filter(text => text.trim());
        if (result?.error) return { ...base, status: 'skip', details: lines([result.error]) };
        if (result?.skip) return { ...base, status: 'skip', details: lines([result.skip]) };
        if (result?.same || !result?.planned) return { ...base, status: 'same', details: ['already as in the file'], run: null };
        const notes = lines(result.planned.notes);
        return { ...base, status: notes.length ? 'note' : 'todo', details: [...lines(result.planned.lines), ...notes] };
    }

    // The imports that have their own dialogs (one file at a time): planned
    // with auto.plan, then run again with auto (checked again just before
    // it is written)
    function singlePlanner(group, importer, { nameOf, backup }) {
        return async (files, batch) => {
            const entries = [];
            for (const file of files) {
                const auto = makeAuto({ plan: true, answers: batch.answers, pending: batch.pending });
                let result;
                try { result = await importer(file.data, auto); } catch (e) { result = { error: String(e?.message ?? e) }; }
                batch.decisions.push(...auto.decisions);
                const planned = result?.planned;
                entries.push(overviewEntry(result, {
                    group,
                    // (a file of notifications says per notification whether it is new)
                    label: `"${nameOf(file.data)}"${planned?.isNew === true ? ' (new)' : planned?.isNew === false ? ' (overwrite)' : ''}`,
                    provides: nameOf(file.data),
                    needs: [...auto.needs],
                    backup: planned && !planned.isNew ? () => backup(planned, file.data) : null,
                    run: async () => {
                        const answer = await importer(file.data, makeAuto({ plan: false, answers: batch.answers }));
                        if (answer?.skip) throw new Error(answer.skip);
                        return [];
                    },
                }));
            }
            return entries;
        };
    }

    // Rules, toxic policies, custom events, schedules: as importItems, all
    // files of a type together
    function itemsPlanner(type) {
        return async (files, batch) => {
            const ctx = { ...await type.context(), pending: batch.pending };
            const here = await type.list(ctx);
            const plans = [];
            for (const { data } of files) {
                const item = type.item(data);
                const needs = [];
                ctx.need = (name) => { if (name && !needs.includes(name)) needs.push(name); };
                plans.push({ data, item, needs, label: `"${type.nameOf(item)}"`, ...await prepareItem(type, here, data, ctx) });
            }
            // A type HelloID allows only so many of: the user chooses for
            // each new one that has no room
            if (type.limit) {
                const newOnes = plans.filter(p => !p.blocked && !p.match);
                let room = type.limit - here.length;
                if (newOnes.length > room) {
                    const taken = new Set();
                    for (const plan of newOnes) {
                        const options = [
                            ...(room > 0 ? [{ value: 'add', label: 'Add it', description: `${room} place(s) left of ${type.limit}.` }] : []),
                            ...here.map(h => ({ value: `replace:${type.idOf(h)}`, label: `Replace "${type.nameOf(h)}"`,
                                description: `"${type.nameOf(h)}" is overwritten with the one of the file.` })),
                            { value: 'skip', label: 'Skip it', description: 'It is not imported.' },
                        ];
                        const answer = batch.decide(`limit:${type.contents}:${type.idOf(plan.item) ?? type.nameOf(plan.item)}`, {
                            section: `More than ${type.limit} ${type.plural.toLowerCase()} (the most HelloID allows)`,
                            item: `${plan.label} from the file`,
                            options,
                            default: options[0].value === 'add' ? 'add' : 'skip',
                        });
                        if (answer === 'add' && room > 0) {
                            room--;
                        } else if (typeof answer === 'string' && answer.startsWith('replace:') && !taken.has(answer)) {
                            taken.add(answer);
                            const replaced = here.find(h => `replace:${type.idOf(h)}` === answer);
                            ctx.need = (name) => { if (name && !plan.needs.includes(name)) plan.needs.push(name); };
                            Object.assign(plan, { match: replaced, replaces: type.nameOf(replaced) }, await type.prepare(plan.data, replaced, ctx));
                        } else {
                            plan.blocked = answer === 'add' ? `no room: HelloID allows at most ${type.limit}` : 'skipped';
                        }
                    }
                }
            }
            // At run time: the context again (systems made earlier in this
            // run are there by then), the item here again, and its changes
            let runCtx = null;
            const freshCtx = () => (runCtx ??= type.context());
            return plans.map(plan => {
                const how = plan.replaces ? `replaces "${plan.replaces}"` : plan.match ? 'overwrite' : 'new';
                const result = plan.blocked ? { skip: plan.blocked }
                    : plan.match && !plan.changes.length && !plan.problems.length && !plan.needs.length ? { same: true }
                    : { planned: { lines: plan.changes,
                        notes: [...plan.problems.map(text => `left out: ${text}`), ...plan.notes] } };
                return overviewEntry(result, {
                    group: KIND_LABELS[type.contents],
                    label: `${plan.label} (${how})`,
                    provides: type.provides?.(plan.item) ?? type.nameOf(plan.item),
                    needs: plan.needs,
                    backup: plan.match && !plan.blocked ? () => type.backup(plan.match, ctx) : null,
                    run: async () => {
                        const fresh = await freshCtx();
                        const hereNow = await type.list(fresh);
                        const matchNow = plan.replaces ? hereNow.find(h => type.idOf(h) === type.idOf(plan.match))
                            : await itemHere(type, hereNow, plan.item, fresh);
                        const now = await type.prepare(plan.data, matchNow, fresh);
                        if (now.blocked) throw new Error(now.blocked);
                        if (matchNow && !now.changes.length) return [];
                        await type.write({ ...now, match: matchNow }, fresh);
                        return [...now.problems.map(text => `left out: ${text}`), ...now.notes];
                    },
                });
            });
        };
    }

    // The settings pages: their opt-in parts are special cases
    function settingPlanner(type) {
        return async (files, batch) => {
            const entries = [];
            for (const { data } of files) {
                try {
                    const needs = [];
                    const ctx = { systems: await systemDirectory(), pending: batch.pending,
                        need: (name) => { if (name && !needs.includes(name)) needs.push(name); } };
                    const current = await type.load(ctx);
                    const plan = await type.plan(data, current, ctx);
                    const chosen = plan.parts.filter(part => part.changes.length).filter(part => !part.optIn ||
                        batch.decide(`${type.contents}:${part.key}`, {
                            section: part.optIn.section,
                            item: part.changes.join('\n'),
                            options: part.optIn.options,
                            default: true,
                        }) === true);
                    const keys = new Set(chosen.map(part => part.key));
                    const result = !chosen.length ? (plan.notes.length ? { planned: { lines: [], notes: plan.notes } } : { same: true })
                        : { planned: { lines: chosen.flatMap(part => [`${part.label}:`, ...part.changes.map(c => `  - ${c}`)]),
                            notes: plan.notes } };
                    entries.push(overviewEntry(result, {
                        group: KIND_LABELS[type.contents],
                        label: type.label,
                        needs,
                        backup: chosen.length ? async () => current : null,
                        run: chosen.length ? async () => {
                            // (as it is now, with the parts chosen in the overview)
                            const ctxNow = { systems: await systemDirectory() };
                            const planNow = await type.plan(data, await type.load(ctxNow), ctxNow);
                            for (const step of planNow.steps(keys)) await step.run();
                            return [];
                        } : null,
                    }));
                } catch (e) {
                    entries.push(overviewEntry({ error: String(e?.message ?? e) }, { group: KIND_LABELS[type.contents], label: type.label, needs: [] }));
                }
            }
            return entries;
        };
    }

    const notificationNames = (data) => (data.notifications ?? []).filter(isPlainObject).map(n => n.name).join('", "');
    const PLANNERS = {
        targetSystem: singlePlanner(KIND_LABELS.targetSystem, (data, auto) => importData(data, { auto }), {
            nameOf: (data) => data.displayName ?? data.configuration?.displayName ?? '?',
            backup: (planned) => collectSystemExport(String(planned.name).trim()),
        }),
        sourceSystem: singlePlanner(KIND_LABELS.sourceSystem, (data, auto) => importSourceSystemData(data, { auto }), {
            nameOf: (data) => data.system?.displayName ?? '?',
            backup: (planned) => collectSourceSystemExport(planned.id),
        }),
        notificationSystem: singlePlanner(KIND_LABELS.notificationSystem, (data, auto) => importNotificationSystemData(data, { auto }), {
            nameOf: (data) => data.system?.displayName ?? '?',
            backup: (planned) => collectNotificationSystemExport(planned.id),
        }),
        notifications: singlePlanner(KIND_LABELS.notifications, (data, auto) => importNotificationsData(data, { auto }), {
            nameOf: notificationNames,
            backup: (planned) => (planned.ids.length ? collectNotificationsExport(planned.ids) : null),
        }),
        ...Object.fromEntries([...ITEM_IMPORTS, ...SA_IMPORTS].map(type => [type.contents, itemsPlanner(type)])),
        ...Object.fromEntries(SETTING_IMPORTS.map(type => [type.contents, settingPlanner(type)])),
    };

    // The special cases, all in one dialog: per case its options, each
    // with what it does. Resolves to { key: value }, or null (cancelled).
    function chooseDecisions(decisions) {
        return new Promise(resolve => {
            addStyles();
            const dialog = make('dialog', { className: `${DIALOG_CLASS} tm-choose` });
            const body = make('div', { className: 'tm-dialog-content' },
                make('pre', {}, 'These need a choice before the overview. What is chosen applies to this import only.'));
            const picks = [];
            const sections = [...new Set(decisions.map(d => d.section))];
            sections.forEach(section => {
                const box = make('div', { className: 'tm-choose-group' }, make('strong', {}, section));
                decisions.filter(d => d.section === section).forEach(decision => {
                    const radioName = `tm-decision-${Math.random().toString(36).slice(2)}`;
                    const item = make('div', { className: 'tm-decision' },
                        make('div', {}, decision.item),
                        decision.detail ? make('pre', { className: 'text-muted' }, decision.detail) : null);
                    decision.options.forEach((option, i) => {
                        const radio = make('input', { type: 'radio', name: radioName, checked: option.value === decision.default });
                        radio.addEventListener('change', () => { picks.find(p => p.key === decision.key).index = i; });
                        item.appendChild(make('label', { className: 'tm-choose-item' }, radio, ` ${option.label}`,
                            option.description ? make('small', { className: 'text-muted' }, ` ${option.description}`) : null));
                    });
                    picks.push({ key: decision.key, options: decision.options,
                        index: Math.max(0, decision.options.findIndex(o => o.value === decision.default)) });
                    box.appendChild(item);
                });
                body.appendChild(box);
            });
            let answer = null;
            const cancel = make('button', { type: 'button', className: 'btn btn-sm btn-default' }, 'Cancel');
            const next = make('button', { type: 'button', className: 'btn btn-sm btn-primary' }, 'Next');
            cancel.addEventListener('click', () => dialog.close());
            next.addEventListener('click', () => {
                answer = Object.fromEntries(picks.map(p => [p.key, p.options[p.index].value]));
                dialog.close();
            });
            dialog.addEventListener('close', () => {
                dialog.remove();
                resolve(answer);
            });
            dialog.addEventListener('keydown', (e) => e.stopPropagation());
            dialog.append(make('h5', {}, 'Overwrite all: special cases'), body,
                make('div', { className: 'tm-dialog-footer' }, make('span', { style: 'margin-right: auto' }), cancel, next));
            document.body.appendChild(dialog);
            dialog.showModal();
            body.focus();
        });
    }

    // All changes in one card: first to confirm, then how they go.
    //   confirmed: resolves to true (Confirm) or false (Cancel)
    //   render():  shows the entries as they are now
    //   finish(message): the closing text; resolves when it is closed
    const OVERVIEW_ICONS = { todo: '⏳', running: '⏳', same: '✅', done: '✅', note: '⚠️', skip: '❌', failed: '❌' };

    function showOverview(title, intro, entries) {
        let closing = '';
        const text = () => intro + [...new Set(entries.map(e => e.group))].map(group => `\n\n${strong(group)}\n` +
            entries.filter(e => e.group === group).map(e => {
                const line = [`${OVERVIEW_ICONS[e.status]} ${e.label}${e.status === 'running' ? ' (busy)' : ''}`,
                    ...e.details.map(detail => `      ${detail}`)].join('\n');
                return ['skip', 'failed'].includes(e.status) ? error(line) : e.status === 'note' ? warn(line) : line;
            }).join('\n')).join('') + closing;

        const dialog = make('dialog', { className: DIALOG_CLASS });
        const body = make('pre', { tabIndex: 0 });
        const render = () => renderMessage(body, text());
        const copy = make('button', { type: 'button', className: 'btn btn-sm btn-primary tm-dialog-copy' }, 'Copy text');
        copy.style.marginRight = 'auto';
        copy.addEventListener('click', async () => {
            copy.textContent = await copyToClipboard(withoutMarks(text())) ? 'Copied' : 'Copy failed';
            setTimeout(() => { copy.textContent = 'Copy text'; }, SETTINGS.copyFeedbackMs);
        });
        const cancel = make('button', { type: 'button', className: 'btn btn-sm btn-default' }, 'Cancel');
        const confirm = make('button', { type: 'button', className: 'btn btn-sm btn-primary' }, 'Confirm and import');
        const close = make('button', { type: 'button', className: 'btn btn-sm btn-primary', hidden: true, disabled: true }, 'Close');
        let running = false;
        let resolveConfirmed;
        const confirmed = new Promise(resolve => { resolveConfirmed = resolve; });
        cancel.addEventListener('click', () => dialog.close());
        confirm.addEventListener('click', () => {
            running = true;
            cancel.hidden = true;
            confirm.hidden = true;
            close.hidden = false;
            resolveConfirmed(true);
        });
        close.addEventListener('click', () => dialog.close());
        dialog.addEventListener('cancel', (e) => { if (running) e.preventDefault(); });
        dialog.addEventListener('keydown', (e) => e.stopPropagation());
        const closed = new Promise(resolve => dialog.addEventListener('close', () => {
            dialog.remove();
            resolveConfirmed(false);
            resolve();
        }));
        dialog.append(make('h5', {}, title), body, make('div', { className: 'tm-dialog-footer' }, copy, cancel, confirm, close));
        render();
        addStyles();
        document.body.appendChild(dialog);
        dialog.showModal();
        body.focus();
        if (!entries.some(e => ['todo', 'note'].includes(e.status))) confirm.disabled = true; // nothing to do
        else if (hasWarnings(text())) holdButtons([confirm]);
        return {
            confirmed,
            render,
            finish(message) {
                closing = `\n\n${message}`;
                render();
                close.disabled = false;
                close.focus();
                return closed;
            },
        };
    }

    async function overwriteAll(files, kinds) {
        // What this run makes, by name: what points at it is found when it is written
        const pendingNames = { system: new Set(), customEvent: new Set(), notificationSystem: new Set() };
        const pendingKind = { targetSystem: 'system', sourceSystem: 'system', notificationSystem: 'notificationSystem', customEvent: 'customEvent' };
        SA_IMPORTS.forEach(type => {
            pendingNames[type.contents] = new Set();
            pendingKind[type.contents] = type.contents;
        });
        files.forEach(({ kind, data }) => {
            const name = isSaKind(kind) ? itemImport(kind).nameOf(itemImport(kind).item(data)) : kind === 'targetSystem' ? data.displayName ?? data.configuration?.displayName
                : ['sourceSystem', 'notificationSystem'].includes(kind) ? data.system?.displayName
                : kind === 'customEvent' ? data.customEvent?.name : null;
            if (typeof name === 'string' && pendingKind[kind]) pendingNames[pendingKind[kind]].add(name.trim());
        });
        // Target systems that others of the files depend on go first, so those find them
        const targetName = (data) => String(data.displayName ?? data.configuration?.displayName ?? '').trim();
        const targets = files.filter(f => f.kind === 'targetSystem');
        const ordered = [];
        while (targets.length) {
            const ready = targets.findIndex(f => !(f.data.configuration?.dependOnSystems ?? []).some(d =>
                targets.some(o => o !== f && targetName(o.data) === String(d?.displayName ?? '').trim())));
            ordered.push(...targets.splice(Math.max(ready, 0), 1)); // (a circle: in file order)
        }
        files = [...ordered, ...files.filter(f => f.kind !== 'targetSystem')];
        const pending = (kind, name) => typeof name === 'string' && pendingNames[kind]?.has(name.trim());

        const planAll = async (answers) => {
            const decisions = [];
            const decide = (key, spec) => {
                if (!decisions.some(d => d.key === key)) decisions.push({ key, ...spec });
                return key in answers ? answers[key] : spec.default;
            };
            const reading = showProgress('Overwrite all: reading what is here (nothing is changed yet)',
                kinds.map(kind => KIND_LABELS[kind] ?? kind));
            const entries = [];
            for (const [i, kind] of kinds.entries()) {
                reading.set(i, 'busy');
                try {
                    entries.push(...await PLANNERS[kind](files.filter(f => f.kind === kind), { answers, decisions, decide, pending }));
                    reading.set(i, 'done');
                } catch (e) {
                    entries.push(overviewEntry({ error: String(e?.message ?? e) }, { group: KIND_LABELS[kind] ?? kind, label: 'these files', needs: [] }));
                    reading.set(i, 'failed');
                }
            }
            reading.close();
            return { entries, decisions };
        };

        let { entries, decisions } = await planAll({});
        if (decisions.length) {
            const answers = await chooseDecisions(decisions);
            if (!answers) return false;
            if (decisions.some(d => !sameJson(answers[d.key], d.default))) ({ entries } = await planAll(answers));
        }

        const intro = 'All changes of this import. ⏳ will be done, ✅ already as in the file, ⚠️ will be done with a note, ' +
                      '❌ will not be done. Nothing is written before you confirm; a backup of everything that is touched ' +
                      'is downloaded first.';
        const overview = showOverview('Overwrite all', intro, entries);
        if (!await overview.confirmed) return false;

        // The backup of everything that will be touched, before anything is written
        const backup = { group: 'Backup', label: 'Backup of everything that will be touched', status: 'running', details: [] };
        entries.unshift(backup);
        overview.render();
        const toDo = entries.filter(e => e !== backup && ['todo', 'note'].includes(e.status));
        try {
            const exports = [];
            for (const entry of toDo.filter(e => e.backup)) {
                const file = await entry.backup();
                if (file) exports.push(file);
            }
            downloadFile(JSON.stringify({ ...exportHeader('backups'), files: exports }, null, 2),
                `Overwrite all - backup before import - ${isoDate()}.json`);
            Object.assign(backup, { status: 'done', details: [`${exports.length} item(s), downloaded`] });
        } catch (e) {
            Object.assign(backup, { status: 'failed', details: [String(e?.message ?? e)] });
            toDo.forEach(entry => Object.assign(entry, { status: 'skip', details: ['not done: the backup failed'] }));
            await overview.finish(error('Nothing was imported, as the backup could not be made.'));
            return false;
        }

        importBatch = { reload: false };
        const failed = new Set();
        try {
            for (const entry of toDo) {
                const missing = (entry.needs ?? []).filter(name => failed.has(name));
                if (missing.length) {
                    Object.assign(entry, { status: 'failed', details: [`not done: it needs "${missing.join('", "')}", which failed`] });
                    if (entry.provides) failed.add(entry.provides);
                    overview.render();
                    continue;
                }
                entry.status = 'running';
                overview.render();
                try {
                    const notes = (await entry.run?.()) ?? [];
                    Object.assign(entry, notes.length ? { status: 'note', details: notes } : { status: 'done' });
                } catch (e) {
                    Object.assign(entry, { status: 'failed', details: [String(e?.message ?? e)] });
                    if (entry.provides) failed.add(entry.provides);
                }
                overview.render();
            }
            const count = (status) => toDo.filter(e => e.status === status).length;
            await overview.finish(`Import finished: ${count('done') + count('note')} done (${count('note')} with a note), ` +
                `${count('failed')} failed.` + (count('failed') ? error('\nSee the ❌ lines above.') : '') +
                '\n\nNew items that can be switched on start disabled; business rules are saved as drafts. ' +
                (kinds.some(isSaKind) ? '(Categories and approval workflows are as in the file.) ' : '') +
                'The page reloads when you close this message.');
        } finally {
            importBatch = null;
        }
        location.reload();
        return true;
    }

    // Picks files and imports each; only: the kinds this page imports (a
    // backup file: only its parts of those kinds, the others are left out
    // without a word)
    async function importFiles(only = null) {
        // (Service Automation doesn't need the Provisioning API server)
        const needsGateway = () => {
            if (!gateway) throw new Error('No request of HelloID seen yet. Open a page of HelloID Provisioning, wait until it has loaded, and try again.');
        };
        if (only && !only.every(isSaKind)) needsGateway();
        const picked = await pickImportFiles();
        if (!picked) return false;
        let files = [];
        const skipped = [];
        let others = 0; // (parts of a backup for other pages)
        for (const { name, text } of picked) {
            let data;
            try { data = JSON.parse(text); } catch { skipped.push(`${name}: not a valid JSON file`); continue; }
            // A backup of an import: the files in it
            const backup = data?.contents === 'backups' && Array.isArray(data.files);
            const entries = backup ? data.files.map((d, i) => [`${name} (${i + 1})`, d]) : [[name, data]];
            for (const [entryName, entry] of entries) {
                const kind = importKind(entry);
                const known = kind && (IMPORT_ORDER.includes(kind));
                const exportOnly = SA_EXPORTS.find(t => t.contents === kind);
                const items = itemImport(kind);
                const settings = SETTING_IMPORTS.find(t => t.contents === kind);
                const valid = items ? items.valid(entry) : settings ? settings.valid(entry) : SINGLE_VALID[kind]?.(entry);
                if (isPublicApiFile(entry)) {
                    skipped.push(`${entryName}: made with HelloID's public API (Export-HelloID.ps1): it has another form than HelloID's own pages use, and can't be imported here`);
                } else if (backup && (known || exportOnly) && only && !only.includes(kind)) others++;
                else if (exportOnly) skipped.push(`${entryName}: ${exportOnly.plural.toLowerCase()} can only be exported`);
                else if (!known) skipped.push(`${entryName}: not an export file this script knows`);
                else if (only && !only.includes(kind)) skipped.push(`${entryName}: not ${pageKinds(only)}`);
                else if (!valid) skipped.push(`${entryName}: the file is incomplete`);
                else files.push({ name: entryName, data: entry, kind });
            }
        }
        files = mergeNotificationFiles(files);
        if (files.some(f => !isSaKind(f.kind))) needsGateway();
        const skippedText = skipped.length ? warn(`\n\nSkipped:\n${skipped.map(s => `  - ${s}`).join('\n')}`) : '';
        if (!files.length) {
            await showDialog('Import', (others ? `The file has no ${pageKinds(only)}.` : 'Nothing to import.') + skippedText);
            return false;
        }
        const kinds = IMPORT_ORDER.filter(k => files.some(f => f.kind === k));
        // A page button with only its own kind: straight to its import
        if (only ? skipped.length || kinds.length > 1 : files.length > 1 || skipped.length) {
            const summary = kinds.map(k => `  - ${KIND_LABELS[k] ?? k}: ` + (k === 'notifications'
                ? `${files.find(f => f.kind === k).data.notifications.length} notification(s)` : `${files.filter(f => f.kind === k).length} file(s)`)).join('\n');
            const othersText = others ? `\n\n${others} other part(s) of the backup are not for this page.` : '';
            // (the page buttons: one by one only)
            const answer = await showDialog('Import', `In this order:\n${summary}${othersText}${skippedText}\n\n` +
                (only ? 'Each import has its own choices and confirmation.'
                    : 'One by one: each import has its own choices and confirmation.\n' +
                      strong('Overwrite all: everything that matches is overwritten, and what does not match is made new, ' +
                             'without asking per item.') + ' You choose the special cases once, then see all changes in one ' +
                      'overview, and confirm them before anything is written.'),
            { confirm: true, confirmLabel: 'One by one', alternative: only ? null : 'Overwrite all' });
            if (!answer) return false;
            if (answer === 'alternative') return overwriteAll(files, kinds);
        }
        importBatch = { reload: false };
        try {
            for (const kind of kinds) {
                const ofKind = files.filter(f => f.kind === kind);
                const items = itemImport(kind);
                const settings = SETTING_IMPORTS.find(t => t.contents === kind);
                const runs = items ? [() => importItems(items, ofKind)]
                    : ofKind.map(f => () => (settings ? importSetting(settings, f.data) : SINGLE_IMPORTS[kind](f.data)));
                for (const run of runs) {
                    try {
                        await run();
                    } catch (e) {
                        if (!e?.shown) await showDialog('Import failed', error(String(e?.message ?? e)));
                        const last = kind === kinds[kinds.length - 1] && run === runs[runs.length - 1];
                        if (!last && !await showDialog('Import', 'Go on with the other files?', { confirm: true })) return false;
                    }
                }
            }
        } finally {
            const reload = importBatch.reload;
            importBatch = null;
            if (reload) location.reload();
        }
        return true;
    }

    // The browser opens a file picker only right after a click on the page:
    // a click in the Tampermonkey menu doesn't count. So the menu opens a
    // dialog first, and its button (a click on the page) opens the picker.
    GM_registerMenuCommand('Import HelloID export files…', async () => {
        try {
            if (!await showDialog('Import HelloID export files', 'Choose the export files to import: one file, or several at once ' +
                '(e.g. all files of an export folder). Each file goes to its own import, with its own choices and confirmation.',
            { confirm: true, confirmLabel: 'Choose files', confirmIcon: 'fa-solid fa-upload' })) return;
            await importFiles();
        } catch (e) {
            if (!e?.shown) showDialog('Import failed', error(String(e?.message ?? e)));
        }
    });

    // --- Export everything (the menu): a full backup in one file ---
    // Every item of every type, each as the export file of its own export
    // (the Export buttons, Export-HelloID.ps1), together in one file that
    // "Import HelloID export files" reads again (contents "backups"). An
    // item that can't be read doesn't stop the rest: the file then says
    // which ones are missing. Secrets as the setting says.
    // The parts, in the order of the import: { label, list() -> items,
    // nameOf(item), read(item) -> its export file }
    function everythingParts() {
        const listed = (path) => async () => rowsOf(await fetchFromGateway(path));
        const items = ITEM_IMPORTS.map(type => {
            let ctx = null;
            return {
                label: KIND_LABELS[type.contents],
                list: async () => {
                    ctx = await type.context();
                    return type.list(ctx);
                },
                nameOf: type.nameOf,
                read: (item) => type.backup(item, ctx),
            };
        });
        return [
            { label: KIND_LABELS.targetSystem, list: async () => (await fetchSystems()).filter(s => typeof s?.displayName === 'string'),
                nameOf: (s) => s.displayName, read: (s) => collectSystemExport(s.displayName.trim()) },
            { label: KIND_LABELS.sourceSystem, list: listed(SOURCE_SYSTEMS_PATH),
                nameOf: (s) => s.displayName, read: (s) => collectSourceSystemExport(s.systemId) },
            { label: KIND_LABELS.notificationSystem, list: listed(NOTIFICATION_SYSTEMS_PATH),
                nameOf: (s) => s.displayName, read: (s) => collectNotificationSystemExport(s.systemId) },
            // (one notification per file, as Export-HelloID.ps1 does)
            { label: KIND_LABELS.notifications, list: listed(ALL_NOTIFICATIONS_PATH),
                nameOf: (n) => n.name, read: (n) => collectNotificationsExport([n.identifier]) },
            ...items,
            // The settings pages: one each
            ...SETTING_IMPORTS.map(type => ({
                label: type.label,
                single: true, // (no count)
                list: async () => [type],
                nameOf: () => type.label,
                read: async () => type.load({ systems: await systemDirectory() }),
            })),
        ];
    }

    async function exportEverything() {
        if (!gateway) throw new Error('No request of HelloID seen yet. Open a page of HelloID Provisioning, wait until it has loaded, and try again.');
        if (!await showDialog('Export everything', 'A full backup of this HelloID environment in one file: every target system, ' +
            'source system, notification system, notification, custom event, business rule, toxic policy and schedule, and ' +
            'the settings pages (source configuration, aggregation, person lifecycle, excluded persons, reconciliation).\n\n' +
            'Excluded persons are persons: the file has their personal data. ' +
            (SETTINGS.exportSecrets ? strong('The file has the SECRETS in it (setting "Export: include secrets").')
                : 'Secrets are written as "***" (setting "Export: include secrets").') +
            '\n\nThis may take a while; a card shows the progress. "Import HelloID export files" reads the file again.',
        { confirm: true, confirmLabel: 'Choose where to save', confirmIcon: 'fa-solid fa-download' })) return false;

        return exportParts('Export everything', `HelloID backup - ${location.hostname} - ${isoDate()}.json`, everythingParts(),
            () => (SETTINGS.exportSecrets ? warn('\n\nThe file has the SECRETS in it.') : '') +
                '\n\nKeep the file safe: it has the personal data of the excluded persons.');
    }

    // Parts (see everythingParts) in one file. notice(files): what to say
    // about it when it is done.
    async function exportParts(title, fileName, parts, notice) {
        let handle = null;
        if (typeof pageWindow.showSaveFilePicker === 'function') {
            try {
                handle = await pageWindow.showSaveFilePicker({
                    suggestedName: fileName,
                    types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
                });
            } catch (e) {
                if (e?.name === 'AbortError') return false; // cancelled
                throw e;
            }
        }

        const progress = showProgress(title, [...parts.map(part => part.label), 'Save the file']);
        const files = [];
        const failed = [];
        for (const [i, part] of parts.entries()) {
            progress.set(i, 'busy');
            let list;
            try {
                list = await part.list();
            } catch (e) {
                failed.push(`${part.label}: the list could not be read (${e?.message ?? e})`);
                progress.set(i, 'failed', 'the list could not be read');
                continue;
            }
            let done = 0;
            let missed = 0;
            for (const item of list) {
                progress.set(i, 'busy', `${done + missed + 1}/${list.length}`);
                try {
                    const file = await part.read(item);
                    if (file) files.push(file);
                    done++;
                } catch (e) {
                    missed++;
                    failed.push(`${part.label}: "${part.nameOf(item)}" (${e?.message ?? e})`);
                }
            }
            progress.set(i, missed && !done ? 'failed' : 'done',
                part.single && !missed ? '' : `${done}/${list.length}${missed ? `, ${missed} failed` : ''}`);
        }

        const save = parts.length;
        progress.set(save, 'busy');
        try {
            const json = JSON.stringify({
                ...exportHeader('backups'),
                secretsIncluded: SETTINGS.exportSecrets,
                complete: !failed.length,
                ...(failed.length ? { couldNotRead: failed } : {}),
                files,
            }, null, 2);
            if (handle) {
                const writable = await handle.createWritable();
                await writable.write(json);
                await writable.close();
            } else {
                downloadFile(json, fileName);
            }
            progress.set(save, 'done', `${files.length} item(s)`);
        } catch (e) {
            progress.set(save, 'failed');
            await progress.finish(error(`Export failed: ${e?.message ?? e}`));
            throw Object.assign(new Error(String(e?.message ?? e)), { shown: true });
        }
        await progress.finish(`Export finished: ${files.length} item(s) in "${handle?.name ?? fileName}".` +
            (failed.length ? error(`\n\nNot in the file, as they could not be read:\n${failed.map(f => `  - ${f}`).join('\n')}`) : '') +
            notice(files));
        return true;
    }

    GM_registerMenuCommand('Export everything (full backup)…', () => {
        exportEverything().catch(e => { if (!e?.shown) showDialog('Export failed', error(String(e?.message ?? e))); });
    });

    // --- Service Automation: export, and the buttons ---
    // A file of its own, apart from "Export everything": it needs other
    // rights (a Provisioning admin may not have them, and then every full
    // backup would be incomplete), and works on any page of the portal,
    // also where the Provisioning API server isn't known.
    const saExportIntro = () => (SETTINGS.exportSecrets
        ? strong('The file has the SECRETS in it: the values of secret variables (setting "Export: include secrets").')
        : 'Secrets are written as "***" (setting "Export: include secrets"); an import keeps the value that is there, so such a ' +
          'file can\'t bring back a changed secret.') +
        ' Scripts and forms are text: a secret in those is always in the file.';

    const exportServiceAutomation = (kinds, name) => exportParts(`Service Automation: export ${name}`,
        `HelloID Service Automation - ${fileSafe(name)} - ${location.hostname} - ${isoDate()}.json`, saParts(kinds), saNotice);

    // The menu: choose what goes in the file. (Its last button is a click
    // on the page, so the save dialog may open.)
    async function chooseSaExport() {
        const answer = await chooseImport('Service Automation: export', {
            intro: `${saExportIntro()}\n\n"Import HelloID export files" reads the file again.`,
            groups: [
                { title: 'What to export', items: SA_IMPORTS.map(t => ({ key: t.contents, label: t.plural })) },
                { title: 'What can\'t be imported (a record only)', items: SA_EXPORTS.map(t => ({ key: t.contents, label: t.plural })) },
            ],
        });
        if (!answer) return false;
        const all = answer.chosen.size === SA_IMPORTS.length + SA_EXPORTS.length;
        const only = answer.chosen.size === 1 ? KIND_LABELS[[...answer.chosen][0]] : 'selection';
        return exportServiceAutomation([...answer.chosen], all ? 'everything' : only);
    }
    GM_registerMenuCommand('Service Automation: export…', () => {
        chooseSaExport().catch(e => { if (!e?.shown) showDialog('Export failed', error(String(e?.message ?? e))); });
    });

    // Export and Import buttons on the pages of the lists, in the bottom
    // right corner of the window (the pages are of several kinds, and of
    // most of them we have no HTML)
    const SA_BUTTON_PAGES = [
        [/^\/admin\/variablelibrary\/?$/i, 'saVariable'],
        [/^\/admin\/selfservice\/categories\/?$/i, 'saProductCategory'],
        [/^\/admin\/delegatedforms\/categories\/?$/i, 'saDelegatedFormCategory'],
        [/^\/admin\/applicationcategories\/?$/i, 'saApplicationCategory'],
        [/^\/admin\/dynamicforms\/?$/i, 'saDynamicForm'],
        [/^\/admin\/selfservice\/approvalworkflow\/?$/i, 'saApprovalWorkflow'],
        [/^\/admin\/powershell\/?$/i, 'saPowerShellScript'],
        [/^\/admin\/selfservice\/products\/?$/i, 'saProduct'],
        [/^\/admin\/delegatedforms\/?$/i, 'saDelegatedForm'],
        [/^\/admin\/datasources\/datasource\/?$/i, 'saDataSources'],
        [/^\/admin\/automation\/?$/i, 'saTasks'],
        [/^\/admin\/automationsystems\/?$/i, 'saSystems'],
        [/^\/admin\/applications\/?$/i, 'saApplications'],
        [/^\/admin\/groups?\/?$/i, 'saGroups'],
        [/^\/admin\/agents\/pools\/?$/i, 'saAgentPools'],
    ];
    const SA_BUTTONS_ID = 'tm-sa-buttons';
    function addSaButtons() {
        const kind = pageWindow.top === pageWindow.self ? SA_BUTTON_PAGES.find(([page]) => page.test(location.pathname))?.[1] : null;
        const present = document.getElementById(SA_BUTTONS_ID);
        if (present && present.dataset.kind === kind) return;
        present?.remove();
        if (!kind || !document.body) return;
        const name = KIND_LABELS[kind].toLowerCase();
        const button = (icon, label, title, run) => {
            const btn = createActionButton(icon, title, run, 'btn btn-sm btn-default');
            btn.append(make('span', {}, ` ${label}`));
            return btn;
        };
        const box = make('div', { id: SA_BUTTONS_ID },
            button('fa-solid fa-download', 'Export', `Export all ${name} to a JSON file`, async () =>
                await showDialog(`Export ${name}`, saExportIntro(), { confirm: true, confirmLabel: 'Choose where to save', confirmIcon: 'fa-solid fa-download' }) &&
                exportServiceAutomation([kind], KIND_LABELS[kind])),
            itemImport(kind) ? button('fa-solid fa-upload', 'Import', `Import ${name} from exported JSON files`, () => importFiles([kind])) : null);
        box.dataset.kind = kind;
        Object.assign(box.style, { position: 'fixed', right: '24px', bottom: '24px', zIndex: '1040', display: 'flex', gap: '5px',
            boxShadow: '0 2px 8px rgba(0,0,0,.25)' });
        document.body.appendChild(box);
    }

    // An Import button on the pages of these types, in the page's header
    // (spot: where; the button is small, or "large" next to HelloID's
    // full-size buttons), or else in the bottom right corner of the window
    const headingOf = (selector) => () => {
        const heading = document.querySelector(selector);
        return heading && { el: heading, where: 'append' };
    };
    // Before HelloID's blue Add button (the button gets its size)
    const beforeAdd = (selector) => () => {
        const add = document.querySelector(selector);
        return add && { el: add, where: 'before', like: add };
    };
    // The blue button with a + on a page we have no HTML of
    const ADD_BUTTON = 'router-outlet ~ * button.btn-complete:has(i.fa-plus)';
    const IMPORT_PAGES = [
        { route: '#/source/aggregation/overview', tab: 'Configuration', kinds: ['aggregationConfiguration'], label: 'the aggregation configuration' },
        { route: '#/source/schedules/overview', kinds: ['schedule'], label: 'schedules', spot: beforeAdd(ADD_BUTTON) },
        ...['layers/displayName', 'layers/primaryContract', 'layers/primaryManager', 'custom-fields'].map(page => ({
            route: `#/source/general/${page}/edit`, kinds: ['sourceConfiguration'], label: 'the source configuration',
            // Before Cancel and Save
            spot: () => {
                const save = document.querySelector('[data-cy="display-name-layer-save"], [data-cy="custom-fields-save"]');
                return save && { el: save.parentElement, where: 'prepend', large: true };
            },
        })),
        { route: '#/business/rules', tab: 'Rules', orNoTab: true, kinds: ['businessRule'], label: 'business rules',
            spot: beforeAdd('button[data-cy="add-rule"]') },
        { route: '#/business/rules', tab: 'Toxic policy', kinds: ['toxicPolicy'], label: 'toxic policies',
            spot: beforeAdd('helloid-toxic-combinations-grid button.btn-complete') },
        { route: '#/business/exclusions', kinds: ['excludedPersons'], label: 'excluded persons',
            spot: () => {
                const heading = [...document.querySelectorAll('helloid-exclusions-overview h4')].find(h => /excluded/i.test(h.textContent));
                return heading && { el: heading, where: 'append' };
            } },
        { route: '#/business/person-lifecycle', kinds: ['personLifecycle'], label: 'the person lifecycle',
            spot: headingOf('helloid-person-lifecycle-configuration h4') },
        { route: '#/business/custom-events', kinds: ['customEvent'], label: 'custom events',
            spot: beforeAdd('helloid-custom-events-overview h4 ~ button.btn-complete') },
        { route: '#/business/reconciliation', tab: 'Configuration', kinds: ['reconciliationConfiguration'], label: 'the reconciliation configuration',
            // Before "Create report"
            spot: () => {
                const group = document.querySelector('helloid-reconciliation-overview h4 + div');
                return group && { el: group, where: 'prepend', large: true };
            } },
    ];
    const PAGE_IMPORT_ID = 'tm-page-import';

    function importPage() {
        const [route, query = ''] = location.hash.split('?');
        const tab = new URLSearchParams(query).get('tab');
        return IMPORT_PAGES.find(p => route === p.route && (!p.tab || tab === p.tab || (p.orNoTab && !tab))) ?? null;
    }

    function addPageImportButton() {
        const page = importPage();
        let btn = document.getElementById(PAGE_IMPORT_ID);
        if (btn && btn.dataset.page !== page?.label) {
            btn.remove();
            btn = null;
        }
        if (!page) return;
        if (!btn) {
            btn = createActionButton('fa-solid fa-upload', `Import ${page.label} from exported JSON files`, () => importFiles(page.kinds));
            btn.id = PAGE_IMPORT_ID;
            btn.dataset.page = page.label;
            btn.append(make('span', { className: 'tm-page-import-label' }, ' Import'));
        }
        const spot = page.spot?.();
        // (Angular may render the header again: then it is put back)
        if (spot) {
            if (btn.isConnected && btn.tmSpot === spot.el) return;
            btn.tmSpot = spot.el;
            // Next to an Add button: its size, and the label only with its
            // full size
            const small = spot.like ? spot.like.classList.contains('btn-xs') : !spot.large;
            btn.className = `btn ${small ? 'btn-xs ' : ''}btn-default` +
                [...(spot.like?.classList ?? [])].filter(c => /^(m[tb]-|!?px-)/.test(c)).map(c => ` ${c}`).join('');
            btn.removeAttribute('style');
            if (spot.where === 'append') btn.style.marginLeft = '10px';
            else btn.style.marginRight = '5px';
            // A header that spreads its items out: keep it with the Add button
            if (spot.where === 'before' && (spot.el.parentElement.classList.contains('justify-between') ||
                /space-between/.test(getComputedStyle(spot.el.parentElement).justifyContent))) {
                btn.style.marginLeft = 'auto';
            }
            btn.querySelector('.tm-page-import-label').hidden = small;
            if (spot.where === 'before') spot.el.before(btn);
            else if (spot.where === 'prepend') spot.el.prepend(btn);
            else spot.el.append(btn);
        } else if (!btn.isConnected || (btn.tmSpot && !btn.tmSpot.isConnected)) {
            btn.tmSpot = null;
            btn.className = 'btn btn-sm btn-default';
            btn.querySelector('.tm-page-import-label').hidden = false;
            Object.assign(btn.style, { position: 'fixed', right: '24px', bottom: '24px', zIndex: '1040', margin: '0',
                boxShadow: '0 2px 8px rgba(0,0,0,.25)' });
            document.body.appendChild(btn);
        }
    }

    // =====================================================================
    // Variable library: unsaved changes
    // =====================================================================
    // Leaving the page with changes that are not saved asks first: a
    // changed value, a variable encrypted or no longer encrypted, one
    // added or deleted, or text in the row for a new variable that was
    // not added with + yet. A link on the page (also Cancel) gets our own
    // dialog, which lists the changes; closing the tab, reloading or
    // typing an address gets the browser's "Leave site?" (it can't be
    // replaced).
    // The page has no state of its own we can read, so the rows are
    // compared with how they were at the first click or key in the list
    // after it was loaded (before that, only the row for a new variable is
    // there). The list is loaded again after a save: then that starts over.

    const VARIABLE_LIBRARY_PAGE = /^\/admin\/variablelibrary\/?$/i;
    const VARIABLE_LIST = 'helloid-variable-library';
    const VARIABLE_ROW = `${VARIABLE_LIST} tr[helloid-variable-editor]`;
    let variablesListed = false; // HelloID has its list (see WATCHES)
    let variablesBaseline = null; // name -> { value, secret }; null: none yet
    let leavingVariables = false; // the user chose to leave: don't ask again

    const onVariableLibrary = () => pageWindow.top === pageWindow.self && VARIABLE_LIBRARY_PAGE.test(location.pathname);

    function variablesLoaded() {
        variablesListed = true;
        variablesBaseline = null;
    }

    // The rows of the list; newRow: the row for a new variable (the one
    // with the + button)
    function readVariableRows() {
        const variables = new Map();
        let newRow = null;
        document.querySelectorAll(VARIABLE_ROW).forEach(row => {
            if (row.querySelector('.col-actions i.fa-plus')) {
                newRow = row;
                return;
            }
            const name = row.querySelector('.col-name input')?.value ?? '';
            // (the same name twice: both are kept)
            let key = name;
            for (let n = 2; variables.has(key); n++) key = `${name} (${n})`;
            variables.set(key, {
                value: row.querySelector('.col-value input')?.value ?? '',
                // The first button: encrypt or not, blue when encrypted
                secret: !!row.querySelector('.col-actions button')?.classList.contains('btn-complete'),
            });
        });
        return { variables, newRow };
    }

    // What is not saved, as lines of text; none: an empty list
    function unsavedVariableChanges() {
        if (!onVariableLibrary()) return [];
        const { variables, newRow } = readVariableRows();
        const lines = [];
        if (variablesBaseline) {
            const changed = [];
            const added = [];
            variables.forEach((now, name) => {
                const before = variablesBaseline.get(name);
                if (!before) {
                    added.push(name);
                    return;
                }
                const what = [
                    before.value !== now.value && 'value',
                    before.secret !== now.secret && (now.secret ? 'encrypted' : 'no longer encrypted'),
                ].filter(Boolean);
                if (what.length) changed.push(`${name} (${what.join(', ')})`);
            });
            const deleted = [...variablesBaseline.keys()].filter(name => !variables.has(name));
            if (changed.length) lines.push(`Changed: ${changed.join(', ')}`);
            if (added.length) lines.push(`Added: ${added.join(', ')}`);
            if (deleted.length) lines.push(`Deleted: ${deleted.join(', ')}`);
        }
        if (newRow && [...newRow.querySelectorAll('input')].some(input => input.value !== '')) {
            lines.push('The row for a new variable has text that was not added with + yet.');
        }
        return lines;
    }

    // The first click or key in the list: remember the rows as they are
    function rememberVariables(e) {
        if (variablesBaseline || !variablesListed || !onVariableLibrary() || !e.target.closest?.(VARIABLE_LIST)) return;
        variablesBaseline = readVariableRows().variables;
    }
    ['pointerdown', 'keydown', 'focusin'].forEach(type => document.addEventListener(type, rememberVariables, true));

    // A link to another page: our dialog first
    document.addEventListener('click', (e) => {
        if (leavingVariables || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        const link = e.target.closest?.('a[href]');
        if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
        const href = link.getAttribute('href');
        if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return;
        const url = new URL(link.href, location.href);
        if (!/^https?:$/.test(url.protocol) || (url.pathname === location.pathname && url.search === location.search)) return;
        const lines = unsavedVariableChanges();
        if (!lines.length) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        showDialog('Variable library: changes not saved',
            `These changes are not saved:\n\n${lines.join('\n')}\n\nLeave the page anyway? The changes are lost.`,
            { confirm: true, confirmLabel: 'Leave without saving', confirmClass: 'btn-danger', confirmIcon: 'fa-solid fa-arrow-right-from-bracket' })
            .then(leave => {
                if (!leave) return;
                leavingVariables = true;
                location.assign(url.href);
            });
    }, true);

    // Any other way of leaving: the browser asks
    window.addEventListener('beforeunload', (e) => {
        if (leavingVariables || !unsavedVariableChanges().length) return;
        e.preventDefault();
        e.returnValue = ''; // (older browsers)
    });

    // =====================================================================
    // Password fields: show what is typed
    // =====================================================================
    // Every password field gets an eye button on its right edge: a click
    // shows what is typed, the next one hides it again. The button is put
    // next to the field rather than around it (Angular owns the field),
    // and placed over the field's right edge (see positionRevealButtons).

    const REVEAL_CLASS = 'tm-reveal-password';
    const revealFields = new WeakMap(); // button -> its field

    function addRevealButtons() {
        document.querySelectorAll('input[type="password"]:not([data-tm-reveal])').forEach(input => {
            input.dataset.tmReveal = '1'; // also once it shows its text
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = REVEAL_CLASS;
            btn.tabIndex = -1; // Tab still goes from field to field
            const icon = document.createElement('i');
            btn.appendChild(icon);
            const render = () => {
                const shown = input.type === 'text';
                icon.className = shown ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
                btn.title = shown ? 'Hide what is typed' : 'Show what is typed';
            };
            render();
            // Keep the focus (and the cursor) in the field
            btn.addEventListener('mousedown', (e) => e.preventDefault());
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                input.type = input.type === 'password' ? 'text' : 'password';
                render();
            });
            revealFields.set(btn, input);
            input.after(btn);
            // Room for the button, so the text doesn't run under it
            input.style.paddingRight = '32px';
        });
        positionRevealButtons();
    }

    // Over the right edge of the field, in the middle; hidden while the
    // field is. Again when the window is resized.
    function positionRevealButtons() {
        document.querySelectorAll(`.${REVEAL_CLASS}`).forEach(btn => {
            const input = revealFields.get(btn);
            if (!input?.isConnected) {
                btn.remove();
                return;
            }
            const parent = btn.parentElement;
            if (getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
            const display = input.offsetParent ? '' : 'none';
            if (btn.style.display !== display) btn.style.display = display;
            if (display) return;
            const top = `${input.offsetTop + (input.offsetHeight - btn.offsetHeight) / 2}px`;
            const left = `${input.offsetLeft + input.offsetWidth - btn.offsetWidth - 6}px`;
            if (btn.style.top !== top) btn.style.top = top;
            if (btn.style.left !== left) btn.style.left = left;
        });
    }
    window.addEventListener('resize', positionRevealButtons);

    // =====================================================================
    // Extensions
    // =====================================================================
    // Other userscripts can build on this one (e.g. "HelloID Entra ID
    // certificates"). They find what they need in window.HelloIDUX, and
    // the event "helloid-ux-ready" tells them when it's there:
    //   registerSystemFlag(flag): a symbol of their own next to the names
    //       of target systems, with a filter button like 🏁:
    //       { key, text, label, titleFor(system) }. titleFor gets the
    //       system's entry in HelloID's list of systems, and gives the text
    //       on hover, or null for no symbol.
    //   registerSystemButton(button): a button of their own for each target
    //       system, in the list and on the tiles, before Configure:
    //       { key, create(getName, className) -> element, refresh() }.
    //       getName gives the system's name at click time; refresh is
    //       called when a tile may show another system.
    //   refreshSystems(): their symbols changed: show them again
    //   onSystems(listener): called when HelloID's list of systems came by
    //   and the helpers below, as this script uses them.
    const API_VERSION = 1;
    const extensionButtons = [];
    const systemsListeners = [];

    // The list rebuilds its header (filter buttons) and rows
    function rebuildSystemList() {
        if (!systemList) return;
        systemList.signature = null;
        systemList.headSignature = null;
        renderSystemList();
    }

    // The buttons of extensions for one system; present: the keys of
    // those it has already
    function createExtensionButtons(getName, className, present = []) {
        return extensionButtons.filter(button => !present.includes(button.key)).map(button => {
            try {
                const el = button.create(getName, className);
                el.dataset.tmExtension = button.key;
                return el;
            } catch (e) {
                console.warn(`[HelloID UX] Extension button "${button.key}" failed`, e);
                return null;
            }
        }).filter(Boolean);
    }

    const extensionApi = Object.freeze({
        version: API_VERSION,
        registerSystemFlag(flag) {
            if (SYSTEM_FLAGS.some(f => f.key === flag.key)) return;
            SYSTEM_FLAGS.push({ ...flag, match: `.tm-flag-${flag.key}` });
            rebuildSystemList();
        },
        registerSystemButton(button) {
            if (extensionButtons.some(b => b.key === button.key)) return;
            extensionButtons.push(button);
            rebuildSystemList();
            addSystemTileCopyButtons();
        },
        refreshSystems() {
            updateRuleFlags(); // the list follows the tiles
            refreshExportButtons();
        },
        onSystems(listener) {
            systemsListeners.push(listener);
        },
        systems: () => [...systemEntries.values()],
        systemByName: (name) => systemEntries.get(name) ?? null,
        isConnected: () => gateway !== null,
        fetchFromGateway,
        sendToGateway,
        fetchSystems,
        downloadBackup,
        downloadFile,
        showDialog,
        showProgress,
        copyToClipboard,
        error,
        warn,
        strong,
    });

    // =====================================================================
    // Filters reset on navigation
    // =====================================================================
    // Filters belong to the page they were set on. They survive our own
    // reloads (the Entitlements filters reload the page), but start off
    // on any other page. The filters and their page are kept in
    // sessionStorage, per browser tab, so a new tab or browser session
    // starts without filters, and tabs don't reset each other's filters.

    const FILTER_PAGE_KEY = 'tm-helloid-filter-page';

    // The page, without query parameters other than the tab, e.g.
    // "/provisioning/#/target/systems/<id>|Entitlements"
    function pageKey() {
        const [route, query = ''] = location.hash.split('?');
        const tab = new URLSearchParams(query).get('tab') ?? '';
        return `${location.pathname}${route}|${tab}`;
    }

    function syncFiltersWithPage() {
        const key = pageKey();
        if (sessionGet(FILTER_PAGE_KEY, null) === key) return;
        sessionSet(FILTER_PAGE_KEY, key);

        // Cached full responses: fetch fresh data on the new page
        fullResponses.clear();

        // The files that go with an export: saved again on the next visit
        extraFilesSaved.clear();

        // Entitlements filters (the object is shared, so clear it in place)
        if (Object.keys(filterState).length) {
            Object.keys(filterState).forEach(k => delete filterState[k]);
            saveState(filterState);
            // Redraw the buttons, if they're on the page already
            document.getElementById(FILTER_DIV_ID)?.remove();
        }

        // Target systems list: symbol filters and sort order
        if (activeFlags().length || getSort()) {
            sessionSet(FLAG_FILTERS_KEY, []);
            sessionSet(SORT_KEY, null);
            applySystemsView();
        }

        // Entitlements > History: range of "Finished on", back to its
        // default (worked out again, from now)
        if (sessionGet(HISTORY_RANGE_KEY, null) !== null) sessionSet(HISTORY_RANGE_KEY, null);
        historyDefault = null;

        // Entitlements > History: filter on persons no longer returned
        if (goneOnly()) {
            sessionSet(GONE_FILTER_KEY, false);
            updateGoneFilterButtons();
        }

        // Business rules > Rules: filter on the number of entitlements and persons
        if (sessionGet(RULE_COUNT_KEY, null) !== null) sessionSet(RULE_COUNT_KEY, null);

        // Business rules > Entitlements: filter on "Rules"
        if (usedOnly()) {
            sessionSet(USED_FILTER_KEY, false);
            updateUsedFilterButtons();
        }

        // Persons > Rules: status filter
        if (ruleStatus() !== ButtonStatus.UNKNOWN) {
            sessionSet(RULE_STATUS_KEY, null);
            updateRuleStatusButtons();
        }

        // Grids: icon filters
        Object.values(FLAG_GRIDS).forEach(config => {
            if (!activeGridFlags(config).length) return;
            sessionSet(config.storageKey, []);
            updateGridFlagButtons(config);
        });
    }

    // Watch the DOM: whenever a page is (re)rendered without our buttons,
    // add them. Covers the initial load and SPA navigation.
    function startObserver() {
        let pending = false;
        const observer = new MutationObserver(() => {
            if (pending) return;
            pending = true;
            requestAnimationFrame(() => {
                pending = false;
                syncFiltersWithPage();
                if (isEntitlementsPage()) addFilterOptions();
                addStyles();
                addCopyButtons();
                addPageLinks();
                setupSystemList();
                addImportButton();
                addGithubButton();
                addNotificationButtons();
                addSourceSystemButtons();
                addPageImportButton();
                addSaButtons();
                addCloneLinks();
                addUnmanageButtons();
                addUnlinkButtons();
                addPersonGoneWarnings();
                addPersonGoneFilter();
                openPendingClone();
                addRevealButtons();
                addGridFlagButtons();
                addUsedEntitlementsFilter();
                hideLimitWarnings();
                addRuleStatusFilter();
                addFilterPanelSearch();
                addHistoryRangeFilter();
                addRuleCountFilter();
                addPersonsToggle();
                makeGridsResizable();
                limitRulesColumns();
                applyPageColumnWidths();
                addUsageColumn();
            });
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
    }

    if (document.documentElement) {
        startObserver();
    } else {
        document.addEventListener('DOMContentLoaded', startObserver, { once: true });
    }

    pageWindow.HelloIDUX = extensionApi;
    pageWindow.dispatchEvent(new CustomEvent('helloid-ux-ready'));
})();
