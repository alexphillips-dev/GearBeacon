"use strict";
// GearBeacon v1.4.5 backend
// Private, owner-operated stock monitoring for local and self-hosted installs.
// @ts-nocheck
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const net = require('node:net');
const tls = require('node:tls');
const { AsyncLocalStorage } = require('node:async_hooks');
const { URL } = require('node:url');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { renderEmail, buildMimeEmail, numericPrice } = require('./email');
const { createAutoBuy, AUTO_BUY_SCHEMA, neutralizeAutoBuyBackup } = require('./autobuy');
const { planDelivery } = require('./delivery');
const { monitoring } = require('./monitoring');
const { validateBackupShape } = require('./recovery');
const { createOwnerSecurity } = require('./security');
const { secureDataDirectory, loadProtectedKey } = require('./key-protection');
const { notificationFetch, normalizePrivateHosts, fetchWithTimeout } = require('./outbound');
const APP_VERSION = '1.4.5';
const DATABASE_SCHEMA_VERSION = 15;
const STORE_BASE = 'https://store.ui.com';
const REGIONS = {
    us: { label: 'United States', path: 'us/en', currency: 'USD', origin: STORE_BASE },
    eu: { label: 'Europe', path: 'eu/en', currency: 'EUR', origin: 'https://eu.store.ui.com' },
    uk: { label: 'United Kingdom', path: 'uk/en', currency: 'GBP', origin: 'https://uk.store.ui.com' },
    ca: { label: 'Canada', path: 'ca/en', currency: 'CAD', origin: 'https://ca.store.ui.com' },
};
// Current broad UniFi Store category pages. GearBeacon only requests these
// centrally once per poll cycle and deduplicates products by slug.
const CATEGORIES = [
    'category/all-cloud-gateways',
    'category/all-switching',
    'category/all-wifi',
    'category/all-physical-security',
    'category/all-door-access',
    'category/all-integrations',
    'category/accessories-cables-dacs',
    'category/network-storage',
];
const CATEGORY_LABELS = {
    'category/all-cloud-gateways': 'Cloud Gateways',
    'category/all-switching': 'Switching',
    'category/all-wifi': 'WiFi',
    'category/all-physical-security': 'Cameras & Physical Security',
    'category/all-door-access': 'Door Access',
    'category/all-integrations': 'Integrations',
    'category/accessories-cables-dacs': 'Accessories & Cables',
    'category/network-storage': 'Network Storage',
};
const requestedRegions = String(process.env.REGIONS || process.env.REGION || 'us')
    .split(',').map((value) => value.trim().toLowerCase()).filter(Boolean);
const ACTIVE_REGIONS = [...new Set(requestedRegions.filter((value) => REGIONS[value]))];
if (!ACTIVE_REGIONS.length)
    ACTIVE_REGIONS.push('us');
let DEFAULT_REGION = ACTIVE_REGIONS[0];
const regionContext = new AsyncLocalStorage();
function currentRegion() { return regionContext.getStore() || DEFAULT_REGION; }
const PORT = Number(process.env.PORT || 8787);
let POLL_SECONDS = Math.max(30, Number(process.env.POLL_SECONDS || 60));
let NTFY_TOPIC = String(process.env.NTFY_TOPIC || '').trim();
let NTFY_BASE_URL = String(process.env.NTFY_BASE_URL || 'https://ntfy.sh').trim().replace(/\/$/, '');
let NTFY_TOKEN = String(process.env.NTFY_TOKEN || '').trim();
let DISCORD_WEBHOOK_URL = String(process.env.DISCORD_WEBHOOK_URL || '').trim();
let GENERIC_WEBHOOK_URL = String(process.env.GEARBEACON_WEBHOOK_URL || '').trim();
let GENERIC_WEBHOOK_TOKEN = String(process.env.GEARBEACON_WEBHOOK_TOKEN || '').trim();
let GENERIC_WEBHOOK_HMAC_SECRET = String(process.env.GEARBEACON_WEBHOOK_HMAC_SECRET || '').trim();
let GOTIFY_BASE_URL = String(process.env.GOTIFY_BASE_URL || '').trim().replace(/\/$/, '');
let GOTIFY_TOKEN = String(process.env.GOTIFY_TOKEN || '').trim();
let SMTP_HOST = String(process.env.SMTP_HOST || '').trim();
let SMTP_PORT = Math.max(1, Number(process.env.SMTP_PORT || 587));
let SMTP_SECURE = ['1', 'true', 'yes'].includes(String(process.env.SMTP_SECURE || '').toLowerCase()) || SMTP_PORT === 465;
let SMTP_STARTTLS = !['0', 'false', 'no'].includes(String(process.env.SMTP_STARTTLS || '1').toLowerCase());
let SMTP_REJECT_UNAUTHORIZED = !['0', 'false', 'no'].includes(String(process.env.SMTP_REJECT_UNAUTHORIZED || '1').toLowerCase());
let SMTP_USER = String(process.env.SMTP_USER || '');
let SMTP_PASSWORD = String(process.env.SMTP_PASSWORD || '');
let SMTP_FROM = String(process.env.SMTP_FROM || '').trim();
let SMTP_TO = String(process.env.SMTP_TO || '').split(',').map((value) => value.trim()).filter(Boolean);
const MOCK_MODE = ['1', 'true', 'yes'].includes(String(process.env.MOCK_MODE || '').toLowerCase());
const UPDATE_MANIFEST_URL = String(process.env.GEARBEACON_UPDATE_MANIFEST_URL || '').trim();
const GITHUB_RELEASE_API = String(process.env.GEARBEACON_GITHUB_RELEASE_API !== undefined ? process.env.GEARBEACON_GITHUB_RELEASE_API : 'https://api.github.com/repos/alexphillips-dev/GearBeacon/releases/latest').trim();
const AUTO_UPDATE_CHECKS = !['0', 'false', 'no'].includes(String(process.env.GEARBEACON_AUTO_UPDATE_CHECKS ?? '1').toLowerCase());
let PUBLIC_BASE_URL = String(process.env.GEARBEACON_PUBLIC_BASE_URL || '').trim().replace(/\/$/, '');
const MIN_CATALOG_RATIO = Math.min(0.95, Math.max(0.1, Number(process.env.GEARBEACON_MIN_CATALOG_RATIO || 0.55)));
const MIN_STALE_AFTER_SECONDS = Number(process.env.GEARBEACON_STALE_AFTER_SECONDS || 180);
function staleAfterSeconds() { return Math.max(POLL_SECONDS * 3, MIN_STALE_AFTER_SECONDS); }
let BACKUP_RETENTION = Math.max(1, Math.min(100, Number(process.env.GEARBEACON_BACKUP_RETENTION || 10)));
let BACKUP_INTERVAL_HOURS = Math.max(0, Number(process.env.GEARBEACON_BACKUP_INTERVAL_HOURS || 24));
let EVENT_RETENTION_DAYS = Math.max(0, Math.min(3650, Number(process.env.GEARBEACON_EVENT_RETENTION_DAYS || 365)));
let SECONDARY_BACKUP_DIR = String(process.env.GEARBEACON_SECONDARY_BACKUP_DIR || '').trim();
let SECONDARY_ENCRYPTED_EXPORTS = ['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_SECONDARY_ENCRYPTED_EXPORTS || '').toLowerCase());
const rawAccessMode = String(process.env.GEARBEACON_ACCESS_MODE || 'local').trim().toLowerCase();
if (!['local', 'private', 'proxy'].includes(rawAccessMode))
    throw new Error('GEARBEACON_ACCESS_MODE must be local, private, or proxy.');
let ACCESS_MODE = rawAccessMode;
let BIND_HOST = String(process.env.GEARBEACON_BIND_HOST || (ACCESS_MODE === 'private' ? '0.0.0.0' : '127.0.0.1')).trim();
if (ACCESS_MODE === 'local' && !isLoopbackHost(BIND_HOST))
    throw new Error('Refusing to expose an unauthenticated local-mode server on a non-loopback address. Use authenticated private mode for remote access.');
if (ACCESS_MODE === 'proxy' && !isLoopbackHost(BIND_HOST))
    throw new Error('Refusing proxy mode on a non-loopback bind. Use a same-host HTTPS reverse proxy.');
let COOKIE_SECURE = ['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_COOKIE_SECURE || '').toLowerCase())
    || PUBLIC_BASE_URL.toLowerCase().startsWith('https://');
const SESSION_HOURS = Number(process.env.GEARBEACON_SESSION_HOURS || 24);
const SESSION_IDLE_MINUTES = Number(process.env.GEARBEACON_SESSION_IDLE_MINUTES || 30);
let ALLOWED_ORIGINS = String(process.env.GEARBEACON_ALLOWED_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
let NOTIFICATION_MAX_ATTEMPTS = Math.max(1, Math.min(10, Number(process.env.GEARBEACON_NOTIFICATION_MAX_ATTEMPTS || 5)));
let NOTIFICATION_GROUP_SECONDS = Math.max(0, Math.min(3600, Number(process.env.GEARBEACON_NOTIFICATION_GROUP_SECONDS || 0)));
let HISTORY_RETENTION_DAYS = Math.max(30, Math.min(3650, Number(process.env.GEARBEACON_HISTORY_RETENTION_DAYS || 365)));
let NOTIFICATION_TIME_ZONE = String(process.env.GEARBEACON_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC').trim();
let QUIET_HOURS_ENABLED = ['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_QUIET_HOURS_ENABLED || '').toLowerCase());
let QUIET_HOURS_START = String(process.env.GEARBEACON_QUIET_HOURS_START || '22:00').trim();
let QUIET_HOURS_END = String(process.env.GEARBEACON_QUIET_HOURS_END || '07:00').trim();
let DIGEST_ENABLED = ['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_DIGEST_ENABLED || '').toLowerCase());
let DIGEST_TIME = String(process.env.GEARBEACON_DIGEST_TIME || '09:00').trim();
let NOTIFICATION_COOLDOWN_MINUTES = Math.max(0, Math.min(10080, Number(process.env.GEARBEACON_NOTIFICATION_COOLDOWN_MINUTES || 30)));
let EMAIL_DETAIL_LEVEL = ['compact', 'standard', 'detailed'].includes(String(process.env.GEARBEACON_EMAIL_DETAIL_LEVEL || '').toLowerCase()) ? String(process.env.GEARBEACON_EMAIL_DETAIL_LEVEL).toLowerCase() : 'standard';
let EMAIL_EMBED_IMAGES = !['0', 'false', 'no'].includes(String(process.env.GEARBEACON_EMAIL_EMBED_IMAGES ?? '1').toLowerCase());
let EMAIL_EXPLAIN_REASON = !['0', 'false', 'no'].includes(String(process.env.GEARBEACON_EMAIL_EXPLAIN_REASON ?? '1').toLowerCase());
let EMAIL_PRICE_CALCULATIONS = !['0', 'false', 'no'].includes(String(process.env.GEARBEACON_EMAIL_PRICE_CALCULATIONS ?? '1').toLowerCase());
let EMAIL_DIGEST_MAX_ITEMS = Math.max(1, Math.min(50, Number(process.env.GEARBEACON_EMAIL_DIGEST_MAX_ITEMS || 12)));
let EMAIL_SUBJECT_PREFIX = String(process.env.GEARBEACON_EMAIL_SUBJECT_PREFIX ?? '[GearBeacon]').trim().slice(0, 60);
let EMAIL_THEME = ['auto', 'light', 'dark'].includes(String(process.env.GEARBEACON_EMAIL_THEME || '').toLowerCase()) ? String(process.env.GEARBEACON_EMAIL_THEME).toLowerCase() : 'auto';
if (/[\r\n]/.test(EMAIL_SUBJECT_PREFIX))
    throw new Error('GEARBEACON_EMAIL_SUBJECT_PREFIX must not contain line breaks.');
try {
    new Intl.DateTimeFormat('en-US', { timeZone: NOTIFICATION_TIME_ZONE }).format();
}
catch {
    throw new Error('GEARBEACON_TIME_ZONE must be a valid IANA timezone, such as America/New_York.');
}
if (![QUIET_HOURS_START, QUIET_HOURS_END, DIGEST_TIME].every((value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))) {
    throw new Error('Quiet-hours and digest environment times must use 24-hour HH:MM format.');
}
const operationalAlertEnabled = (name) => !['0', 'false', 'no'].includes(String(process.env[name] ?? '1').toLowerCase());
let OPERATIONAL_ALERTS = {
    monitorFailures: operationalAlertEnabled('GEARBEACON_ALERT_MONITOR_FAILURES'),
    notificationFailures: operationalAlertEnabled('GEARBEACON_ALERT_NOTIFICATION_FAILURES'),
    backupFailures: operationalAlertEnabled('GEARBEACON_ALERT_BACKUP_FAILURES'),
    lowDiskSpace: operationalAlertEnabled('GEARBEACON_ALERT_LOW_DISK'),
};
const CHANNEL_NAMES = ['ntfy', 'discord', 'gotify', 'webhook', 'email'];
let CHANNEL_ENABLED = Object.fromEntries(CHANNEL_NAMES.map((name) => [name, true]));
let runningAsSea = false;
try {
    runningAsSea = Boolean(require('node:sea').isSea());
}
catch { }
const PROJECT_ROOT = runningAsSea ? path.dirname(process.execPath) : path.resolve(__dirname, '..', '..');
const WEB_DIR = path.join(PROJECT_ROOT, 'web');
const LEGACY_DATA_DIR = path.join(PROJECT_ROOT, 'data');
const RELEASE_MANIFEST_FILE = path.join(PROJECT_ROOT, 'release-manifest.json');
const BUILD_INFO_FILE = path.join(PROJECT_ROOT, 'build-info.json');
const BUILD_INFO = fs.existsSync(BUILD_INFO_FILE) ? safeJsonParse(fs.readFileSync(BUILD_INFO_FILE, 'utf8'), {}) : {};
const RUNNING_BUILD = runningBuildIdentity();
let updateCheckTask = null;
let updateCheckTimer = null;
let updateRetryAfter = 0;
let updateStatus = { currentVersion: RUNNING_BUILD.version, latestVersion: RUNNING_BUILD.version, channel: RUNNING_BUILD.channel,
    currentCommit: RUNNING_BUILD.commit, updateAvailable: false, verified: false, checkedAt: null, lastAttemptAt: null, nextCheckAt: null,
    releaseNotesUrl: null, warning: null, automatic: AUTO_UPDATE_CHECKS };
function defaultUserDataDir() {
    if (process.env.GEARBEACON_DATA_DIR)
        return path.resolve(process.env.GEARBEACON_DATA_DIR);
    if (process.platform === 'win32') {
        return path.join(process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'GearBeacon');
    }
    if (process.platform === 'darwin')
        return path.join(os.homedir(), 'Library', 'Application Support', 'GearBeacon');
    return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'GearBeacon');
}
const USER_DATA_DIR = defaultUserDataDir();
const BACKUP_DIR = path.join(USER_DATA_DIR, MOCK_MODE ? 'mock-backups' : 'backups');
const DB_FILE = path.join(USER_DATA_DIR, MOCK_MODE ? 'gearbeacon.mock.sqlite3' : 'gearbeacon.sqlite3');
const SECRET_KEY_FILE = path.join(USER_DATA_DIR, 'secrets.key');
fs.mkdirSync(USER_DATA_DIR, { recursive: true, mode: 0o700 });
secureDataDirectory(USER_DATA_DIR);
fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
try {
    if (process.platform !== 'win32') {
        fs.chmodSync(USER_DATA_DIR, 0o700);
        fs.chmodSync(BACKUP_DIR, 0o700);
    }
}
catch { }
const HEADERS = {
    'User-Agent': `GearBeacon/${APP_VERSION} (+local stock monitor; contact via project owner)`,
    Accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
};
function isoNow() {
    return new Date().toISOString();
}
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function safeJsonParse(text, fallback) {
    try {
        return JSON.parse(text);
    }
    catch {
        return fallback;
    }
}
function safeFilePart(value) {
    return String(value || '').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'unknown';
}
function sqliteQuote(value) {
    return String(value).replaceAll("'", "''");
}
const dbExistedAtStartup = fs.existsSync(DB_FILE);
const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
function tableExists(name) {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
    return Boolean(row);
}
function getMeta(key) {
    if (!tableExists('meta'))
        return null;
    return db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null;
}
function setMeta(key, value) {
    db.prepare(`INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, String(value));
}
const DEFAULT_NOTIFICATION_PREFERENCES = Object.freeze({
    restock: true,
    restockDate: true,
    soldOut: false,
    priceChange: false,
    statusChange: false,
    newProduct: false,
    allActivity: false,
});
function getSetting(key, fallback = null) {
    if (!tableExists('settings'))
        return fallback;
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? row.value : fallback;
}
function setSetting(key, value) {
    db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(key, String(value), isoNow());
}
// Owner views use the existing settings store, so backups retain them without a schema change.
function normalizeViewFilters(scope, input) {
    const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw invalid('Choose valid view filters.');
    const text = (key, fallback, max = 200) => {
        const value = input[key] === undefined ? fallback : input[key];
        if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value))
            throw invalid(`Invalid ${key} filter.`);
        return value.trim();
    };
    const choice = (key, values, fallback) => { const value = text(key, fallback); if (!values.includes(value))
        throw invalid(`Invalid ${key} filter.`); return value; };
    const filters = { search: text('search', ''), category: text('category', scope === 'browse' ? 'All' : 'all', 100) };
    if (scope === 'browse')
        return { ...filters, availability: choice('availability', ['all', 'in', 'out', 'soon', 'unlisted'], 'all'), watching: choice('watching', ['all', 'watched', 'unwatched'], 'all'), sort: choice('sort', ['name', 'price-low', 'price-high', 'availability'], 'name') };
    if (scope !== 'watchlist')
        throw invalid('Choose Watchlist or Browse for a saved view.');
    if (input.groupCollections !== undefined && typeof input.groupCollections !== 'boolean')
        throw invalid('Invalid collection grouping setting.');
    return { ...filters, status: choice('status', ['all', 'in', 'out', 'paused', 'purchased', 'wanted'], 'all'), sort: choice('sort', ['changed', 'added', 'name', 'price-low', 'price-high', 'availability'], 'changed'), collection: text('collection', 'all', 80), overview: choice('overview', ['all', 'ready', 'target', 'collections'], 'all'), groupCollections: input.groupCollections === true, layout: choice('layout', ['cards', 'compact'], 'cards') };
}
function ownerViews() {
    const saved = safeJsonParse(getSetting('owner_views', '[]'), []);
    if (!Array.isArray(saved))
        return [];
    return saved.slice(0, 120).flatMap((view) => {
        try {
            if (!view || typeof view.id !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(view.id) || typeof view.region !== 'string' || !Object.hasOwn(REGIONS, view.region) || !Number.isSafeInteger(view.revision) || view.revision < 1)
                return [];
            return [{ id: view.id, name: collectionName(view.name), region: view.region, scope: view.scope, revision: view.revision, filters: normalizeViewFilters(view.scope, view.filters) }];
        }
        catch {
            return [];
        }
    });
}
function savedViewsForRegion() {
    return ownerViews().filter((view) => view.region === currentRegion());
}
function changeOwnerView(input, id = null, remove = false) {
    const views = ownerViews();
    const previous = id ? views.find((view) => view.id === id && view.region === currentRegion()) : null;
    if (id && !previous)
        throw Object.assign(new Error('Saved view no longer exists. Refresh the view list.'), { statusCode: 404 });
    if (previous && input?.revision !== previous.revision)
        throw Object.assign(new Error('This view changed on another device. Reopen it before saving.'), { statusCode: 409 });
    let next;
    if (!remove) {
        const scope = previous?.scope || input?.scope;
        let name;
        try {
            name = collectionName(input?.name);
        }
        catch {
            throw Object.assign(new Error('Choose a view name with 1 to 80 printable characters.'), { statusCode: 400 });
        }
        const filters = normalizeViewFilters(scope, input?.filters ?? previous?.filters);
        if (views.some((view) => view.id !== id && view.region === currentRegion() && view.scope === scope && view.name.toLowerCase() === name.toLowerCase()))
            throw Object.assign(new Error('A view with that name already exists here.'), { statusCode: 409 });
        if (!id && savedViewsForRegion().length >= 30)
            throw Object.assign(new Error('A store can contain at most 30 saved views.'), { statusCode: 400 });
        if (scope === 'watchlist' && !['all', 'none'].includes(filters.collection) && !db.prepare('SELECT id FROM watch_collections WHERE region=? AND id=?').get(currentRegion(), filters.collection))
            throw Object.assign(new Error('That collection no longer exists. Choose another collection before saving.'), { statusCode: 400 });
        next = { id: id || crypto.randomUUID(), name, scope, region: currentRegion(), revision: (previous?.revision || 0) + 1, filters };
    }
    setSetting('owner_views', JSON.stringify([...views.filter((view) => view.id !== id || view.region !== currentRegion()), ...(next ? [next] : [])]));
    return { ok: true, view: next || null, views: savedViewsForRegion() };
}
function notificationPreferences() {
    const raw = safeJsonParse(getSetting('notification_preferences', ''), {});
    const normalized = { ...DEFAULT_NOTIFICATION_PREFERENCES };
    for (const key of Object.keys(normalized)) {
        if (typeof raw?.[key] === 'boolean')
            normalized[key] = raw[key];
    }
    return normalized;
}
function updateNotificationPreferences(input) {
    const current = notificationPreferences();
    for (const key of Object.keys(DEFAULT_NOTIFICATION_PREFERENCES)) {
        if (typeof input?.[key] === 'boolean')
            current[key] = input[key];
    }
    setSetting('notification_preferences', JSON.stringify(current));
    return current;
}
const DEFAULT_WATCH_RULE = Object.freeze({
    enabled: true,
    restock: null,
    restockDate: null,
    soldOut: null,
    priceChange: null,
    statusChange: null,
    priceDropOnly: false,
    targetPrice: null,
    immediateRestock: false,
    pausedUntil: null,
    availableUnderTarget: false,
    purchasedAt: null,
    channels: null,
    maxAlertAgeMinutes: null,
});
function normalizeAlertDelivery(input = {}, base = { channels: null, maxAlertAgeMinutes: null }) {
    const result = { channels: base.channels ?? null, maxAlertAgeMinutes: base.maxAlertAgeMinutes ?? null };
    if (input.channels !== undefined) {
        if (input.channels !== null && (!Array.isArray(input.channels) || input.channels.length > CHANNEL_NAMES.length || input.channels.some(channel => !CHANNEL_NAMES.includes(channel))))
            throw new Error('Choose valid notification channels or use defaults.');
        result.channels = input.channels === null ? null : CHANNEL_NAMES.filter(channel => input.channels.includes(channel));
    }
    if (input.maxAlertAgeMinutes !== undefined) {
        const age = input.maxAlertAgeMinutes;
        if (age !== null && (!Number.isInteger(age) || age < 1 || age > 10080))
            throw new Error('Alert expiry must be a whole number from 1 to 10,080 minutes, or empty.');
        result.maxAlertAgeMinutes = age;
    }
    return result;
}
function collectionAlertDelivery(id, region = currentRegion()) {
    const row = db.prepare('SELECT delivery_json FROM watch_collections WHERE region=? AND id=?').get(region, id);
    return normalizeAlertDelivery(safeJsonParse(row?.delivery_json, {}));
}
function eventAlertDelivery(event, override = null) {
    if (['test', 'operational'].includes(event.type))
        return normalizeAlertDelivery();
    if (event.type === 'collection_ready')
        return collectionAlertDelivery(event.collectionId, event.region || currentRegion());
    return normalizeAlertDelivery(override || (event.watchedAtDetection ? watchRule(event.slug, event.region || currentRegion()) : {}));
}
function deliveryChannels(policy) {
    return (policy.channels ?? CHANNEL_NAMES).filter(channelConfigured);
}
function cancelDeliveryJob(row, reason) {
    db.prepare("UPDATE notification_queue SET status='cancelled',last_error=?,updated_at=? WHERE id=? AND status IN ('pending','failed','processing')").run(reason, isoNow(), row.id);
    logNotification(row.event_id, row.channel, 'cancelled', reason);
}
function cancelWatchDeliveries(region, slug, purchased = false) {
    const keepGlobal = !purchased && notificationPreferences().allActivity;
    db.prepare(`UPDATE notification_queue SET status='cancelled',last_error=?,updated_at=?
    WHERE region=? AND status IN ('pending','failed','processing') AND json_extract(payload_json,'$.slug')=?
    AND json_extract(payload_json,'$.watchedAtDetection')=1
    AND (?=0 OR COALESCE(json_extract(payload_json,'$.allActivityRoute'),0)=0)`)
        .run(purchased ? 'Watch purchased.' : 'Watch paused or removed.', isoNow(), region, slug, keepGlobal ? 1 : 0);
}
function watchDeliveryInactive(event, region) {
    if (!event.watchedAtDetection || !event.slug || ['operational', 'test', 'collection_ready'].includes(event.type))
        return false;
    const rule = watchRule(event.slug, region);
    if (rule.purchasedAt)
        return true;
    if (event.allActivityRoute && notificationPreferences().allActivity)
        return false;
    return !db.prepare('SELECT 1 FROM watchlist WHERE region=? AND slug=?').get(region, event.slug) || rulePaused(rule);
}
function reconcileAlertDelivery(region, identity, collection = false) {
    const key = collection ? 'collectionId' : 'slug';
    const rows = db.prepare(`SELECT * FROM notification_queue WHERE region=? AND status IN ('pending','failed') AND json_extract(payload_json,'$.${key}')=?`).all(region, identity);
    for (const row of rows) {
        const event = safeJsonParse(row.payload_json, {});
        const policy = eventAlertDelivery(event);
        if (policy.channels !== null && !policy.channels.includes(row.channel))
            cancelDeliveryJob(row, 'Channel removed from this alert route.');
        else if (alertExpired(event, policy))
            cancelDeliveryJob(row, 'Alert expired before delivery.');
    }
}
function priceValue(value) {
    return numericPrice(value);
}
function normalizeWatchRule(input, base = DEFAULT_WATCH_RULE) {
    const value = input && typeof input === 'object' ? input : {};
    const normalized = { ...base, ...normalizeAlertDelivery(value, base) };
    if (typeof value.enabled === 'boolean')
        normalized.enabled = value.enabled;
    for (const key of ['restock', 'restockDate', 'soldOut', 'priceChange', 'statusChange']) {
        if (value[key] === null || typeof value[key] === 'boolean')
            normalized[key] = value[key];
    }
    if (typeof value.priceDropOnly === 'boolean')
        normalized.priceDropOnly = value.priceDropOnly;
    if (typeof value.immediateRestock === 'boolean')
        normalized.immediateRestock = value.immediateRestock;
    if (typeof value.availableUnderTarget === 'boolean')
        normalized.availableUnderTarget = value.availableUnderTarget;
    if (value.purchasedAt === null)
        normalized.purchasedAt = null;
    else if (value.purchasedAt !== undefined) {
        const purchased = new Date(value.purchasedAt);
        if (Number.isNaN(purchased.valueOf()))
            throw new Error('Purchased time must be a valid date and time.');
        normalized.purchasedAt = purchased.toISOString();
    }
    if (value.targetPrice === null || value.targetPrice === '')
        normalized.targetPrice = null;
    else if (value.targetPrice !== undefined) {
        const target = Number(value.targetPrice);
        if (!Number.isFinite(target) || target < 0 || target > 1000000)
            throw new Error('Target price must be a positive number.');
        normalized.targetPrice = Math.round(target * 100) / 100;
    }
    if (value.pausedUntil === null || value.pausedUntil === '')
        normalized.pausedUntil = null;
    else if (value.pausedUntil === 'indefinite')
        normalized.pausedUntil = 'indefinite';
    else if (value.pausedUntil !== undefined) {
        const paused = new Date(value.pausedUntil);
        if (Number.isNaN(paused.valueOf()))
            throw new Error('Pause end must be a valid date and time.');
        normalized.pausedUntil = paused.toISOString();
    }
    if (normalized.availableUnderTarget && normalized.targetPrice === null)
        throw new Error('Set a target price for the available-at-target condition.');
    return normalized;
}
function watchRule(slug, region = currentRegion()) {
    if (!tableExists('watch_rules'))
        return { ...DEFAULT_WATCH_RULE };
    const row = db.prepare('SELECT rule_json FROM watch_rules WHERE region=? AND slug=?').get(region, slug);
    return normalizeWatchRule(safeJsonParse(row?.rule_json || '', {}));
}
function saveWatchRule(slug, input, region = currentRegion()) {
    const previous = watchRule(slug, region);
    const next = normalizeWatchRule(input, previous);
    if (tableExists('watch_condition_state') && (next.availableUnderTarget !== previous.availableUnderTarget || next.targetPrice !== previous.targetPrice)) {
        db.prepare('DELETE FROM watch_condition_state WHERE region=? AND slug=?').run(region, slug);
    }
    db.prepare(`INSERT INTO watch_rules(region,slug,rule_json,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(region,slug) DO UPDATE SET rule_json=excluded.rule_json,updated_at=excluded.updated_at`)
        .run(region, slug, JSON.stringify(next), isoNow());
    if (rulePaused(next))
        cancelWatchDeliveries(region, slug, Boolean(next.purchasedAt));
    if (next.purchasedAt !== previous.purchasedAt) {
        db.prepare('UPDATE watch_collection_members SET purchased_quantity=CASE WHEN ? THEN quantity ELSE 0 END,paid_total=CASE WHEN purchased_quantity=quantity AND ? THEN paid_total ELSE NULL END WHERE region=? AND slug=? AND collection_id IN (SELECT id FROM watch_collections WHERE region=? AND archived=0)').run(next.purchasedAt ? 1 : 0, next.purchasedAt ? 1 : 0, region, slug, region);
    }
    if (next.targetPrice !== previous.targetPrice || next.purchasedAt !== previous.purchasedAt) {
        reconcileWatchChanges(region, db.prepare('SELECT collection_id FROM watch_collection_members WHERE region=? AND slug=?').all(region, slug).map((row) => row.collection_id));
    }
    if (JSON.stringify(next.channels) !== JSON.stringify(previous.channels) || next.maxAlertAgeMinutes !== previous.maxAlertAgeMinutes)
        reconcileAlertDelivery(region, slug);
    return next;
}
function rulePaused(rule, at = Date.now()) {
    if (rule.purchasedAt)
        return true;
    if (!rule.enabled || rule.pausedUntil === 'indefinite')
        return true;
    return Boolean(rule.pausedUntil && new Date(rule.pausedUntil).getTime() > at);
}
function productObservations(slug, region = currentRegion(), limit = 180) {
    if (!tableExists('product_observations'))
        return [];
    return db.prepare(`SELECT observed_at AS observedAt,change_type AS changeType,status,in_stock AS inStock,price_text AS price,price_value AS priceValue
    FROM product_observations WHERE region=? AND slug=? ORDER BY observed_at DESC,id DESC LIMIT ?`).all(region, slug, limit)
        .map((row) => ({ ...row, inStock: Boolean(row.inStock) }));
}
function recordProductObservation(product, changeType = 'observed', region = currentRegion()) {
    if (!product || !tableExists('product_observations'))
        return;
    const previous = db.prepare('SELECT status,in_stock,price_text FROM product_observations WHERE region=? AND slug=? ORDER BY observed_at DESC,id DESC LIMIT 1').get(region, product.slug);
    if (previous && previous.status === product.status && Boolean(previous.in_stock) === Boolean(product.inStock) && (previous.price_text || null) === (product.price || null))
        return;
    db.prepare(`INSERT INTO product_observations(region,slug,observed_at,change_type,status,in_stock,price_text,price_value)
    VALUES(?,?,?,?,?,?,?,?)`).run(region, product.slug, isoNow(), changeType, product.status || null, product.inStock ? 1 : 0, product.price || null, priceValue(product.price));
}
function pruneProductObservations() {
    if (!tableExists('product_observations'))
        return;
    const cutoff = new Date(Date.now() - HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM product_observations WHERE observed_at<?').run(cutoff);
    if (tableExists('inventory_history')) {
        for (const table of ['inventory_history', 'monitor_coverage']) {
            db.prepare(`DELETE FROM ${table} WHERE ended_at<?`).run(cutoff);
            db.prepare(`UPDATE ${table} SET started_at=? WHERE started_at<?`).run(cutoff, cutoff);
            for (const region of ACTIVE_REGIONS)
                db.prepare(`DELETE FROM ${table} WHERE region=? AND id NOT IN (SELECT id FROM ${table} WHERE region=? ORDER BY ended_at DESC,id DESC LIMIT 100000)`).run(region, region);
        }
    }
}
function schemaVersion() {
    if (!tableExists('schema_migrations'))
        return 0;
    return Number(db.prepare('SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations').get()?.version || 0);
}
const BACKUP_FILE_BASE = String.raw `(?:manual|scheduled|pre-import|pre-update-[a-zA-Z0-9._-]+)-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;
const PRIMARY_BACKUP_FILE = new RegExp(`^${BACKUP_FILE_BASE}\\.sqlite3$`, 'i');
const SECONDARY_BACKUP_FILE = new RegExp(`^(?:gearbeacon-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-)?${BACKUP_FILE_BASE}(?:\\.sqlite3|\\.encrypted\\.gearbeacon\\.json)$`, 'i');
function secondaryBackupOwnerId() {
    const saved = getMeta('secondary_backup_owner_id');
    if (saved && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(saved))
        return saved;
    const created = crypto.randomUUID();
    setMeta('secondary_backup_owner_id', created);
    return created;
}
function secondaryBackupNames() {
    const owned = new Set();
    if (!tableExists('backup_log'))
        return owned;
    for (const row of db.prepare("SELECT detail FROM backup_log WHERE status='validated' AND detail IS NOT NULL").all()) {
        const secondary = safeJsonParse(row.detail, null)?.secondary;
        if (secondary?.ok && typeof secondary.filename === 'string')
            owned.add(secondary.filename);
    }
    return owned;
}
function listBackups(directory = BACKUP_DIR) {
    if (!directory || !fs.existsSync(directory))
        return [];
    try {
        const primary = path.resolve(directory) === path.resolve(BACKUP_DIR);
        const pattern = primary ? PRIMARY_BACKUP_FILE : SECONDARY_BACKUP_FILE;
        // Older primary directories may contain files from an unrelated mock or live database.
        const owned = primary ? new Set(tableExists('backup_log')
            ? db.prepare("SELECT filename FROM backup_log WHERE status='validated'").all().map(row => row.filename) : [])
            : secondaryBackupNames();
        const ownerPrefix = primary ? '' : `gearbeacon-${secondaryBackupOwnerId()}-`;
        return fs.readdirSync(directory)
            .filter((name) => pattern.test(name) && (owned.has(name) || (!primary && name.startsWith(ownerPrefix))))
            .flatMap((name) => {
            const full = path.join(directory, name);
            try {
                const stat = fs.lstatSync(full);
                return stat.isFile() && !stat.isSymbolicLink() ? [{ name, path: full, size: stat.size, createdAt: stat.mtime.toISOString() }] : [];
            }
            catch {
                return [];
            }
        })
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    catch {
        return [];
    }
}
function trimBackups() {
    for (const old of listBackups().slice(BACKUP_RETENTION)) {
        try {
            fs.unlinkSync(old.path);
        }
        catch { }
    }
}
function ensureSecondaryBackupDirectory() {
    if (!SECONDARY_BACKUP_DIR)
        return null;
    fs.mkdirSync(SECONDARY_BACKUP_DIR, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(SECONDARY_BACKUP_DIR);
    if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Secondary backup destination is not a regular directory.');
    fs.accessSync(SECONDARY_BACKUP_DIR, fs.constants.R_OK | fs.constants.W_OK);
    return SECONDARY_BACKUP_DIR;
}
function backupLocationsShareDevice() {
    if (!SECONDARY_BACKUP_DIR || !fs.existsSync(SECONDARY_BACKUP_DIR))
        return null;
    try {
        return fs.statSync(BACKUP_DIR).dev === fs.statSync(SECONDARY_BACKUP_DIR).dev;
    }
    catch {
        return null;
    }
}
function trimSecondaryBackups() {
    if (!SECONDARY_BACKUP_DIR)
        return;
    const ownerPrefix = `gearbeacon-${secondaryBackupOwnerId()}-`;
    for (const old of listBackups(SECONDARY_BACKUP_DIR).filter((item) => item.name.startsWith(ownerPrefix)).slice(BACKUP_RETENTION)) {
        try {
            fs.unlinkSync(old.path);
        }
        catch { }
    }
}
const BACKUP_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BACKUP_TEMP_SWEEP_MS = 6 * 60 * 60 * 1000;
const BACKUP_TEMP_BASE = BACKUP_FILE_BASE;
const PRIMARY_BACKUP_TEMP = new RegExp(`^${BACKUP_TEMP_BASE}\\.sqlite3\\.tmp-(\\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-(?:journal|wal|shm))?$`, 'i');
function secondaryBackupTempPattern() {
    return new RegExp(`^gearbeacon-${secondaryBackupOwnerId()}-${BACKUP_TEMP_BASE}(?:\\.sqlite3|\\.encrypted\\.gearbeacon\\.json)\\.tmp-(\\d+)$`, 'i');
}
function processMayBeRunning(pid) {
    if (!Number.isSafeInteger(pid) || pid < 1)
        return true;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        return err?.code !== 'ESRCH';
    }
}
function cleanupBackupTempDirectory(directory, pattern, now) {
    if (!directory)
        return 0;
    let names;
    try {
        const root = fs.lstatSync(directory);
        if (!root.isDirectory() || root.isSymbolicLink())
            return 0;
        names = fs.readdirSync(directory);
    }
    catch {
        return 0;
    }
    let removed = 0;
    for (const name of names) {
        const match = pattern.exec(name);
        if (!match || processMayBeRunning(Number(match[1])))
            continue;
        const file = path.join(directory, name);
        try {
            const stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.isSymbolicLink() || now - stat.mtimeMs < BACKUP_TEMP_MAX_AGE_MS)
                continue;
            fs.unlinkSync(file);
            removed++;
        }
        catch { }
    }
    return removed;
}
function cleanupAbandonedBackupTemps() {
    const now = Date.now();
    const removed = cleanupBackupTempDirectory(BACKUP_DIR, PRIMARY_BACKUP_TEMP, now)
        + (SECONDARY_BACKUP_DIR ? cleanupBackupTempDirectory(SECONDARY_BACKUP_DIR, secondaryBackupTempPattern(), now) : 0);
    if (removed)
        writeAppLog('info', 'backups', `Removed ${removed} abandoned backup temporary file(s).`);
}
let runtimeReadyForRecoveryCopies = false;
function createSecondaryRecoveryCopy(primaryBackup, reason) {
    if (!SECONDARY_BACKUP_DIR || !runtimeReadyForRecoveryCopies)
        return null;
    let temporary = null;
    try {
        ensureSecondaryBackupDirectory();
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        let filename;
        let destination;
        if (SECONDARY_ENCRYPTED_EXPORTS) {
            const passphrase = String(storedSecrets().secondaryBackupPassphrase || '');
            if (passphrase.length < 12)
                throw new Error('Scheduled encrypted recovery copies require a saved passphrase of at least 12 characters.');
            filename = `gearbeacon-${secondaryBackupOwnerId()}-${safeFilePart(reason)}-${stamp}.encrypted.gearbeacon.json`;
            destination = path.join(SECONDARY_BACKUP_DIR, filename);
            temporary = `${destination}.tmp-${process.pid}`;
            const encrypted = encryptSnapshot(exportSnapshot(), passphrase);
            fs.writeFileSync(temporary, JSON.stringify(encrypted), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            const verified = decryptSnapshot(safeJsonParse(fs.readFileSync(temporary, 'utf8'), null), passphrase);
            previewSnapshot(verified);
            fs.renameSync(temporary, destination);
        }
        else {
            if (!primaryBackup?.path)
                throw new Error('A validated primary backup is required for the recovery copy.');
            filename = `gearbeacon-${secondaryBackupOwnerId()}-${primaryBackup.filename}`;
            destination = path.join(SECONDARY_BACKUP_DIR, filename);
            temporary = `${destination}.tmp-${process.pid}`;
            fs.copyFileSync(primaryBackup.path, temporary, fs.constants.COPYFILE_EXCL);
            if (process.platform !== 'win32')
                fs.chmodSync(temporary, 0o600);
            const integrity = databaseIntegrity(temporary);
            if (!integrity.ok)
                throw new Error(`Secondary copy integrity failed: ${integrity.messages.join('; ')}`);
            fs.renameSync(temporary, destination);
        }
        trimSecondaryBackups();
        return { configured: true, ok: true, filename, size: fs.statSync(destination).size, createdAt: isoNow(), encrypted: SECONDARY_ENCRYPTED_EXPORTS, sameFilesystem: backupLocationsShareDevice() };
    }
    catch (err) {
        writeAppLog('error', 'backups', 'Secondary recovery copy failed.', { error: String(err?.message || err), directory: SECONDARY_BACKUP_DIR });
        return { configured: true, ok: false, error: String(err?.message || err) };
    }
    finally {
        if (temporary && fs.existsSync(temporary)) {
            try {
                fs.unlinkSync(temporary);
            }
            catch { }
        }
    }
}
function databaseIntegrity(file = DB_FILE) {
    let target = db;
    let opened = false;
    try {
        if (path.resolve(file) !== path.resolve(DB_FILE)) {
            target = new DatabaseSync(file, { readOnly: true });
            opened = true;
        }
        const rows = target.prepare('PRAGMA integrity_check').all();
        const messages = rows.map((row) => String(row.integrity_check || '')).filter(Boolean);
        return { ok: messages.length === 1 && messages[0].toLowerCase() === 'ok', messages };
    }
    finally {
        if (opened)
            target.close();
    }
}
function createDatabaseBackup(reason = 'manual') {
    if (!fs.existsSync(DB_FILE))
        return null;
    let temporary = null;
    try {
        const sourceIntegrity = databaseIntegrity();
        if (!sourceIntegrity.ok)
            throw new Error(`Database integrity check failed: ${sourceIntegrity.messages.join('; ')}`);
        let secondaryOwnerError = null;
        if (SECONDARY_BACKUP_DIR && runtimeReadyForRecoveryCopies) {
            try {
                secondaryBackupOwnerId();
            }
            catch (err) {
                secondaryOwnerError = err;
            }
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `${safeFilePart(reason)}-${stamp}.sqlite3`;
        const destination = path.join(BACKUP_DIR, filename);
        if (fs.existsSync(destination))
            throw new Error('A backup with this timestamp already exists. Retry the backup.');
        temporary = `${destination}.tmp-${process.pid}-${crypto.randomUUID()}`;
        db.exec('PRAGMA wal_checkpoint(FULL)');
        db.exec(`VACUUM INTO '${sqliteQuote(temporary)}'`);
        const backupDb = new DatabaseSync(temporary);
        try {
            neutralizeAutoBuyBackup(backupDb);
        }
        finally {
            backupDb.close();
        }
        const backupIntegrity = databaseIntegrity(temporary);
        if (!backupIntegrity.ok) {
            throw new Error(`Backup validation failed: ${backupIntegrity.messages.join('; ')}`);
        }
        fs.renameSync(temporary, destination);
        temporary = null;
        const size = fs.statSync(destination).size;
        const primary = { filename, path: destination, size, createdAt: isoNow(), reason, validated: true };
        const secondary = secondaryOwnerError
            ? { configured: true, ok: false, error: 'Could not save the secondary backup owner ID before snapshotting.' }
            : createSecondaryRecoveryCopy(primary, reason);
        if (tableExists('backup_log'))
            db.prepare('INSERT INTO backup_log(filename,reason,status,size,detail,created_at) VALUES(?,?,?,?,?,?)').run(filename, reason, 'validated', size, secondary ? JSON.stringify({ secondary }) : null, isoNow());
        trimBackups();
        return { ...primary, secondary };
    }
    catch (err) {
        if (tableExists('backup_log'))
            db.prepare('INSERT INTO backup_log(filename,reason,status,size,detail,created_at) VALUES(?,?,?,?,?,?)').run(null, reason, 'failed', null, String(err?.message || err).slice(0, 1000), isoNow());
        throw err;
    }
    finally {
        if (temporary && fs.existsSync(temporary)) {
            try {
                fs.unlinkSync(temporary);
            }
            catch { }
        }
    }
}
const MIGRATIONS = [
    {
        version: 1,
        name: 'core-persistence',
        sql: `
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watchlist (
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(region, slug)
      );
      CREATE TABLE IF NOT EXISTS products (
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        data_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(region, slug)
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        region TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        data_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_region_detected ON events(region, detected_at);
      CREATE TABLE IF NOT EXISTS push_tokens (
        token TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
    `,
    },
    {
        version: 2,
        name: 'settings-and-data-metadata',
        sql: `
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_products_region ON products(region);
    `,
    },
    {
        version: 3,
        name: 'production-notifications-and-health',
        sql: `
      CREATE TABLE IF NOT EXISTS notification_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT,
        channel TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_notification_log_created ON notification_log(created_at);
      CREATE INDEX IF NOT EXISTS idx_notification_log_event ON notification_log(event_id);
    `,
    },
    {
        version: 4,
        name: 'private-owner-authentication',
        sql: `
      CREATE TABLE IF NOT EXISTS owner_credentials (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        remote_address TEXT,
        user_agent TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
      DROP TABLE IF EXISTS push_tokens;
    `,
    },
    {
        version: 5,
        name: 'guided-setup-operations-and-reliable-delivery',
        sql: `
      CREATE TABLE IF NOT EXISTS notification_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        region TEXT NOT NULL,
        channel TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_attempt_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(event_id, channel)
      );
      CREATE INDEX IF NOT EXISTS idx_notification_queue_due ON notification_queue(status,next_attempt_at);
      CREATE TABLE IF NOT EXISTS app_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_app_log_created ON app_log(created_at);
      CREATE TABLE IF NOT EXISTS backup_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        filename TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        size INTEGER,
        detail TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_backup_log_created ON backup_log(created_at);
    `,
    },
    {
        version: 6,
        name: 'watch-intelligence-and-scheduled-alerts',
        sql: `
      CREATE TABLE IF NOT EXISTS product_observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        change_type TEXT NOT NULL,
        status TEXT,
        in_stock INTEGER NOT NULL DEFAULT 0,
        price_text TEXT,
        price_value REAL
      );
      CREATE INDEX IF NOT EXISTS idx_product_observations_lookup ON product_observations(region,slug,observed_at DESC);
      CREATE TABLE IF NOT EXISTS watch_rules (
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        rule_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(region,slug)
      );
      CREATE TABLE IF NOT EXISTS notification_cooldowns (
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        event_type TEXT NOT NULL,
        last_notified_at TEXT NOT NULL,
        PRIMARY KEY(region,slug,event_type)
      );
    `,
    },
    {
        version: 7,
        name: 'monitor-confidence-activity-and-recovery',
        sql: `
      ALTER TABLE events ADD COLUMN type TEXT;
      ALTER TABLE events ADD COLUMN slug TEXT;
      ALTER TABLE events ADD COLUMN name TEXT;
      ALTER TABLE events ADD COLUMN alert_kind TEXT;
      CREATE INDEX IF NOT EXISTS idx_events_detected ON events(detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_region_type_detected ON events(region,type,detected_at DESC);
      CREATE INDEX IF NOT EXISTS idx_events_region_slug_detected ON events(region,slug,detected_at DESC);
      CREATE TABLE IF NOT EXISTS pending_transitions (
        region TEXT NOT NULL,
        slug TEXT NOT NULL,
        kind TEXT NOT NULL,
        candidate_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        observations INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(region,slug,kind)
      );
      CREATE INDEX IF NOT EXISTS idx_pending_transitions_region ON pending_transitions(region,last_seen_at DESC);
      CREATE TABLE IF NOT EXISTS monitor_checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        region TEXT NOT NULL,
        checked_at TEXT NOT NULL,
        outcome TEXT NOT NULL,
        catalog_count INTEGER,
        duration_ms INTEGER,
        detail TEXT,
        partial_errors_json TEXT,
        retry_after_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_monitor_checks_region_checked ON monitor_checks(region,checked_at DESC);
    `,
    },
];
// New migrations are appended; product and variant identities share the tested
// regional persistence/history pipeline, while collection membership is separate.
MIGRATIONS.push({ version: 8, name: 'precision-watches-and-collections', sql: `
  CREATE TABLE watch_condition_state (
    region TEXT NOT NULL, slug TEXT NOT NULL, matched INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(region,slug)
  );
  CREATE TABLE watch_collections (
    region TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
    created_at TEXT NOT NULL, PRIMARY KEY(region,id), UNIQUE(region,name)
  );
  CREATE TABLE watch_collection_members (
    region TEXT NOT NULL, collection_id TEXT NOT NULL, slug TEXT NOT NULL,
    PRIMARY KEY(region,collection_id,slug),
    FOREIGN KEY(region,collection_id) REFERENCES watch_collections(region,id) ON DELETE CASCADE,
    FOREIGN KEY(region,slug) REFERENCES watchlist(region,slug) ON DELETE CASCADE
  );
` });
MIGRATIONS.push({ version: 9, name: 'stock-insights-and-collection-readiness', sql: `
  CREATE TABLE monitor_coverage (
    id INTEGER PRIMARY KEY, region TEXT NOT NULL, started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL, checks INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX idx_coverage_region_end ON monitor_coverage(region,ended_at);
  CREATE TABLE inventory_history (
    id INTEGER PRIMARY KEY, region TEXT NOT NULL, slug TEXT NOT NULL,
    started_at TEXT NOT NULL, ended_at TEXT NOT NULL, status TEXT NOT NULL,
    in_stock INTEGER NOT NULL, price_text TEXT, price_value REAL, currency TEXT NOT NULL
  );
  CREATE INDEX idx_inventory_region_slug_end ON inventory_history(region,slug,ended_at);
  CREATE INDEX idx_inventory_region_end ON inventory_history(region,ended_at);
  ALTER TABLE watch_collections ADD COLUMN notify_ready INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE watch_collections ADD COLUMN ready_state INTEGER;
` });
MIGRATIONS.push({ version: 10, name: 'collection-purchase-plans', sql: `
  ALTER TABLE watch_collections ADD COLUMN budget REAL CHECK(budget IS NULL OR budget>=0);
  ALTER TABLE watch_collections ADD COLUMN alerts_only INTEGER NOT NULL DEFAULT 0 CHECK(alerts_only IN (0,1));
  ALTER TABLE watch_collection_members ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity BETWEEN 1 AND 1000);
  ALTER TABLE watch_collection_members ADD COLUMN purchased_quantity INTEGER NOT NULL DEFAULT 0 CHECK(purchased_quantity>=0 AND purchased_quantity<=quantity);
  ALTER TABLE watch_collection_members ADD COLUMN paid_total REAL CHECK(paid_total IS NULL OR paid_total>=0);
  UPDATE watch_collection_members SET purchased_quantity=1 WHERE EXISTS (
    SELECT 1 FROM watch_rules r WHERE r.region=watch_collection_members.region AND r.slug=watch_collection_members.slug
      AND json_extract(r.rule_json,'$.purchasedAt') IS NOT NULL
  );
` });
MIGRATIONS.push({ version: 11, name: 'archived-collections', sql: `
  ALTER TABLE watch_collections ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1));
` });
MIGRATIONS.push({ version: 12, name: 'collection-budget-alerts', sql: `
  ALTER TABLE watch_collections ADD COLUMN budget_required INTEGER NOT NULL DEFAULT 0 CHECK(budget_required IN (0,1));
` });
MIGRATIONS.push({ version: 13, name: 'alert-routing-and-expiry', sql: `
  ALTER TABLE watch_collections ADD COLUMN delivery_json TEXT NOT NULL DEFAULT '{}';
` });
MIGRATIONS.push({ version: 14, name: 'authorized-auto-buy', sql: AUTO_BUY_SCHEMA });
MIGRATIONS.push({ version: 15, name: 'owner-session-security', sql: `
  ALTER TABLE sessions ADD COLUMN activity_at TEXT;
  ALTER TABLE sessions ADD COLUMN verified_at TEXT;
  DELETE FROM sessions;
` });
function runMigrations() {
    // Bootstrap the migration ledger before querying it on a brand-new database.
    if (!tableExists('schema_migrations')) {
        db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)');
    }
    let current = schemaVersion();
    for (const migration of MIGRATIONS) {
        if (migration.version <= current)
            continue;
        db.exec('BEGIN IMMEDIATE');
        try {
            db.exec(migration.sql);
            db.prepare('INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)').run(migration.version, migration.name, isoNow());
            db.exec('COMMIT');
            current = migration.version;
            console.log(`[data] migrated schema to v${migration.version} (${migration.name})`);
        }
        catch (err) {
            try {
                db.exec('ROLLBACK');
            }
            catch { }
            throw err;
        }
    }
    if (current !== DATABASE_SCHEMA_VERSION)
        throw new Error(`Unexpected GearBeacon schema version ${current}; expected ${DATABASE_SCHEMA_VERSION}.`);
}
function backfillEventColumns() {
    if (!tableExists('events') || !db.prepare("SELECT name FROM pragma_table_info('events') WHERE name='type'").get())
        return;
    // Some events legitimately have no slug or display name. Only repair
    // missing values actually present in the snapshot, in one atomic write.
    db.exec(`UPDATE events SET
      type = COALESCE(type, NULLIF(json_extract(data_json,'$.type'),'')),
      slug = COALESCE(slug, NULLIF(json_extract(data_json,'$.slug'),'')),
      name = COALESCE(name, NULLIF(json_extract(data_json,'$.name'),'')),
      alert_kind = COALESCE(alert_kind, NULLIF(json_extract(data_json,'$.alertKind'),''), type, NULLIF(json_extract(data_json,'$.type'),''))
    WHERE (type IS NULL OR slug IS NULL OR name IS NULL OR alert_kind IS NULL)
      AND CASE WHEN json_valid(data_json) THEN
           (type IS NULL AND NULLIF(json_extract(data_json,'$.type'),'') IS NOT NULL)
        OR (slug IS NULL AND NULLIF(json_extract(data_json,'$.slug'),'') IS NOT NULL)
        OR (name IS NULL AND NULLIF(json_extract(data_json,'$.name'),'') IS NOT NULL)
        OR (alert_kind IS NULL AND COALESCE(NULLIF(json_extract(data_json,'$.alertKind'),''),type,NULLIF(json_extract(data_json,'$.type'),'')) IS NOT NULL)
      END`);
}
function writeAppLog(level, source, message, detail = null) {
    const normalizedLevel = ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info';
    const text = String(message || '').slice(0, 2000);
    try {
        if (tableExists('app_log')) {
            db.prepare('INSERT INTO app_log(level,source,message,detail_json,created_at) VALUES(?,?,?,?,?)')
                .run(normalizedLevel, String(source || 'app').slice(0, 80), text, detail ? JSON.stringify(detail).slice(0, 10000) : null, isoNow());
            db.prepare('DELETE FROM app_log WHERE id NOT IN (SELECT id FROM app_log ORDER BY id DESC LIMIT 5000)').run();
        }
    }
    catch { }
}
function secretKey() {
    return loadProtectedKey(SECRET_KEY_FILE);
}
function encryptLocalSecrets(value) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
    cipher.setAAD(Buffer.from('GearBeacon:notification-secrets:v1'));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return `v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${encrypted.toString('base64')}`;
}
function decryptLocalSecrets(value) {
    if (!value)
        return {};
    try {
        const [version, ivText, tagText, dataText] = String(value).split(':');
        if (version !== 'v1')
            throw new Error('unsupported secret format');
        const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(ivText, 'base64'));
        decipher.setAAD(Buffer.from('GearBeacon:notification-secrets:v1'));
        decipher.setAuthTag(Buffer.from(tagText, 'base64'));
        return JSON.parse(Buffer.concat([decipher.update(Buffer.from(dataText, 'base64')), decipher.final()]).toString('utf8'));
    }
    catch (err) {
        throw new Error(`Stored notification credentials could not be decrypted: ${err?.message || err}`);
    }
}
const DEFAULT_APP_CONFIG = Object.freeze({
    regions: [...ACTIVE_REGIONS],
    pollSeconds: POLL_SECONDS,
    accessMode: ACCESS_MODE,
    bindHost: BIND_HOST,
    publicBaseUrl: PUBLIC_BASE_URL,
    cookieSecure: COOKIE_SECURE,
    allowedOrigins: [...ALLOWED_ORIGINS],
    backupIntervalHours: BACKUP_INTERVAL_HOURS,
    backupRetention: BACKUP_RETENTION,
    historyRetentionDays: HISTORY_RETENTION_DAYS,
    eventRetentionDays: EVENT_RETENTION_DAYS,
    secondaryBackupDir: SECONDARY_BACKUP_DIR,
    secondaryEncryptedExports: SECONDARY_ENCRYPTED_EXPORTS,
    notificationMaxAttempts: NOTIFICATION_MAX_ATTEMPTS,
    notificationGroupSeconds: NOTIFICATION_GROUP_SECONDS,
    notificationTimeZone: NOTIFICATION_TIME_ZONE,
    quietHoursEnabled: QUIET_HOURS_ENABLED,
    quietHoursStart: QUIET_HOURS_START,
    quietHoursEnd: QUIET_HOURS_END,
    digestEnabled: DIGEST_ENABLED,
    digestTime: DIGEST_TIME,
    notificationCooldownMinutes: NOTIFICATION_COOLDOWN_MINUTES,
    emailDetailLevel: EMAIL_DETAIL_LEVEL,
    emailEmbedImages: EMAIL_EMBED_IMAGES,
    emailExplainReason: EMAIL_EXPLAIN_REASON,
    emailPriceCalculations: EMAIL_PRICE_CALCULATIONS,
    emailDigestMaxItems: EMAIL_DIGEST_MAX_ITEMS,
    emailSubjectPrefix: EMAIL_SUBJECT_PREFIX,
    emailTheme: EMAIL_THEME,
    operationalAlerts: { ...OPERATIONAL_ALERTS },
    channelEnabled: { ...CHANNEL_ENABLED },
    ntfyBaseUrl: NTFY_BASE_URL,
    ntfyTopic: NTFY_TOPIC,
    gotifyBaseUrl: GOTIFY_BASE_URL,
    smtpHost: SMTP_HOST,
    smtpPort: SMTP_PORT,
    smtpSecure: SMTP_SECURE,
    smtpStarttls: SMTP_STARTTLS,
    smtpRejectUnauthorized: SMTP_REJECT_UNAUTHORIZED,
    smtpUser: SMTP_USER,
    smtpFrom: SMTP_FROM,
    smtpTo: [...SMTP_TO],
});
function validHttpUrl(value, { httpsOnly = false, allowEmpty = true } = {}) {
    if (!value && allowEmpty)
        return '';
    let parsed;
    try {
        parsed = new URL(String(value));
    }
    catch {
        throw new Error(`Invalid URL: ${value}`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || (httpsOnly && parsed.protocol !== 'https:'))
        throw new Error(`URL must use ${httpsOnly ? 'HTTPS' : 'HTTP or HTTPS'}.`);
    if (parsed.username || parsed.password)
        throw new Error('URLs must not contain embedded credentials.');
    return parsed.toString().replace(/\/$/, '');
}
function validTimeOfDay(value, label) {
    const text = String(value || '').trim();
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text))
        throw new Error(`${label} must use 24-hour HH:MM format.`);
    return text;
}
function validTimeZone(value) {
    const text = String(value || '').trim();
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: text }).format();
    }
    catch {
        throw new Error('Notification timezone must be a valid IANA timezone, such as America/New_York.');
    }
    return text;
}
function validBackupDirectory(value) {
    const text = String(value || '').trim();
    if (!text)
        return '';
    if (!path.isAbsolute(text))
        throw new Error('Secondary backup directory must be an absolute path or mounted network path.');
    const resolved = path.resolve(text);
    const within = (parent, child) => {
        const relative = path.relative(path.resolve(parent), path.resolve(child));
        return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
    };
    if (within(USER_DATA_DIR, resolved) || within(resolved, USER_DATA_DIR))
        throw new Error('Secondary backups must use a directory separate from the GearBeacon data directory.');
    if (fs.existsSync(resolved)) {
        const stat = fs.lstatSync(resolved);
        if (stat.isSymbolicLink() || !stat.isDirectory())
            throw new Error('Secondary backup directory must be a real directory, not a file or symbolic link.');
    }
    return resolved;
}
function normalizeAppConfig(input, base = DEFAULT_APP_CONFIG) {
    const body = input && typeof input === 'object' ? input : {};
    const regions = Array.isArray(body.regions) ? [...new Set(body.regions.map((x) => String(x).toLowerCase()).filter((x) => REGIONS[x]))] : [...base.regions];
    if (!regions.length)
        throw new Error('Select at least one supported store region.');
    const pollSeconds = Number(body.pollSeconds ?? base.pollSeconds);
    if (!Number.isFinite(pollSeconds) || pollSeconds < 30 || pollSeconds > 86400)
        throw new Error('Polling interval must be between 30 and 86400 seconds.');
    const accessMode = String(body.accessMode ?? base.accessMode).toLowerCase();
    if (!['local', 'private', 'proxy'].includes(accessMode))
        throw new Error('Access mode must be local, private, or proxy.');
    const bindHost = String(body.bindHost ?? base.bindHost).trim();
    const bindNameValid = bindHost === 'localhost' || /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/.test(bindHost);
    if (!bindHost || (!net.isIP(bindHost.replace(/^\[|\]$/g, '')) && !bindNameValid))
        throw new Error('Bind host must be a valid IP address or hostname.');
    if (accessMode === 'local' && !isLoopbackHost(bindHost))
        throw new Error('Local mode must bind to a loopback address. Choose private or proxy mode for remote access.');
    if (accessMode === 'proxy' && !isLoopbackHost(bindHost))
        throw new Error('Proxy mode must bind to loopback so forwarded headers are accepted only from a same-host reverse proxy.');
    const publicBaseUrl = validHttpUrl(String(body.publicBaseUrl ?? base.publicBaseUrl).trim());
    if (accessMode === 'proxy' && !publicBaseUrl.startsWith('https://'))
        throw new Error('Proxy mode requires an HTTPS public URL.');
    const backupIntervalHours = Number(body.backupIntervalHours ?? base.backupIntervalHours);
    if (!Number.isFinite(backupIntervalHours) || backupIntervalHours < 0 || backupIntervalHours > 720)
        throw new Error('Backup interval must be between 0 and 720 hours.');
    const backupRetention = Number(body.backupRetention ?? base.backupRetention);
    if (!Number.isInteger(backupRetention) || backupRetention < 1 || backupRetention > 100)
        throw new Error('Backup retention must be between 1 and 100.');
    const historyRetentionDays = Number(body.historyRetentionDays ?? base.historyRetentionDays);
    if (!Number.isInteger(historyRetentionDays) || historyRetentionDays < 30 || historyRetentionDays > 3650)
        throw new Error('Product history retention must be between 30 and 3650 days.');
    const eventRetentionDays = Number(body.eventRetentionDays ?? base.eventRetentionDays);
    if (!Number.isInteger(eventRetentionDays) || (eventRetentionDays !== 0 && (eventRetentionDays < 30 || eventRetentionDays > 3650)))
        throw new Error('Activity retention must be 0 for unlimited, or between 30 and 3650 days.');
    const notificationMaxAttempts = Number(body.notificationMaxAttempts ?? base.notificationMaxAttempts);
    if (!Number.isInteger(notificationMaxAttempts) || notificationMaxAttempts < 1 || notificationMaxAttempts > 10)
        throw new Error('Notification attempts must be between 1 and 10.');
    const notificationGroupSeconds = Number(body.notificationGroupSeconds ?? base.notificationGroupSeconds);
    if (!Number.isFinite(notificationGroupSeconds) || notificationGroupSeconds < 0 || notificationGroupSeconds > 3600)
        throw new Error('Notification grouping must be between 0 and 3600 seconds.');
    const notificationCooldownMinutes = Number(body.notificationCooldownMinutes ?? base.notificationCooldownMinutes);
    if (!Number.isFinite(notificationCooldownMinutes) || notificationCooldownMinutes < 0 || notificationCooldownMinutes > 10080)
        throw new Error('Notification cooldown must be between 0 and 10080 minutes.');
    const emailDetailLevel = String(body.emailDetailLevel ?? base.emailDetailLevel).toLowerCase();
    if (!['compact', 'standard', 'detailed'].includes(emailDetailLevel))
        throw new Error('Email detail level must be compact, standard, or detailed.');
    const emailTheme = String(body.emailTheme ?? base.emailTheme).toLowerCase();
    if (!['auto', 'light', 'dark'].includes(emailTheme))
        throw new Error('Email theme must be auto, light, or dark.');
    const emailDigestMaxItems = Number(body.emailDigestMaxItems ?? base.emailDigestMaxItems);
    if (!Number.isInteger(emailDigestMaxItems) || emailDigestMaxItems < 1 || emailDigestMaxItems > 50)
        throw new Error('Email digest items must be between 1 and 50.');
    const emailSubjectPrefix = String(body.emailSubjectPrefix ?? base.emailSubjectPrefix).trim();
    if (/[\r\n]/.test(emailSubjectPrefix))
        throw new Error('Email subject prefix must not contain line breaks.');
    if (emailSubjectPrefix.length > 60)
        throw new Error('Email subject prefix must be 60 characters or fewer.');
    const operationalAlerts = { ...base.operationalAlerts };
    for (const key of Object.keys(operationalAlerts))
        if (typeof body.operationalAlerts?.[key] === 'boolean')
            operationalAlerts[key] = body.operationalAlerts[key];
    const smtpPort = Number(body.smtpPort ?? base.smtpPort);
    if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535)
        throw new Error('SMTP port must be between 1 and 65535.');
    const smtpTo = Array.isArray(body.smtpTo) ? body.smtpTo.map(String).map((x) => x.trim()).filter(Boolean) : String(body.smtpTo ?? base.smtpTo.join(',')).split(',').map((x) => x.trim()).filter(Boolean);
    for (const address of smtpTo)
        smtpAddress(address);
    if (body.smtpFrom ?? base.smtpFrom)
        smtpAddress(body.smtpFrom ?? base.smtpFrom);
    const allowedOrigins = Array.isArray(body.allowedOrigins) ? body.allowedOrigins.map(String).map((x) => x.trim()).filter(Boolean).map((x) => new URL(validHttpUrl(x)).origin) : [...base.allowedOrigins];
    const channelEnabled = { ...base.channelEnabled };
    for (const name of CHANNEL_NAMES)
        if (typeof body.channelEnabled?.[name] === 'boolean')
            channelEnabled[name] = body.channelEnabled[name];
    return {
        regions,
        pollSeconds: Math.round(pollSeconds),
        accessMode,
        bindHost,
        publicBaseUrl,
        cookieSecure: Boolean(body.cookieSecure ?? base.cookieSecure),
        allowedOrigins,
        backupIntervalHours,
        backupRetention,
        historyRetentionDays,
        eventRetentionDays,
        secondaryBackupDir: validBackupDirectory(body.secondaryBackupDir ?? base.secondaryBackupDir),
        secondaryEncryptedExports: Boolean(body.secondaryEncryptedExports ?? base.secondaryEncryptedExports),
        notificationMaxAttempts,
        notificationGroupSeconds,
        notificationTimeZone: validTimeZone(body.notificationTimeZone ?? base.notificationTimeZone),
        quietHoursEnabled: Boolean(body.quietHoursEnabled ?? base.quietHoursEnabled),
        quietHoursStart: validTimeOfDay(body.quietHoursStart ?? base.quietHoursStart, 'Quiet-hours start'),
        quietHoursEnd: validTimeOfDay(body.quietHoursEnd ?? base.quietHoursEnd, 'Quiet-hours end'),
        digestEnabled: Boolean(body.digestEnabled ?? base.digestEnabled),
        digestTime: validTimeOfDay(body.digestTime ?? base.digestTime, 'Digest time'),
        notificationCooldownMinutes,
        emailDetailLevel,
        emailEmbedImages: Boolean(body.emailEmbedImages ?? base.emailEmbedImages),
        emailExplainReason: Boolean(body.emailExplainReason ?? base.emailExplainReason),
        emailPriceCalculations: Boolean(body.emailPriceCalculations ?? base.emailPriceCalculations),
        emailDigestMaxItems,
        emailSubjectPrefix,
        emailTheme,
        operationalAlerts,
        channelEnabled,
        ntfyBaseUrl: validHttpUrl(String(body.ntfyBaseUrl ?? base.ntfyBaseUrl).trim()),
        ntfyTopic: String(body.ntfyTopic ?? base.ntfyTopic).trim().slice(0, 256),
        gotifyBaseUrl: validHttpUrl(String(body.gotifyBaseUrl ?? base.gotifyBaseUrl).trim()),
        smtpHost: String(body.smtpHost ?? base.smtpHost).trim().slice(0, 253),
        smtpPort,
        smtpSecure: Boolean(body.smtpSecure ?? base.smtpSecure),
        smtpStarttls: Boolean(body.smtpStarttls ?? base.smtpStarttls),
        smtpRejectUnauthorized: Boolean(body.smtpRejectUnauthorized ?? base.smtpRejectUnauthorized),
        smtpUser: String(body.smtpUser ?? base.smtpUser).slice(0, 320),
        smtpFrom: String(body.smtpFrom ?? base.smtpFrom).trim().slice(0, 320),
        smtpTo,
    };
}
function storedAppConfig() {
    const stored = getSetting('app_config', '');
    let config = {};
    if (stored) {
        try {
            config = JSON.parse(stored);
        }
        catch {
            throw new Error('Saved application configuration is not valid JSON.');
        }
        if (!config || typeof config !== 'object' || Array.isArray(config))
            throw new Error('Saved application configuration must be an object.');
    }
    return normalizeAppConfig(config, DEFAULT_APP_CONFIG);
}
function storedSecrets() {
    return decryptLocalSecrets(getSetting('encrypted_notification_secrets', ''));
}
function applyAppConfig(config, secrets, { startup = false } = {}) {
    POLL_SECONDS = config.pollSeconds;
    PUBLIC_BASE_URL = config.publicBaseUrl;
    COOKIE_SECURE = config.cookieSecure || PUBLIC_BASE_URL.startsWith('https://');
    ALLOWED_ORIGINS = [...config.allowedOrigins];
    BACKUP_INTERVAL_HOURS = config.backupIntervalHours;
    BACKUP_RETENTION = config.backupRetention;
    HISTORY_RETENTION_DAYS = config.historyRetentionDays;
    EVENT_RETENTION_DAYS = config.eventRetentionDays;
    SECONDARY_BACKUP_DIR = config.secondaryBackupDir;
    SECONDARY_ENCRYPTED_EXPORTS = config.secondaryEncryptedExports;
    NOTIFICATION_MAX_ATTEMPTS = config.notificationMaxAttempts;
    NOTIFICATION_GROUP_SECONDS = config.notificationGroupSeconds;
    NOTIFICATION_TIME_ZONE = config.notificationTimeZone;
    QUIET_HOURS_ENABLED = config.quietHoursEnabled;
    QUIET_HOURS_START = config.quietHoursStart;
    QUIET_HOURS_END = config.quietHoursEnd;
    DIGEST_ENABLED = config.digestEnabled;
    DIGEST_TIME = config.digestTime;
    NOTIFICATION_COOLDOWN_MINUTES = config.notificationCooldownMinutes;
    EMAIL_DETAIL_LEVEL = config.emailDetailLevel;
    EMAIL_EMBED_IMAGES = config.emailEmbedImages;
    EMAIL_EXPLAIN_REASON = config.emailExplainReason;
    EMAIL_PRICE_CALCULATIONS = config.emailPriceCalculations;
    EMAIL_DIGEST_MAX_ITEMS = config.emailDigestMaxItems;
    EMAIL_SUBJECT_PREFIX = config.emailSubjectPrefix;
    EMAIL_THEME = config.emailTheme;
    OPERATIONAL_ALERTS = { ...config.operationalAlerts };
    CHANNEL_ENABLED = { ...config.channelEnabled };
    NTFY_BASE_URL = config.ntfyBaseUrl || 'https://ntfy.sh';
    NTFY_TOPIC = config.ntfyTopic;
    GOTIFY_BASE_URL = config.gotifyBaseUrl;
    SMTP_HOST = config.smtpHost;
    SMTP_PORT = config.smtpPort;
    SMTP_SECURE = config.smtpSecure;
    SMTP_STARTTLS = config.smtpStarttls;
    SMTP_REJECT_UNAUTHORIZED = config.smtpRejectUnauthorized;
    SMTP_USER = config.smtpUser;
    SMTP_FROM = config.smtpFrom;
    SMTP_TO = [...config.smtpTo];
    NTFY_TOKEN = String(secrets.ntfyToken ?? NTFY_TOKEN);
    DISCORD_WEBHOOK_URL = String(secrets.discordWebhookUrl ?? DISCORD_WEBHOOK_URL);
    GOTIFY_TOKEN = String(secrets.gotifyToken ?? GOTIFY_TOKEN);
    GENERIC_WEBHOOK_URL = String(secrets.webhookUrl ?? GENERIC_WEBHOOK_URL);
    GENERIC_WEBHOOK_TOKEN = String(secrets.webhookToken ?? GENERIC_WEBHOOK_TOKEN);
    GENERIC_WEBHOOK_HMAC_SECRET = String(secrets.webhookHmacSecret ?? GENERIC_WEBHOOK_HMAC_SECRET);
    SMTP_PASSWORD = String(secrets.smtpPassword ?? SMTP_PASSWORD);
    if (startup) {
        ACCESS_MODE = config.accessMode;
        BIND_HOST = config.bindHost;
        ACTIVE_REGIONS.splice(0, ACTIVE_REGIONS.length, ...config.regions);
        DEFAULT_REGION = ACTIVE_REGIONS[0];
    }
}
function secretStatus(secrets = storedSecrets()) {
    return {
        ntfyToken: Boolean(secrets.ntfyToken || NTFY_TOKEN),
        discordWebhookUrl: Boolean(secrets.discordWebhookUrl || DISCORD_WEBHOOK_URL),
        gotifyToken: Boolean(secrets.gotifyToken || GOTIFY_TOKEN),
        webhookUrl: Boolean(secrets.webhookUrl || GENERIC_WEBHOOK_URL),
        webhookToken: Boolean(secrets.webhookToken || GENERIC_WEBHOOK_TOKEN),
        webhookHmacSecret: Boolean(secrets.webhookHmacSecret || GENERIC_WEBHOOK_HMAC_SECRET),
        smtpPassword: Boolean(secrets.smtpPassword || SMTP_PASSWORD),
        secondaryBackupPassphrase: Boolean(secrets.secondaryBackupPassphrase),
    };
}
function saveBrowserConfig(input) {
    const current = storedAppConfig();
    const next = normalizeAppConfig(input, current);
    const currentSecrets = storedSecrets();
    const nextSecrets = { ...currentSecrets };
    const incomingSecrets = input?.secrets && typeof input.secrets === 'object' ? input.secrets : {};
    for (const key of ['ntfyToken', 'discordWebhookUrl', 'gotifyToken', 'webhookUrl', 'webhookToken', 'webhookHmacSecret', 'smtpPassword', 'secondaryBackupPassphrase']) {
        if (incomingSecrets[key] === null || incomingSecrets[key] === undefined)
            continue;
        const value = String(incomingSecrets[key]).trim();
        if (['discordWebhookUrl', 'webhookUrl'].includes(key) && value)
            validHttpUrl(value);
        nextSecrets[key] = value;
    }
    if (next.secondaryBackupDir) {
        fs.mkdirSync(next.secondaryBackupDir, { recursive: true, mode: 0o700 });
        const stat = fs.lstatSync(next.secondaryBackupDir);
        if (stat.isSymbolicLink() || !stat.isDirectory())
            throw new Error('Secondary backup destination is not a regular directory.');
        fs.accessSync(next.secondaryBackupDir, fs.constants.R_OK | fs.constants.W_OK);
    }
    if (nextSecrets.secondaryBackupPassphrase && String(nextSecrets.secondaryBackupPassphrase).length < 12)
        throw new Error('Secondary backup passphrase must be at least 12 characters.');
    if (next.secondaryEncryptedExports && String(nextSecrets.secondaryBackupPassphrase || '').length < 12)
        throw new Error('Save a secondary backup passphrase of at least 12 characters before enabling encrypted recovery copies.');
    const encryptedSecrets = encryptLocalSecrets(nextSecrets);
    db.exec('BEGIN IMMEDIATE');
    try {
        setSetting('app_config', JSON.stringify(next));
        setSetting('encrypted_notification_secrets', encryptedSecrets);
        db.exec('COMMIT');
    }
    catch (err) {
        try {
            db.exec('ROLLBACK');
        }
        catch { }
        throw err;
    }
    const restartRequired = next.accessMode !== ACCESS_MODE || next.bindHost !== BIND_HOST || JSON.stringify(next.regions) !== JSON.stringify(ACTIVE_REGIONS);
    applyAppConfig(next, nextSecrets);
    pruneProductObservations();
    pruneEvents();
    scheduleBackups();
    for (const region of ACTIVE_REGIONS)
        if (monitors?.[region])
            regionContext.run(region, scheduleMonitor);
    writeAppLog('info', 'configuration', 'Owner saved application configuration.', { restartRequired });
    return { config: next, secretsConfigured: secretStatus(nextSecrets), restartRequired };
}
function findLegacyStateFile(region = currentRegion()) {
    if (['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_SKIP_LEGACY_IMPORT || '').toLowerCase()))
        return null;
    const explicit = String(process.env.GEARBEACON_LEGACY_DATA_FILE || '').trim();
    const filename = MOCK_MODE ? 'gear-beacon.mock.json' : `gear-beacon.${region}.json`;
    const candidates = [];
    if (explicit)
        candidates.push(path.resolve(explicit));
    candidates.push(path.join(LEGACY_DATA_DIR, filename));
    // Helps users who unzip a newer GearBeacon release beside an early development folder instead of over it.
    try {
        const parent = path.dirname(PROJECT_ROOT);
        for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
            if (!entry.isDirectory() || !/^GearBeacon-(?:v1\.(?:0|1|2)(?:\.|$)|v0\.1\.(?:1|2)(?:\.|$))/i.test(entry.name))
                continue;
            candidates.push(path.join(parent, entry.name, 'data', filename));
        }
    }
    catch { }
    const existing = [...new Set(candidates)].filter((file) => fs.existsSync(file));
    existing.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    return existing[0] || null;
}
function importLegacyStateIfNeeded(region = currentRegion()) {
    if (getMeta(`legacy_imported_${MOCK_MODE ? 'mock' : region}`) === '1')
        return null;
    const existingRows = Number(db.prepare('SELECT COUNT(*) AS n FROM watchlist WHERE region=?').get(region)?.n || 0)
        + Number(db.prepare('SELECT COUNT(*) AS n FROM products WHERE region=?').get(region)?.n || 0);
    if (existingRows > 0) {
        setMeta(`legacy_imported_${MOCK_MODE ? 'mock' : region}`, '1');
        return null;
    }
    const legacy = findLegacyStateFile(region);
    if (!legacy) {
        setMeta(`legacy_imported_${MOCK_MODE ? 'mock' : region}`, '1');
        return null;
    }
    const parsed = safeJsonParse(fs.readFileSync(legacy, 'utf8'), null);
    if (!parsed || typeof parsed !== 'object')
        return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const legacyCopy = path.join(BACKUP_DIR, `legacy-json-${stamp}.json`);
    try {
        fs.copyFileSync(legacy, legacyCopy);
    }
    catch { }
    const legacyState = {
        watchlist: Array.isArray(parsed.watchlist) ? parsed.watchlist.filter(Boolean) : [],
        products: parsed.products && typeof parsed.products === 'object' ? parsed.products : {},
        events: Array.isArray(parsed.events) ? parsed.events.slice(-1000) : [],
    };
    persistState(legacyState, region, { replaceEvents: true });
    setMeta(`legacy_imported_${MOCK_MODE ? 'mock' : region}`, '1');
    setMeta('legacy_source', legacy);
    console.log(`[data] migrated legacy JSON data from ${legacy}`);
    return legacy;
}
function loadState(region = currentRegion()) {
    const watchlist = db.prepare('SELECT slug FROM watchlist WHERE region=? ORDER BY created_at').all(region).map((row) => row.slug);
    const products = {};
    for (const row of db.prepare('SELECT slug,data_json FROM products WHERE region=?').all(region)) {
        const value = safeJsonParse(row.data_json, null);
        if (value)
            products[row.slug] = value;
    }
    const events = db.prepare('SELECT data_json FROM events WHERE region=? ORDER BY detected_at DESC LIMIT 1000').all(region)
        .map((row) => safeJsonParse(row.data_json, null)).filter(Boolean).reverse();
    return { watchlist, products, events };
}
function persistState(nextState, region = currentRegion(), { replaceEvents = false } = {}) {
    db.exec('SAVEPOINT persist_state');
    try {
        const wanted = new Set(nextState.watchlist || []);
        for (const row of db.prepare('SELECT slug FROM watchlist WHERE region=?').all(region)) {
            if (!wanted.has(row.slug))
                db.prepare('DELETE FROM watchlist WHERE region=? AND slug=?').run(region, row.slug);
        }
        const addWatch = db.prepare('INSERT INTO watchlist(region,slug,created_at) VALUES(?,?,?) ON CONFLICT(region,slug) DO NOTHING');
        for (const slug of nextState.watchlist || [])
            addWatch.run(region, slug, isoNow());
        db.prepare('DELETE FROM products WHERE region=?').run(region);
        const addProduct = db.prepare('INSERT INTO products(region,slug,data_json,updated_at) VALUES(?,?,?,?)');
        for (const [slug, product] of Object.entries(nextState.products || {}))
            addProduct.run(region, slug, JSON.stringify(product), isoNow());
        if (replaceEvents) {
            db.prepare('DELETE FROM events WHERE region=?').run(region);
            const addEvent = db.prepare('INSERT INTO events(id,region,detected_at,data_json,type,slug,name,alert_kind) VALUES(?,?,?,?,?,?,?,?)');
            for (const event of (nextState.events || [])) {
                addEvent.run(event.id, region, event.detectedAt || isoNow(), JSON.stringify(event), event.type || null, event.slug || null, event.name || null, event.alertKind || event.type || null);
            }
        }
        db.exec('RELEASE persist_state');
    }
    catch (err) {
        try {
            db.exec('ROLLBACK TO persist_state');
            db.exec('RELEASE persist_state');
        }
        catch { }
        throw err;
    }
}
const previousAppVersion = dbExistedAtStartup ? getMeta('last_app_version') : null;
const previousSchemaVersion = dbExistedAtStartup ? schemaVersion() : 0;
let startupSafetyBackup = null;
if (dbExistedAtStartup && ((previousAppVersion && previousAppVersion !== APP_VERSION) || (previousSchemaVersion > 0 && previousSchemaVersion < DATABASE_SCHEMA_VERSION))) {
    const sourceVersion = previousAppVersion || `schema-${previousSchemaVersion}`;
    startupSafetyBackup = createDatabaseBackup(`pre-update-${sourceVersion}-to-${APP_VERSION}`);
    if (startupSafetyBackup)
        console.log(`[data] safety backup created before version migration: ${startupSafetyBackup.filename}`);
}
runMigrations();
backfillEventColumns();
if (startupSafetyBackup && tableExists('backup_log')) {
    const logged = db.prepare('SELECT id FROM backup_log WHERE filename=? LIMIT 1').get(startupSafetyBackup.filename);
    if (!logged)
        db.prepare('INSERT INTO backup_log(filename,reason,status,size,detail,created_at) VALUES(?,?,?,?,?,?)')
            .run(startupSafetyBackup.filename, startupSafetyBackup.reason, 'validated', startupSafetyBackup.size, 'Created before schema migration.', startupSafetyBackup.createdAt);
}
if (previousSchemaVersion > 0 && previousSchemaVersion < 5 && getSetting('onboarding_complete') == null) {
    setSetting('onboarding_complete', '1');
}
const ownerSecurity = createOwnerSecurity({ db, getSetting, setSetting, encrypt: encryptLocalSecrets, decrypt: decryptLocalSecrets, sessionHours: SESSION_HOURS, idleMinutes: SESSION_IDLE_MINUTES });
ownerSecurity.policy();
try {
    if (fs.existsSync(SECRET_KEY_FILE))
        secretKey();
    ownerSecurity.enabled();
    applyAppConfig(storedAppConfig(), storedSecrets(), { startup: true });
}
catch (err) {
    console.error('[configuration] saved settings could not be applied:', err?.message || err);
    throw new Error('Saved configuration could not be applied. Startup stopped; correct the configuration or restore a valid backup.');
}
for (const region of ACTIVE_REGIONS)
    importLegacyStateIfNeeded(region);
setMeta('last_app_version', APP_VERSION);
setMeta('last_started_at', isoNow());
const states = Object.fromEntries(ACTIVE_REGIONS.map((region) => [region, loadState(region)]));
for (const region of ACTIVE_REGIONS) {
    for (const product of Object.values(states[region].products))
        recordProductObservation(product, 'migration-baseline', region);
}
runtimeReadyForRecoveryCopies = true;
cleanupAbandonedBackupTemps();
const backupTempCleanupTimer = setInterval(cleanupAbandonedBackupTemps, BACKUP_TEMP_SWEEP_MS);
backupTempCleanupTimer.unref();
function contextualProxy(values) {
    return new Proxy({}, {
        get(_target, property) { return values[currentRegion()][property]; },
        set(_target, property, value) { values[currentRegion()][property] = value; return true; },
        ownKeys() { return Reflect.ownKeys(values[currentRegion()]); },
        getOwnPropertyDescriptor(_target, property) {
            return Object.prototype.hasOwnProperty.call(values[currentRegion()], property)
                ? { enumerable: true, configurable: true }
                : undefined;
        },
    });
}
const state = contextualProxy(states);
const autoBuy = createAutoBuy({
    db, regions: REGIONS, mock: MOCK_MODE,
    getProduct: (region, slug) => {
        const product = states[region]?.products[slug];
        return product ? { ...product, autoBuyFresh: productFreshness(product, region).state === 'confirmed' } : null;
    },
    eligible: (region, slug, collectionId, quantity) => {
        if (!db.prepare('SELECT 1 FROM watchlist WHERE region=? AND slug=?').get(region, slug) || watchRule(slug, region).purchasedAt)
            return false;
        if (!collectionId)
            return true;
        const member = db.prepare(`SELECT m.quantity,m.purchased_quantity,c.archived FROM watch_collection_members m
      JOIN watch_collections c ON c.region=m.region AND c.id=m.collection_id WHERE m.region=? AND m.slug=? AND m.collection_id=?`).get(region, slug, collectionId);
        return Boolean(member && !member.archived && member.quantity - member.purchased_quantity >= quantity);
    },
    purchased: (region, slug, config, receipt) => {
        if (!states[region]?.watchlist.includes(slug))
            return;
        if (config.collectionId) {
            // Only the selected project receives the purchased quantity. Other projects remain wanted.
            db.prepare(`UPDATE watch_collection_members SET purchased_quantity=purchased_quantity+?,
        paid_total=CASE WHEN purchased_quantity=0 THEN ? WHEN paid_total IS NOT NULL THEN paid_total+? ELSE NULL END
        WHERE region=? AND slug=? AND collection_id=? AND quantity-purchased_quantity>=?`)
                .run(config.quantity, receipt.totalMinor / 100, receipt.totalMinor / 100, region, slug, config.collectionId, config.quantity);
            reconcileWatchChanges(region, [config.collectionId]);
        }
        else {
            const rule = { ...watchRule(slug, region), purchasedAt: isoNow() };
            db.prepare(`INSERT INTO watch_rules(region,slug,rule_json,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(region,slug) DO UPDATE SET rule_json=excluded.rule_json,updated_at=excluded.updated_at`).run(region, slug, JSON.stringify(rule), isoNow());
            cancelWatchDeliveries(region, slug, true);
        }
    },
    notify: (region, title, detail) => regionContext.run(region, () => enqueueOperationalAlert('auto-buy', title, detail, region)),
});
function flushState(region = currentRegion()) {
    persistState(states[region], region);
}
const buildIdCaches = Object.fromEntries(ACTIVE_REGIONS.map((region) => [region, { value: null, fetchedAt: 0 }]));
const monitors = Object.fromEntries(ACTIVE_REGIONS.map((region) => [region, {
        checking: false,
        lastCheckAt: null,
        lastSuccessAt: null,
        nextCheckAt: null,
        lastError: null,
        productCount: Object.values(states[region].products).filter((product) => !product.variantId).length,
        cycle: 0,
        consecutiveFailures: 0,
        lastDurationMs: null,
        catalogHealth: 'starting',
        partialErrors: [],
        pendingChanges: 0,
        retryAfterAt: getMeta('store_retry_after_' + region) || null,
        lastAlertAt: null,
    }]));
const monitor = contextualProxy(monitors);
const recoveryWindowKey = (region) => `monitor_recovery_since_${region}`;
const recoveryWindows = Object.fromEntries(ACTIVE_REGIONS.map((region) => [region, getMeta(recoveryWindowKey(region)) || null]));
function preserveRecoveryWindow(region, startedAt) {
    if (recoveryWindows[region])
        return;
    const lastComplete = db.prepare("SELECT checked_at FROM monitor_checks WHERE region=? AND outcome='success' AND detail IS NULL ORDER BY id DESC LIMIT 1").get(region)?.checked_at;
    const since = lastComplete || new Date(startedAt).toISOString();
    setMeta(recoveryWindowKey(region), since);
    recoveryWindows[region] = since;
}
const mockOverrides = {};
if (MOCK_MODE && process.env.GEARBEACON_MOCK_OVERRIDES_JSON) {
    try {
        const startupOverrides = JSON.parse(process.env.GEARBEACON_MOCK_OVERRIDES_JSON);
        if (!startupOverrides || typeof startupOverrides !== 'object' || Array.isArray(startupOverrides))
            throw new Error('expected an object');
        Object.assign(mockOverrides, startupOverrides);
    }
    catch (err) {
        throw new Error(`GEARBEACON_MOCK_OVERRIDES_JSON is invalid: ${err?.message || err}`);
    }
}
const requestedMockCatalogSize = Number(process.env.GEARBEACON_MOCK_CATALOG_SIZE || 6);
const defaultMockCatalogSize = Number.isInteger(requestedMockCatalogSize) ? Math.max(6, Math.min(1000, requestedMockCatalogSize)) : 6;
let mockFaults = { rateLimitOnceSeconds: 0, partialOmitSlugs: [], catalogSize: defaultMockCatalogSize };
const MOCK_CATEGORIES = ['Cloud Gateways', 'Switching', 'WiFi', 'Cameras & Physical Security', 'Door Access', 'Accessories & Cables', 'Network Storage'];
const MOCK_PRODUCTS = [
    { slug: 'u7-pro-xgs', name: 'U7 Pro XGS', category: 'WiFi', price: '$299.00', status: 'SoldOut', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2F1604d78c-6e51-4fe8-a8e5-0110cc332ba0%2F73d680d3-c54b-48fb-a5f5-51c31c97b5d6.png&w=256' },
    { slug: 'uvc-ai-turret', name: 'AI Turret', category: 'Cameras & Physical Security', price: '$399.00', status: 'SoldOut', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2F995b6a91-fab1-4c15-b5b9-6dfdede19bab%2Fc5c464e2-6c87-4397-9f9a-6dc09d7afca3.png&w=256' },
    { slug: 'unas-pro', name: 'UNAS Pro', category: 'Network Storage', price: '$499.00', status: 'Available', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2Fc73f5f36-f1af-4eb2-bf44-8a9f31eb3e3b%2F12fd2396-b8ae-4bb5-8898-16f400afaed0.png&w=256' },
    { slug: 'usw-pro-max-24-poe', name: 'Pro Max 24 PoE', category: 'Switching', price: '$799.00', status: 'Available', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2F58922518-88f6-4c75-89c1-f57ba3d8253a%2F9a68d63e-39cf-4d14-83ff-79d2c35b1b8c.png&w=256' },
    { slug: 'udm-se', name: 'Dream Machine Special Edition', category: 'Cloud Gateways', price: '$499.00', status: 'Available', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2F1b6fcc08-a6b8-4496-a831-6125a47c412f%2Fc1d1e0e0-4ec6-4760-9bc2-81cdfdf3eaa5.png&w=256' },
    { slug: 'uvc-g5-ptz', name: 'G5 PTZ', category: 'Cameras & Physical Security', price: '$299.00', status: 'SoldOut', imageUrl: 'https://images.svc.ui.com/?q=75&u=https%3A%2F%2Fcdn.ecomm.ui.com%2Fproducts%2Fe3cbecf3-07dc-4f09-82e1-b88dca942d7a%2F8db989da-7174-4288-8d46-b486a20e11c3.png&w=256' },
];
function mockCatalogSource() {
    const products = [...MOCK_PRODUCTS];
    for (let index = products.length + 1; index <= mockFaults.catalogSize; index += 1) {
        products.push({
            slug: `mock-product-${String(index).padStart(4, '0')}`,
            name: `Mock Product ${String(index).padStart(4, '0')}`,
            category: MOCK_CATEGORIES[(index - 1) % MOCK_CATEGORIES.length],
            price: `$${(49 + index).toFixed(2)}`,
            status: index % 4 === 0 ? 'SoldOut' : 'Available',
            imageUrl: null,
        });
    }
    return products;
}
function mockCatalog() {
    const region = currentRegion();
    return mockCatalogSource().filter((p) => mockOverrides[p.slug]?.present !== false).flatMap((p) => {
        const override = mockOverrides[p.slug] || {};
        const status = override.status || p.status;
        if (Array.isArray(override.variants) || p.slug === 'uvc-g5-ptz') {
            return normalizeCatalogEntries({ ...p, title: p.name, _category: p.category, variants: override.variants || [
                    { id: 'mock-black', slug: 'uvc-g5-ptz-black', sku: 'MOCK-G5-PTZ-B', title: 'Black', status, displayPrice: override.price ?? p.price },
                    { id: 'mock-white', slug: 'uvc-g5-ptz-white', sku: 'MOCK-G5-PTZ-W', title: 'White', status: 'Available', displayPrice: '$329.00' },
                ] });
        }
        return [{
                ...p,
                price: override.price === undefined ? p.price : override.price,
                status,
                imageUrl: p.imageUrl || null,
                inStock: status === 'Available',
                comingSoon: status === 'ComingSoon',
                restockEtaAt: minIso([override.restockEtaAt]),
                soldOutAt: status === 'SoldOut' ? isoNow() : null,
                url: `${REGIONS[region].origin}/${REGIONS[region].path}/products/${p.slug}`,
                region,
                lastSeenAt: isoNow(),
            }];
    });
}
function storeHttpError(response, context) {
    const error = new Error(`${context} returned HTTP ${response.status}`);
    const retryAfter = String(response.headers.get('retry-after') || '').trim();
    if (retryAfter) {
        const seconds = Number(retryAfter);
        const date = new Date(retryAfter);
        const delayMs = Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Number.isNaN(date.valueOf()) ? 0 : Math.max(0, date.valueOf() - Date.now());
        const deadline = new Date(Date.now() + delayMs);
        if (delayMs && Number.isFinite(deadline.getTime()))
            error.retryAfterAt = deadline.toISOString();
    }
    error.statusCode = response.status;
    return error;
}
async function getBuildId(force = false) {
    const region = currentRegion();
    const buildIdCache = buildIdCaches[region];
    const freshForMs = 5 * 60 * 1000;
    if (!force && buildIdCache.value && Date.now() - buildIdCache.fetchedAt < freshForMs) {
        return buildIdCache.value;
    }
    const home = `${REGIONS[region].origin}/${REGIONS[region].path}`;
    const res = await fetchWithTimeout(home, { headers: HEADERS });
    if (!res.ok)
        throw storeHttpError(res, 'Store homepage');
    const html = await res.text();
    const match = html.match(/"buildId":"([^"]+)"/);
    if (!match)
        throw new Error('Could not discover the UniFi Store Next.js buildId.');
    buildIdCaches[region] = { value: match[1], fetchedAt: Date.now() };
    return match[1];
}
function redirectToPagePath(target, buildId) {
    const parsed = new URL(target, STORE_BASE);
    let pathname = parsed.pathname;
    const prefix = `/_next/data/${buildId}`;
    if (pathname.startsWith(prefix))
        pathname = pathname.slice(prefix.length);
    if (pathname.endsWith('.json'))
        pathname = pathname.slice(0, -5);
    return pathname;
}
async function fetchCategory(buildId, category) {
    const region = currentRegion();
    let pagePath = `/${REGIONS[region].path}/${category}`;
    for (let hop = 0; hop < 4; hop += 1) {
        const dataUrl = `${REGIONS[region].origin}/_next/data/${buildId}${pagePath}.json`;
        const res = await fetchWithTimeout(dataUrl, { headers: HEADERS, redirect: 'manual' });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const target = res.headers.get('location') || res.headers.get('x-nextjs-redirect');
            if (!target)
                throw new Error(`${category}: redirect without target`);
            pagePath = redirectToPagePath(target, buildId);
            continue;
        }
        if (res.status === 404) {
            const err = new Error(`${category}: build or route returned 404`);
            err.code = 'BUILD_OR_ROUTE_404';
            throw err;
        }
        if (!res.ok)
            throw storeHttpError(res, category);
        const payload = await res.json();
        const props = payload.pageProps || {};
        if (props.__N_REDIRECT) {
            pagePath = redirectToPagePath(props.__N_REDIRECT, buildId);
            if (!pagePath.includes('/category/'))
                throw new Error('Store category redirected outside the catalog.');
            continue;
        }
        return monitoring.categoryProducts(props, category);
    }
    throw new Error(`${category}: too many redirects`);
}
function moneyToText(value) {
    if (value == null)
        return null;
    if (typeof value === 'string')
        return value;
    if (typeof value === 'number')
        return `$${value.toFixed(2)}`;
    if (typeof value === 'object') {
        const amount = Number(value.amount || 0);
        if (!amount)
            return null;
        const currency = value.currency || REGIONS[currentRegion()].currency;
        try {
            return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount / 100);
        }
        catch {
            return `${(amount / 100).toFixed(2)} ${currency}`;
        }
    }
    return String(value);
}
function firstPrice(product) {
    for (const variant of product.variants || []) {
        const p = variant.displayPrice ?? variant.price;
        const text = moneyToText(p);
        if (text)
            return text;
    }
    return null;
}
function minIso(values) {
    const dates = values.filter(Boolean).map((x) => new Date(x)).filter((d) => !Number.isNaN(d.valueOf()));
    if (!dates.length)
        return null;
    return new Date(Math.min(...dates.map((d) => d.valueOf()))).toISOString();
}
function maxIso(values) {
    const dates = values.filter(Boolean).map((x) => new Date(x)).filter((d) => !Number.isNaN(d.valueOf()));
    if (!dates.length)
        return null;
    return new Date(Math.max(...dates.map((d) => d.valueOf()))).toISOString();
}
function normalizeImageUrl(value) {
    if (typeof value !== 'string')
        return null;
    const text = value.trim();
    if (!text)
        return null;
    try {
        const url = new URL(text, STORE_BASE);
        const host = url.hostname.toLowerCase();
        const path = url.pathname.toLowerCase();
        if ((host === 'ui.com' || host.endsWith('.ui.com')) && /\.(png|jpe?g|webp|avif)(?:$|\/)/i.test(path))
            return url.href;
    }
    catch { }
    return null;
}
function collectImageCandidates(value, keyHint = '', depth = 0, out = []) {
    if (depth > 5 || value == null)
        return out;
    if (typeof value === 'string') {
        if (/image|img|thumb|media|src|url|poster/i.test(keyHint)) {
            const normalized = normalizeImageUrl(value);
            if (normalized)
                out.push(normalized);
        }
        return out;
    }
    if (Array.isArray(value)) {
        value.slice(0, 24).forEach((item) => collectImageCandidates(item, keyHint, depth + 1, out));
        return out;
    }
    if (typeof value === 'object') {
        Object.entries(value).forEach(([key, item]) => {
            if (/image|img|thumb|media|src|url|poster|gallery|asset/i.test(key) || depth < 2) {
                collectImageCandidates(item, key, depth + 1, out);
            }
        });
    }
    return out;
}
function firstImage(product) {
    const roots = [
        ['thumbnail', product.thumbnail],
        ['thumbnailUrl', product.thumbnailUrl],
        ['image', product.image],
        ['imageUrl', product.imageUrl],
        ['images', product.images],
        ['media', product.media],
        ['gallery', product.gallery],
        ['variants', product.variants],
        ['product', product],
    ];
    const candidates = [];
    for (const [key, value] of roots)
        collectImageCandidates(value, key, 0, candidates);
    const unique = [...new Set(candidates)];
    const score = (url) => {
        let n = 0;
        let hostname = '';
        try {
            hostname = new URL(url).hostname.toLowerCase();
        }
        catch { }
        if (hostname === 'images.svc.ui.com')
            n += 50;
        if (hostname === 'cdn.ecomm.ui.com')
            n += 40;
        if (hostname === 'assets.ecomm.ui.com')
            n += 10;
        if (/\.(png|webp|avif)(?:$|\?)/i.test(url))
            n += 5;
        if (/flag|icon|logo|swatch|badge/i.test(url))
            n -= 100;
        return n;
    };
    unique.sort((a, b) => score(b) - score(a));
    return unique[0] || null;
}
function normalizeProduct(product) {
    const region = currentRegion();
    const variants = Array.isArray(product.variants) ? product.variants : [];
    const statuses = variants.map((v) => v.status).filter(Boolean);
    const inStock = statuses.includes('Available');
    const comingSoon = !inStock && statuses.includes('ComingSoon');
    const status = inStock ? 'Available' : comingSoon ? 'ComingSoon' : (statuses[0] || 'SoldOut');
    const name = product.title || product.name || product.displayName || product.slug;
    const category = CATEGORY_LABELS[product._category] || String(product._category || '').replace('category/', '') || 'Other';
    return {
        slug: product.slug,
        name,
        category,
        imageUrl: firstImage(product),
        price: firstPrice(product),
        status,
        inStock,
        comingSoon,
        restockEtaAt: minIso(variants.map((v) => v.restockEtaAt)),
        soldOutAt: maxIso(variants.map((v) => v.soldOutAt)),
        url: `${REGIONS[region].origin}/${REGIONS[region].path}/products/${product.slug}`,
        region,
        lastSeenAt: isoNow(),
    };
}
function normalizeCatalogEntries(product) {
    const visible = (Array.isArray(product.variants) ? product.variants : []).filter((variant) => variant && variant.isVisibleInStore !== false);
    const parent = normalizeProduct({ ...product, variants: visible });
    const variants = [];
    const seen = new Set();
    for (const variant of Array.isArray(product.variants) ? product.variants : []) {
        if (!variant || variant.isVisibleInStore === false)
            continue;
        const id = String(variant.id || variant.slug || variant.sku || '');
        const variantSlug = String(variant.slug || variant.sku || '').toLowerCase();
        if (!id || !variantSlug || !/^[a-z0-9-]+$/i.test(id) || !/^[a-z0-9-]+$/i.test(variantSlug) || typeof variant.status !== 'string' || !variant.status) {
            monitor.partialErrors.push('A catalog variant was missing its identity or status.');
            continue;
        }
        if (seen.has(id)) {
            monitor.partialErrors.push('A catalog product contained duplicate variant identities.');
            continue;
        }
        seen.add(id);
        const sku = String(variant.displaySku || variant.sku || variantSlug).slice(0, 200);
        const title = String(variant.title || sku).slice(0, 200);
        const imageIds = new Set(variant.productMediaItemIds || variant.galleryItemIds || []);
        const gallery = (Array.isArray(product.gallery) ? product.gallery : product.gallery?.items || []).filter((item) => imageIds.has(item.id));
        const status = typeof variant.status === 'string' ? variant.status : 'Unknown';
        variants.push({
            ...parent, slug: `${parent.slug}::${id}`, parentSlug: parent.slug,
            variantId: id, variantSlug, variantTitle: title, sku,
            imageUrl: firstImage({ images: gallery.map((item) => item.data || item) }) || firstImage(variant) || parent.imageUrl,
            name: `${parent.name} · ${title}`, price: firstPrice({ variants: [variant] }),
            status, inStock: status === 'Available', comingSoon: status === 'ComingSoon',
            restockEtaAt: minIso([variant.restockEtaAt]), soldOutAt: maxIso([variant.soldOutAt]),
            url: `${parent.url}?variant=${encodeURIComponent(variantSlug)}`,
        });
    }
    // Parent watches keep their pre-1.1 meaning; exact watches use independent keys.
    parent.variantKeys = variants.map((variant) => variant.slug);
    return [parent, ...variants];
}
async function fetchCatalogWithBuild(buildId) {
    const results = await Promise.allSettled(CATEGORIES.map((category) => fetchCategory(buildId, category)));
    let saw404 = false;
    let retryableResponse = null;
    const raw = [];
    const errors = [];
    results.forEach((result, index) => {
        if (result.status === 'fulfilled')
            raw.push(...result.value);
        else {
            if (result.reason && result.reason.code === 'BUILD_OR_ROUTE_404')
                saw404 = true;
            if (result.reason?.statusCode === 429 || result.reason?.retryAfterAt) {
                if (!retryableResponse || (Date.parse(result.reason.retryAfterAt) || 0) > (Date.parse(retryableResponse.retryAfterAt) || 0))
                    retryableResponse = result.reason;
            }
            errors.push(`${CATEGORIES[index]}: ${result.reason?.message || result.reason}`);
        }
    });
    if (retryableResponse)
        throw retryableResponse;
    if (saw404) {
        const err = new Error('One or more category endpoints returned 404.');
        err.code = 'BUILD_OR_ROUTE_404';
        throw err;
    }
    if (!raw.length)
        throw new Error(`No products fetched. ${errors.join(' | ')}`);
    monitor.partialErrors = errors.slice(0, 8);
    const deduped = new Map();
    raw.forEach((p) => { if (p.slug)
        deduped.set(p.slug, p); });
    return [...deduped.values()].flatMap(normalizeCatalogEntries);
}
async function fetchCatalog() {
    if (MOCK_MODE) {
        if (mockFaults.rateLimitOnceSeconds > 0) {
            const seconds = mockFaults.rateLimitOnceSeconds;
            mockFaults.rateLimitOnceSeconds = 0;
            const error = new Error(`Mock UniFi Store returned HTTP 429; retry after ${seconds} seconds.`);
            error.statusCode = 429;
            error.retryAfterAt = new Date(Date.now() + seconds * 1000).toISOString();
            throw error;
        }
        const omitted = new Set(mockFaults.partialOmitSlugs);
        if (omitted.size)
            monitor.partialErrors = [`Mock partial catalog omitted ${omitted.size} product${omitted.size === 1 ? '' : 's'}.`];
        return mockCatalog().filter((product) => !omitted.has(product.slug));
    }
    let buildId = await getBuildId(false);
    try {
        return await fetchCatalogWithBuild(buildId);
    }
    catch (err) {
        if (err && err.code === 'BUILD_OR_ROUTE_404') {
            buildId = await getBuildId(true);
            return await fetchCatalogWithBuild(buildId);
        }
        throw err;
    }
}
function productDashboardUrl(slug, region = currentRegion()) {
    if (!PUBLIC_BASE_URL || !slug)
        return null;
    try {
        const url = new URL(PUBLIC_BASE_URL);
        url.pathname = `${url.pathname.replace(/\/$/, '')}/`;
        url.search = new URLSearchParams({ region, product: slug }).toString();
        url.hash = 'browse';
        return url.toString();
    }
    catch {
        return null;
    }
}
function eventPriceSnapshot(previous, current) {
    const currentValue = priceValue(current?.price);
    const previousValue = priceValue(previous?.price);
    const difference = currentValue !== null && previousValue !== null ? Math.round((currentValue - previousValue) * 100) / 100 : null;
    const differencePercent = difference !== null && previousValue ? Math.round((difference / previousValue) * 1000) / 10 : null;
    return { currentValue, previousValue, difference, differencePercent };
}
function eventAlertKind(type, previous, current, rule) {
    if (type !== 'price_change')
        return type;
    const prices = eventPriceSnapshot(previous, current);
    const crossedTarget = rule?.targetPrice !== null && rule?.targetPrice !== undefined && prices.currentValue !== null
        && prices.currentValue <= rule.targetPrice && (prices.previousValue === null || prices.previousValue > rule.targetPrice);
    if (crossedTarget)
        return 'target_price';
    if (prices.difference !== null && prices.difference < 0)
        return 'price_drop';
    return 'price_change';
}
function eventTriggerReason(type, alertKind, rule, watchedAtDetection) {
    if (alertKind === 'target_price')
        return `Price reached the configured target of ${rule.targetPrice}.`;
    if (alertKind === 'price_drop')
        return rule?.priceDropOnly ? 'Price-drop-only monitoring detected a lower price.' : 'The price decreased on a watched product.';
    if (type === 'price_change')
        return 'The price changed on a watched product.';
    if (type === 'restock')
        return rule?.immediateRestock ? 'Immediate restock alerts are enabled for this product.' : 'A watched product became available.';
    if (type === 'restock_date')
        return watchedAtDetection ? 'The Store published a restock date for a watched product that previously had no date.' : 'The Store published a restock date for a product that previously had no date.';
    if (type === 'sold_out')
        return 'A watched product became unavailable.';
    if (type === 'status_change')
        return 'The store status changed on a watched product.';
    if (type === 'new_product')
        return 'New-product alerts are enabled for this store region.';
    return watchedAtDetection ? 'A watched product changed on the UniFi Store.' : 'GearBeacon detected a store change.';
}
function createEvent(type, previous, current, watchedAtDetection, confirmation = null) {
    const region = currentRegion();
    const rule = watchedAtDetection ? watchRule(current.slug, region) : { ...DEFAULT_WATCH_RULE };
    const prices = eventPriceSnapshot(previous, current);
    const alertKind = eventAlertKind(type, previous, current, rule);
    const detectedAt = isoNow();
    const previousStateSince = previous?.lastChangedAt || previous?.lastSeenAt || previous?.firstDiscoveredAt || null;
    const previousStateStartedAt = previousStateSince ? new Date(previousStateSince).getTime() : NaN;
    const previousStateDurationSeconds = Number.isFinite(previousStateStartedAt)
        ? Math.max(0, Math.round((new Date(detectedAt).getTime() - previousStateStartedAt) / 1000))
        : null;
    const event = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        type,
        slug: current.slug,
        parentSlug: current.parentSlug || null,
        variantId: current.variantId || null,
        variantTitle: current.variantTitle || null,
        sku: current.sku || current.slug,
        name: current.name,
        category: current.category,
        imageUrl: current.imageUrl || null,
        price: current.price,
        priceValue: prices.currentValue,
        previousPrice: previous?.price || null,
        previousPriceValue: prices.previousValue,
        priceDifference: prices.difference,
        priceDifferencePercent: prices.differencePercent,
        previousStatus: previous?.status || null,
        status: current.status,
        inStock: current.inStock,
        restockEtaAt: current.restockEtaAt || null,
        previousRestockEtaAt: previous?.restockEtaAt || null,
        watchedAtDetection,
        alertKind,
        triggerReason: eventTriggerReason(type, alertKind, rule, watchedAtDetection),
        targetPrice: rule.targetPrice,
        immediateRestock: rule.immediateRestock,
        url: current.url,
        dashboardUrl: productDashboardUrl(current.slug, region),
        notificationTimeZone: NOTIFICATION_TIME_ZONE,
        previousStateSince,
        previousStateDurationSeconds,
        confirmation: confirmation || { policy: 'single-valid-observation', observations: 1, required: 1, firstObservedAt: detectedAt, confirmedAt: detectedAt },
        region,
        detectedAt,
    };
    const decision = notificationDecision(event);
    if (!decision.allowed)
        event.serverAlert = { recordedAt: detectedAt, state: 'muted', reason: decision.reason };
    return event;
}
async function fetchNotification(url, options = {}, timeoutMs = 10000) {
    return notificationFetch(url, options, timeoutMs, {
        allowedUrls: [NTFY_BASE_URL, DISCORD_WEBHOOK_URL, GENERIC_WEBHOOK_URL, GOTIFY_BASE_URL],
        privateHosts: normalizePrivateHosts(getSetting('notification_private_hosts', process.env.GEARBEACON_NOTIFICATION_PRIVATE_HOSTS || '')),
    });
}
async function postJson(url, body, headers = {}) {
    const res = await fetchNotification(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
    }, 10000);
    const text = await res.text();
    const parsed = safeJsonParse(text, null);
    if (!res.ok)
        throw new Error(`HTTP ${res.status}${parsed?.errors?.[0]?.message ? `: ${parsed.errors[0].message}` : ''}`);
    return { res, data: parsed, text };
}
function notificationCopy(event) {
    const copy = originalNotificationCopy(event);
    if (event.deliveryContext)
        return { ...copy, title: `Delayed alert: ${event.name}`, body: `${copy.body.replace(' · detected now', '')}\n${event.deliveryContext.message}` };
    return copy;
}
function digestNotificationBody(event, region) {
    const lines = [];
    for (const item of event.events || []) {
        const line = `${item.name}: ${item.type === 'restock_date' ? `restock expected ${formatRestockDate(item.restockEtaAt)}` : item.status || item.type}${item.deliveryContext ? ` (${item.deliveryContext.message})` : ''}`;
        if (lines.length >= 8 || lines.join(' · ').length + line.length > 1500)
            break;
        lines.push(line);
    }
    const remaining = (event.events?.length || 0) - lines.length;
    return `${lines.join(' · ')}${remaining ? ` · ${remaining} more updates in GearBeacon` : ''} · ${region}`;
}
function formatRestockDate(value) {
    const date = new Date(value || '');
    return Number.isNaN(date.valueOf()) ? 'date unavailable' : new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' }).format(date);
}
function originalNotificationCopy(event) {
    const regionKey = event.region || currentRegion();
    const region = REGIONS[regionKey]?.label || String(regionKey).toUpperCase();
    if (event.type === 'collection_ready')
        return { title: `${event.name} is ready`, body: `${event.detail} · ${region}`, ntfyTags: 'white_check_mark,package' };
    if (event.type === 'digest')
        return {
            title: `${event.events?.length || 0} GearBeacon stock updates`,
            body: digestNotificationBody(event, region),
            ntfyTags: 'package,bell',
        };
    if (event.type === 'sold_out')
        return {
            title: `${event.name} sold out`,
            body: `${event.price ? `${event.price} · ` : ''}${region}`,
            ntfyTags: 'package,x',
        };
    if (event.type === 'restock_date')
        return {
            title: `${event.name} has a restock date`,
            body: `Restock expected ${formatRestockDate(event.restockEtaAt)} · ${region}`,
            ntfyTags: 'calendar,package',
        };
    if (event.type === 'price_change')
        return {
            title: `${event.name} price changed`,
            body: `${event.previousPrice || 'Previous price'} → ${event.price || 'new price'} · ${region}`,
            ntfyTags: 'moneybag,package',
        };
    if (event.type === 'status_change')
        return {
            title: `${event.name} status changed`,
            body: `${event.previousStatus || 'Unknown'} → ${event.status || 'Unknown'} · ${region}`,
            ntfyTags: 'package',
        };
    if (event.type === 'new_product')
        return {
            title: `New UniFi product: ${event.name}`,
            body: `${event.price ? `${event.price} · ` : ''}${region}`,
            ntfyTags: 'new,package',
        };
    if (event.type === 'test')
        return {
            title: 'GearBeacon test notification',
            body: `Notifications are working · ${region}`,
            ntfyTags: 'white_check_mark,package',
        };
    if (event.type === 'operational')
        return {
            title: `GearBeacon needs attention: ${event.name}`,
            body: `${event.detail || 'Open Operations for details.'} · ${region}`,
            ntfyTags: 'warning,gear',
        };
    return {
        title: `🚨 ${event.name} is back in stock`,
        body: `${event.price ? `${event.price} · ` : ''}${region} · detected now`,
        ntfyTags: 'rotating_light,package',
    };
}
function notificationDecision(event, prefs = notificationPreferences(), ruleOverride = null) {
    if (event.type === 'test' || event.type === 'operational')
        return { allowed: true, reason: 'immediate', rule: { ...DEFAULT_WATCH_RULE } };
    if (event.type === 'collection_ready') {
        const enabled = collectionAlertActive(event.collectionId, event.region || currentRegion());
        return { allowed: enabled, reason: enabled ? 'collection-ready' : 'collection-disabled', rule: { ...DEFAULT_WATCH_RULE } };
    }
    const rule = ruleOverride || (event.watchedAtDetection ? watchRule(event.slug, event.region || currentRegion()) : { ...DEFAULT_WATCH_RULE });
    if (event.watchedAtDetection && rule.purchasedAt)
        return { allowed: false, reason: 'purchased', rule };
    const suppressors = event.slug ? collectionAlertSuppressors(event.slug, event.region || currentRegion()) : [];
    if (suppressors.length)
        return { allowed: false, reason: 'collection-only', rule, collections: suppressors };
    if (prefs.allActivity) {
        return { allowed: true, reason: 'all-activity-enabled', rule };
    }
    // Variant baseline discovery is recorded in history, not broadcast as a new product.
    if (event.type === 'new_product' && event.variantId)
        return { allowed: false, reason: 'variant-baseline', rule };
    if (event.type === 'new_product')
        return { allowed: Boolean(prefs.newProduct), reason: prefs.newProduct ? 'enabled' : 'disabled', rule: { ...DEFAULT_WATCH_RULE } };
    if (!event.watchedAtDetection)
        return { allowed: false, reason: 'not-watched', rule: { ...DEFAULT_WATCH_RULE } };
    if (rulePaused(rule))
        return { allowed: false, reason: 'paused', rule };
    if (rule.availableUnderTarget && ['restock', 'price_change'].includes(event.type)) {
        if (event.conditionSuppressed)
            return { allowed: false, reason: event.conditionSuppressionReason || 'condition-already-matched', rule };
        const current = priceValue(event.price);
        const previous = priceValue(event.previousPrice);
        const qualifies = event.inStock === true && current !== null && current <= rule.targetPrice;
        const entering = event.type === 'restock' || previous === null || previous > rule.targetPrice || event.conditionEntered;
        return { allowed: qualifies && entering, reason: qualifies && entering ? 'available-at-target' : 'condition-not-met', rule };
    }
    const preferenceKey = ({ restock: 'restock', restock_date: 'restockDate', sold_out: 'soldOut', price_change: 'priceChange', status_change: 'statusChange' })[event.type];
    if (!preferenceKey)
        return { allowed: false, reason: 'unsupported-event', rule };
    let enabled = rule[preferenceKey] === null ? Boolean(prefs[preferenceKey]) : Boolean(rule[preferenceKey]);
    if (event.type === 'price_change') {
        const current = priceValue(event.price);
        const previous = priceValue(event.previousPrice);
        const dropped = current !== null && previous !== null && current < previous;
        const crossedTarget = rule.targetPrice !== null && current !== null && current <= rule.targetPrice && (previous === null || previous > rule.targetPrice);
        if (rule.targetPrice !== null)
            enabled = crossedTarget;
        else if (rule.priceDropOnly)
            enabled = enabled && dropped;
    }
    return { allowed: enabled, reason: enabled ? 'enabled' : 'disabled', rule };
}
function shouldNotifyEvent(event, prefs = notificationPreferences()) {
    return notificationDecision(event, prefs).allowed;
}
function alertConfiguration(product = null, collection = null) {
    const region = currentRegion();
    const rule = product ? watchRule(product.slug, region) : { ...DEFAULT_WATCH_RULE };
    const policy = normalizeAlertDelivery(collection || rule);
    const channels = deliveryChannels(policy);
    const prefs = notificationPreferences();
    const reasons = [];
    let state = 'active', label = '', events = [];
    if (collection) {
        events = ['collection_ready'];
        if (collection.archived) {
            state = 'off';
            label = 'Archived · collection alerts off';
        }
        else if (!collection.notifyReady) {
            state = 'off';
            label = 'Collection readiness alerts off';
        }
        else if (!collection.readiness?.remaining) {
            state = 'waiting';
            label = 'No remaining items to alert for';
        }
        else
            label = 'Collection readiness alerts enabled';
        reasons.push('Alerts once when every remaining item becomes available at or below its shared target, if set. Enabling alerts or editing conditions establishes a baseline; it does not send an immediate catch-up alert.');
        if (collection.budgetRequired)
            reasons.push(`The project must also be within budget. ${collection.readiness?.budget?.reason || 'Waiting for confirmed costs.'}`);
        reasons.push(collection.alertsOnly && collection.notifyReady && !collection.archived ? 'This collection suppresses individual member alerts while active. Saved item rules are retained.' : 'Individual item rules apply unless another active collection suppresses them.');
        reasons.push('Pausing an individual item does not pause collection readiness alerts.');
    }
    else {
        const suppressors = collectionAlertSuppressors(product.slug, region);
        if (rule.purchasedAt) {
            state = 'off';
            label = 'Purchased · alerts stopped';
        }
        else if (suppressors.length) {
            state = 'suppressed';
            label = `Individual alerts suppressed by ${suppressors.map(value => value.name).join(', ')}`;
            reasons.push('An active collection uses Collection alerts only. This also overrides All activity and immediate restocks; your saved item rules are retained.');
        }
        else if (prefs.allActivity) {
            label = 'All activity alerts enabled';
            events = ['restock', 'restock_date', 'sold_out', 'price_change', 'status_change'];
            reasons.push('All activity overrides event choices, targets, and individual pauses. Purchased watches and collection-only suppression still stop item alerts.');
        }
        else if (rulePaused(rule)) {
            state = 'off';
            label = !rule.enabled ? 'Individual alerts disabled' : rule.pausedUntil === 'indefinite' ? 'Alerts paused until resumed' : `Alerts paused until ${rule.pausedUntil}`;
        }
        else {
            const enabled = key => rule[key] === null ? Boolean(prefs[key]) : Boolean(rule[key]);
            if (rule.availableUnderTarget) {
                events.push('restock', 'price_change');
                label = `Available-at-target alerts enabled · ${rule.targetPrice.toFixed(2)} ${REGIONS[region].currency}`;
                reasons.push('The same variant must be available and meet the target. One alert per qualifying period; fresh confirmed observations rearm the rule.');
            }
            else {
                if (enabled('restock'))
                    events.push('restock');
                if (rule.targetPrice !== null || enabled('priceChange'))
                    events.push('price_change');
                if (rule.targetPrice !== null)
                    reasons.push(`Price alerts require crossing the ${rule.targetPrice.toFixed(2)} ${REGIONS[region].currency} target. Restock alerts do not require that target unless available-at-target is enabled.`);
                else if (rule.priceDropOnly)
                    reasons.push('Price-change alerts are limited to decreases.');
            }
            if (enabled('soldOut'))
                events.push('sold_out');
            if (enabled('restockDate'))
                events.push('restock_date');
            if (enabled('statusChange'))
                events.push('status_change');
            if (!events.length) {
                state = 'off';
                label = 'Individual event alerts off';
            }
            else if (!label)
                label = events.length === 1 && events[0] === 'restock' ? 'Restock alerts enabled' : 'Individual alerts enabled';
            reasons.push('Unset event choices inherit Settings > Notifications.');
        }
    }
    reasons.push(policy.channels === null ? 'Delivery uses all enabled, configured server channels.' : `Selected server channels: ${policy.channels.join(', ') || 'none'}. Disabled or unconfigured channels cannot deliver. Adding a channel does not resend earlier events.`);
    if (policy.maxAlertAgeMinutes !== null)
        reasons.push(`Restock, restock-date, price-opportunity, and collection-ready alerts expire after ${policy.maxAlertAgeMinutes} minutes from detection. Activity history is retained.`);
    if (state === 'active' && !channels.length) {
        state = 'no-channel';
        reasons.unshift(label + '.');
        label = 'No server notification channel selected or enabled';
    }
    if (!channels.length)
        reasons.push('Select a configured channel for this alert or use defaults. Configure channels in Settings > Notifications. Browser popups use separate browser permissions.');
    reasons.push('This describes saved rules, not a promise of stock or a queued notification. Actual jobs are shown separately.');
    return { state, label, channels, selectedChannels: policy.channels, maxAlertAgeMinutes: policy.maxAlertAgeMinutes, events, reasons, pausedUntil: rule.pausedUntil, immediateRestock: rule.immediateRestock, timeZone: NOTIFICATION_TIME_ZONE };
}
function alertExplanation(product = null, collection = null) {
    const configuration = alertConfiguration(product, collection);
    const region = currentRegion();
    const identity = collection ? collection.id : product.slug;
    const expression = collection ? "json_extract(payload_json,'$.collectionId')" : "json_extract(payload_json,'$.slug')";
    const delivery = db.prepare(`SELECT event_id AS eventId,channel,status,attempts,next_attempt_at AS deliverAt,(SELECT data_json FROM events WHERE id=notification_queue.event_id) AS event_json FROM notification_queue WHERE region=? AND ${expression}=? AND status IN ('pending','processing','failed') ORDER BY id DESC LIMIT 20`).all(region, identity)
        .map(({ event_json, ...row }) => ({ ...row, mode: safeJsonParse(event_json, {})?.serverAlert?.mode || null }));
    const plans = configuration.state === 'active' ? configuration.events.map(type => ({ type, ...deliveryPlan({ type, region, slug: product?.slug }, product ? watchRule(product.slug) : DEFAULT_WATCH_RULE) })) : [];
    const cooldowns = db.prepare('SELECT event_type AS type,last_notified_at AS notifiedAt FROM notification_cooldowns WHERE region=? AND slug=?').all(region, collection ? `collection:${identity}` : identity)
        .map(row => ({ type: row.type, until: new Date(new Date(row.notifiedAt).getTime() + NOTIFICATION_COOLDOWN_MINUTES * 60000).toISOString() })).filter(row => new Date(row.until).getTime() > Date.now());
    return { configuration, delivery, deliveryLimit: 20, plans, cooldowns, name: collection?.name || product.name };
}
function logNotification(eventId, channel, status, detail = null) {
    try {
        db.prepare('INSERT INTO notification_log(event_id,channel,status,detail,created_at) VALUES(?,?,?,?,?)')
            .run(eventId || null, channel, status, detail ? String(detail).slice(0, 1000) : null, isoNow());
        db.prepare('DELETE FROM notification_log WHERE id NOT IN (SELECT id FROM notification_log ORDER BY id DESC LIMIT 2000)').run();
    }
    catch (err) {
        console.error('[alert-log]', err?.message || err);
    }
}
async function sendNtfy(event) {
    if (!NTFY_TOPIC)
        return null;
    const url = `${NTFY_BASE_URL}/${encodeURIComponent(NTFY_TOPIC)}`;
    const copy = notificationCopy(event);
    const res = await fetchNotification(url, {
        method: 'POST',
        headers: {
            Title: copy.title,
            Priority: event.type === 'restock' ? '5' : '3',
            Tags: copy.ntfyTags,
            ...(event.url || event.dashboardUrl ? { Click: event.url || event.dashboardUrl } : {}),
            ...(NTFY_TOKEN ? { Authorization: `Bearer ${NTFY_TOKEN}` } : {}),
            'Content-Type': 'text/plain; charset=utf-8',
        },
        body: copy.body,
    }, 10000);
    if (!res.ok)
        throw new Error(`ntfy HTTP ${res.status}`);
    return true;
}
async function sendDiscord(event) {
    if (!DISCORD_WEBHOOK_URL)
        return null;
    const copy = notificationCopy(event);
    const suffix = event.url || event.dashboardUrl ? `\n${event.url || event.dashboardUrl}` : '';
    await postJson(DISCORD_WEBHOOK_URL, { content: `**GearBeacon:** ${copy.title}\n${copy.body}${suffix}` });
    return true;
}
async function sendGenericWebhook(event) {
    if (!GENERIC_WEBHOOK_URL)
        return null;
    const copy = notificationCopy(event);
    const payload = {
        source: 'GearBeacon',
        version: APP_VERSION,
        title: copy.title,
        message: copy.body,
        event,
        sentAt: isoNow(),
    };
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers = {
        'Content-Type': 'application/json',
        ...(GENERIC_WEBHOOK_TOKEN ? { Authorization: `Bearer ${GENERIC_WEBHOOK_TOKEN}` } : {}),
        ...(GENERIC_WEBHOOK_HMAC_SECRET ? {
            'X-GearBeacon-Timestamp': timestamp,
            'X-GearBeacon-Signature': `sha256=${crypto.createHmac('sha256', GENERIC_WEBHOOK_HMAC_SECRET).update(`${timestamp}.${body}`).digest('hex')}`,
        } : {}),
    };
    const response = await fetchNotification(GENERIC_WEBHOOK_URL, { method: 'POST', headers, body }, 10000);
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    return true;
}
async function sendGotify(event) {
    if (!GOTIFY_BASE_URL || !GOTIFY_TOKEN)
        return null;
    const copy = notificationCopy(event);
    const url = `${GOTIFY_BASE_URL}/message?token=${encodeURIComponent(GOTIFY_TOKEN)}`;
    await postJson(url, {
        title: copy.title,
        message: `${copy.body}${event.url || event.dashboardUrl ? `\n${event.url || event.dashboardUrl}` : ''}`,
        priority: event.type === 'restock' ? 10 : 5,
        extras: event.url || event.dashboardUrl ? { 'client::display': { contentType: 'text/markdown' }, 'client::notification': { click: { url: event.url || event.dashboardUrl } } } : undefined,
    });
    return true;
}
function smtpConfigured() {
    return Boolean(SMTP_HOST && SMTP_FROM && SMTP_TO.length);
}
function emailRenderOptions(overrides = {}) {
    return {
        detailLevel: EMAIL_DETAIL_LEVEL,
        embedImages: EMAIL_EMBED_IMAGES,
        explainReason: EMAIL_EXPLAIN_REASON,
        priceCalculations: EMAIL_PRICE_CALCULATIONS,
        digestMaxItems: EMAIL_DIGEST_MAX_ITEMS,
        subjectPrefix: EMAIL_SUBJECT_PREFIX,
        theme: EMAIL_THEME,
        timeZone: NOTIFICATION_TIME_ZONE,
        regions: REGIONS,
        ...overrides,
    };
}
function smtpAddress(value) {
    const match = String(value || '').match(/<([^<>\r\n]+)>\s*$/);
    const address = (match ? match[1] : String(value || '')).trim();
    if (!address || /[\r\n<>]/.test(address))
        throw new Error('Invalid SMTP address configuration.');
    return address;
}
function smtpReader(socket) {
    let buffer = '';
    const lines = [];
    const waiters = [];
    let failure = null;
    const settle = () => {
        while (lines.length && waiters.length)
            waiters.shift().resolve(lines.shift());
        if (failure)
            while (waiters.length)
                waiters.shift().reject(failure);
    };
    const onData = (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            lines.push(buffer.slice(0, index + 1).replace(/\r?\n$/, ''));
            buffer = buffer.slice(index + 1);
        }
        settle();
    };
    const onError = (err) => { failure = err; settle(); };
    const onClose = () => { if (!failure)
        failure = new Error('SMTP connection closed unexpectedly.'); settle(); };
    socket.setEncoding('utf8');
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    return {
        readLine: () => lines.length ? Promise.resolve(lines.shift()) : failure ? Promise.reject(failure) : new Promise((resolve, reject) => waiters.push({ resolve, reject })),
        detach: () => { socket.off('data', onData); socket.off('error', onError); socket.off('close', onClose); },
    };
}
async function smtpResponse(reader, expectedCodes) {
    const lines = [];
    while (true) {
        const line = await reader.readLine();
        lines.push(line);
        if (/^\d{3} /.test(line))
            break;
        if (!/^\d{3}-/.test(line))
            throw new Error(`Invalid SMTP response: ${line}`);
    }
    const code = Number(lines[lines.length - 1].slice(0, 3));
    if (!expectedCodes.includes(code))
        throw new Error(`SMTP ${code}: ${lines.join(' | ').slice(0, 500)}`);
    return lines;
}
async function connectSmtp() {
    const options = { host: SMTP_HOST, port: SMTP_PORT, servername: SMTP_HOST, rejectUnauthorized: SMTP_REJECT_UNAUTHORIZED };
    // An inactivity timeout installed after connect cannot bound DNS/TCP/TLS setup.
    const establish = (candidate, event) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => candidate.destroy(new Error('SMTP connection timed out.')), 12000);
        const cleanup = () => { clearTimeout(timer); candidate.off(event, ready); candidate.off('error', failed); candidate.off('close', closed); };
        const ready = () => { cleanup(); resolve(); };
        const failed = (err) => { cleanup(); reject(err); };
        const closed = () => failed(new Error('SMTP connection closed unexpectedly.'));
        candidate.once(event, ready);
        candidate.once('error', failed);
        candidate.once('close', closed);
    });
    let socket;
    try {
        if (SMTP_SECURE) {
            socket = tls.connect(options);
            await establish(socket, 'secureConnect');
        }
        else {
            socket = net.connect(options);
            await establish(socket, 'connect');
        }
        socket.setTimeout(12000, () => socket.destroy(new Error('SMTP connection timed out.')));
        let reader = smtpReader(socket);
        await smtpResponse(reader, [220]);
        const command = async (value, codes) => {
            socket.write(`${value}\r\n`);
            return await smtpResponse(reader, codes);
        };
        let ehlo = await command(`EHLO ${os.hostname().replace(/[^a-zA-Z0-9.-]/g, '-') || 'gearbeacon'}`, [250]);
        const offersStartTls = ehlo.some((line) => /STARTTLS/i.test(line));
        if (!SMTP_SECURE && SMTP_STARTTLS && !offersStartTls)
            throw new Error('SMTP server does not offer STARTTLS. Disable STARTTLS only for a trusted local relay.');
        if (!SMTP_SECURE && SMTP_STARTTLS && offersStartTls) {
            await command('STARTTLS', [220]);
            reader.detach();
            socket = tls.connect({ socket, servername: SMTP_HOST, rejectUnauthorized: SMTP_REJECT_UNAUTHORIZED });
            await establish(socket, 'secureConnect');
            socket.setTimeout(12000, () => socket.destroy(new Error('SMTP connection timed out.')));
            reader = smtpReader(socket);
            ehlo = await command(`EHLO ${os.hostname().replace(/[^a-zA-Z0-9.-]/g, '-') || 'gearbeacon'}`, [250]);
        }
        if (SMTP_USER || SMTP_PASSWORD) {
            if (!(socket instanceof tls.TLSSocket) || !socket.encrypted)
                throw new Error('Refusing to send SMTP credentials without TLS.');
            const auth = Buffer.from(`\0${SMTP_USER}\0${SMTP_PASSWORD}`).toString('base64');
            await command(`AUTH PLAIN ${auth}`, [235]);
        }
        return { socket, reader, command };
    }
    catch (err) {
        try {
            socket?.destroy();
        }
        catch { }
        throw err;
    }
}
async function sendSmtp(event) {
    if (!smtpConfigured())
        return null;
    const rendered = await buildMimeEmail(event, emailRenderOptions({
        iconPath: path.join(WEB_DIR, 'assets', 'icon.png'),
        from: SMTP_FROM,
        to: SMTP_TO.join(', '),
        messageIdHost: SMTP_HOST,
    }));
    for (const warning of rendered.warnings)
        writeAppLog('warn', 'email', warning, { eventId: event.id });
    const { socket, reader, command } = await connectSmtp();
    try {
        await command(`MAIL FROM:<${smtpAddress(SMTP_FROM)}>`, [250]);
        for (const recipient of SMTP_TO)
            await command(`RCPT TO:<${smtpAddress(recipient)}>`, [250, 251]);
        await command('DATA', [354]);
        const message = rendered.message.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
        socket.write(`${message}\r\n.\r\n`);
        await smtpResponse(reader, [250]);
        // DATA's final 250 accepted the message. Cleanup failure must not resend it.
        try {
            await command('QUIT', [221]);
        }
        catch { }
    }
    finally {
        socket.end();
    }
    return true;
}
function channelConfigured(channel) {
    if (!CHANNEL_ENABLED[channel])
        return false;
    if (channel === 'ntfy')
        return Boolean(NTFY_TOPIC);
    if (channel === 'discord')
        return Boolean(DISCORD_WEBHOOK_URL);
    if (channel === 'webhook')
        return Boolean(GENERIC_WEBHOOK_URL);
    if (channel === 'gotify')
        return Boolean(GOTIFY_BASE_URL && GOTIFY_TOKEN);
    if (channel === 'email')
        return smtpConfigured();
    return false;
}
async function sendChannel(channel, event) {
    if (!channelConfigured(channel))
        return null;
    if (channel === 'ntfy')
        return await sendNtfy(event);
    if (channel === 'discord')
        return await sendDiscord(event);
    if (channel === 'webhook')
        return await sendGenericWebhook(event);
    if (channel === 'gotify')
        return await sendGotify(event);
    if (channel === 'email')
        return await sendSmtp(event);
    throw new Error(`Unknown notification channel: ${channel}`);
}
async function sendAlert(event, selectedChannel = null) {
    const outcomes = [];
    const channels = selectedChannel ? [selectedChannel] : CHANNEL_NAMES.filter(channelConfigured);
    for (const channel of channels) {
        if (!CHANNEL_NAMES.includes(channel)) {
            outcomes.push({ channel, ok: false, error: 'Unknown notification channel.' });
            continue;
        }
        if (!channelConfigured(channel)) {
            outcomes.push({ channel, ok: false, error: 'Channel is disabled or incomplete.' });
            continue;
        }
        try {
            await sendChannel(channel, event);
            outcomes.push({ channel, ok: true });
            logNotification(event.id, channel, 'sent');
        }
        catch (err) {
            const message = err?.message || String(err);
            outcomes.push({ channel, ok: false, error: message });
            logNotification(event.id, channel, 'failed', message);
            console.error(`[alert:${channel}]`, message);
        }
    }
    if (outcomes.some((item) => item.ok) && monitors[event.region])
        monitors[event.region].lastAlertAt = isoNow();
    return outcomes;
}
function testEvent() {
    const event = {
        id: `test-${Date.now()}`,
        type: 'test',
        slug: null,
        name: 'GearBeacon',
        price: null,
        previousPrice: null,
        previousStatus: null,
        status: 'test',
        inStock: false,
        watchedAtDetection: false,
        url: PUBLIC_BASE_URL || null,
        dashboardUrl: PUBLIC_BASE_URL || null,
        notificationTimeZone: NOTIFICATION_TIME_ZONE,
        alertKind: 'test',
        triggerReason: 'You requested a test from GearBeacon notification settings.',
        region: currentRegion(),
        detectedAt: isoNow(),
    };
    return event;
}
const EMAIL_PREVIEW_TYPES = new Set(['restock', 'restock_date', 'target_price', 'price_drop', 'price_change', 'sold_out', 'status_change', 'new_product', 'digest', 'operational', 'test']);
function previewNotificationEvent(slug, requestedType = 'restock') {
    if (!EMAIL_PREVIEW_TYPES.has(requestedType))
        throw new Error('Unsupported email preview type.');
    if (requestedType === 'test')
        return testEvent();
    if (requestedType === 'operational')
        return {
            id: 'preview-operational', type: 'operational', alertKind: 'operational', code: 'monitor', slug: null,
            name: 'Store monitoring needs attention', detail: 'The UniFi Store could not be checked after several attempts. Open Operations to review the latest diagnostic details.',
            triggerReason: 'Operational alerts are enabled for this GearBeacon installation.', region: currentRegion(), detectedAt: isoNow(),
            notificationTimeZone: NOTIFICATION_TIME_ZONE, watchedAtDetection: false, url: PUBLIC_BASE_URL || null, dashboardUrl: PUBLIC_BASE_URL || null,
        };
    if (requestedType === 'digest') {
        const preferred = slug && state.products[slug] ? [state.products[slug]] : [];
        const products = [...preferred, ...Object.values(state.products).filter((item) => item.slug !== slug)].slice(0, 6);
        const kinds = ['restock', 'target_price', 'price_drop', 'new_product', 'sold_out', 'status_change'];
        const events = products.map((item, index) => previewNotificationEvent(item.slug, kinds[index % kinds.length]));
        if (events[0])
            events.push({ ...events[0], id: 'preview-duplicate' });
        return { id: 'preview-digest', type: 'digest', alertKind: 'digest', events, region: currentRegion(), detectedAt: isoNow(), notificationTimeZone: NOTIFICATION_TIME_ZONE, url: PUBLIC_BASE_URL || null, dashboardUrl: PUBLIC_BASE_URL || null };
    }
    const product = (slug && state.products[slug]) || Object.values(state.products)[0] || null;
    const currentPriceValue = priceValue(product?.price) ?? 199;
    const isAvailable = !['sold_out'].includes(requestedType);
    const underlyingType = ['target_price', 'price_drop'].includes(requestedType) ? 'price_change' : requestedType;
    const previousPriceValue = ['target_price', 'price_drop', 'price_change'].includes(requestedType) ? currentPriceValue + 50 : null;
    const priceDifference = previousPriceValue === null ? null : Math.round((currentPriceValue - previousPriceValue) * 100) / 100;
    const priceDifferencePercent = previousPriceValue ? Math.round((priceDifference / previousPriceValue) * 1000) / 10 : null;
    const targetPrice = requestedType === 'target_price' ? currentPriceValue : null;
    const event = {
        id: 'preview', type: underlyingType, alertKind: requestedType, slug: product?.slug || slug || 'example-product',
        name: product?.name || 'Example UniFi product', category: product?.category || 'WiFi', imageUrl: product?.imageUrl || null,
        price: product?.price || '$199.00', priceValue: currentPriceValue,
        previousPrice: previousPriceValue === null ? null : `$${previousPriceValue.toFixed(2)}`, previousPriceValue, priceDifference, priceDifferencePercent,
        previousStatus: requestedType === 'status_change' ? 'ComingSoon' : requestedType === 'restock' ? 'SoldOut' : null,
        previousRestockEtaAt: null, restockEtaAt: requestedType === 'restock_date' ? new Date(Date.now() + 21 * 86400000).toISOString() : product?.restockEtaAt || null,
        status: requestedType === 'sold_out' ? 'SoldOut' : requestedType === 'status_change' ? 'Available' : product?.status || 'Available',
        inStock: isAvailable, watchedAtDetection: Boolean(product ? state.watchlist.includes(product.slug) : true),
        targetPrice, immediateRestock: requestedType === 'restock',
        triggerReason: eventTriggerReason(underlyingType, requestedType, { targetPrice, priceDropOnly: requestedType === 'price_drop', immediateRestock: requestedType === 'restock' }, true),
        url: product?.url || `${REGIONS[currentRegion()].origin}/${REGIONS[currentRegion()].path}/products/${product?.slug || slug || 'example-product'}`,
        dashboardUrl: productDashboardUrl(product?.slug || slug || 'example-product'), region: currentRegion(), detectedAt: isoNow(), notificationTimeZone: NOTIFICATION_TIME_ZONE,
    };
    return event;
}
async function sendTestNotification(selectedChannel = null) {
    const outcomes = await sendAlert(testEvent(), selectedChannel);
    const configured = CHANNEL_NAMES.filter(channelConfigured).length;
    return { ok: outcomes.some((item) => item.ok), configuredChannels: configured, outcomes };
}
function deliveryPlan(event, rule = event.slug ? watchRule(event.slug, event.region || currentRegion()) : DEFAULT_WATCH_RULE) {
    return planDelivery(new Date(), {
        timeZone: NOTIFICATION_TIME_ZONE,
        digest: DIGEST_ENABLED && !['test', 'operational'].includes(event.type) ? DIGEST_TIME : null,
        quietStart: QUIET_HOURS_ENABLED ? QUIET_HOURS_START : QUIET_HOURS_END,
        quietEnd: QUIET_HOURS_END,
        groupSeconds: NOTIFICATION_GROUP_SECONDS,
    }, event.type === 'restock' && rule.immediateRestock);
}
function cooldownAllows(event, rule) {
    if (!NOTIFICATION_COOLDOWN_MINUTES || (event.type === 'restock' && rule.immediateRestock) || event.type === 'test')
        return true;
    const slug = event.collectionId ? `collection:${event.collectionId}` : event.slug || `operational:${event.code || event.name}`;
    const row = db.prepare('SELECT last_notified_at FROM notification_cooldowns WHERE region=? AND slug=? AND event_type=?').get(event.region || currentRegion(), slug, event.type);
    return !row || Date.now() - new Date(row.last_notified_at).getTime() >= NOTIFICATION_COOLDOWN_MINUTES * 60000;
}
function markCooldown(event) {
    if (event.type === 'test')
        return;
    const slug = event.collectionId ? `collection:${event.collectionId}` : event.slug || `operational:${event.code || event.name}`;
    db.prepare(`INSERT INTO notification_cooldowns(region,slug,event_type,last_notified_at) VALUES(?,?,?,?)
    ON CONFLICT(region,slug,event_type) DO UPDATE SET last_notified_at=excluded.last_notified_at`)
        .run(event.region || currentRegion(), slug, event.type, isoNow());
}
function enqueueAlert(event, options = {}) {
    const decision = notificationDecision(event);
    const rule = decision.rule || DEFAULT_WATCH_RULE;
    const rememberPlan = (serverAlert) => {
        event.serverAlert = { recordedAt: isoNow(), ...serverAlert };
        const stored = state.events.find((item) => item.id === event.id);
        if (stored && stored !== event)
            stored.serverAlert = event.serverAlert;
        if (stored)
            db.prepare('UPDATE events SET data_json=? WHERE id=?').run(JSON.stringify(stored), event.id);
    };
    if (!decision.allowed) {
        rememberPlan({ state: 'muted', reason: decision.reason });
        return 0;
    }
    if (!cooldownAllows(event, rule)) {
        rememberPlan({ state: 'muted', reason: 'cooldown' });
        return 0;
    }
    const excluded = new Set(options.excludeChannels || []);
    const policy = eventAlertDelivery(event);
    const channels = deliveryChannels(policy).filter(channel => !excluded.has(channel));
    const now = isoNow();
    const plan = deliveryPlan(event, rule);
    if (!channels.length) {
        rememberPlan({ state: 'no-channel', reason: 'no-channel', mode: plan.mode, deliverAt: plan.deliverAt, channels: [] });
        return 0;
    }
    const insert = db.prepare(`INSERT INTO notification_queue(event_id,region,channel,payload_json,attempts,max_attempts,next_attempt_at,status,last_error,created_at,updated_at)
    VALUES(?,?,?,?,0,?,?,'pending',NULL,?,?) ON CONFLICT(event_id,channel) DO NOTHING`);
    for (const channel of channels)
        insert.run(event.id, event.region || currentRegion(), channel, JSON.stringify({ ...event, deliveryPolicy: policy, allActivityRoute: decision.reason === 'all-activity-enabled' }), NOTIFICATION_MAX_ATTEMPTS, plan.deliverAt, now, now);
    if (channels.length) {
        rememberPlan({ state: 'queued', reason: 'enabled', mode: plan.mode, deliverAt: plan.deliverAt, channels });
        markCooldown(event);
        writeAppLog('info', 'notifications', `Queued ${channels.length} notification delivery job(s).`, { eventId: event.id, region: event.region, channels, delivery: plan });
    }
    return channels.length;
}
function enqueueOperationalAlert(code, name, detail, region = currentRegion(), options = {}) {
    const preference = ({ monitor: 'monitorFailures', notifications: 'notificationFailures', backup: 'backupFailures', disk: 'lowDiskSpace' })[code];
    if (preference && !OPERATIONAL_ALERTS[preference])
        return 0;
    return enqueueAlert({ id: `operational-${code}-${region}-${Date.now()}`, type: 'operational', alertKind: 'operational', code, slug: null, name, detail, triggerReason: 'Operational alerts are enabled for this GearBeacon installation.', notificationTimeZone: NOTIFICATION_TIME_ZONE, region, detectedAt: isoNow(), watchedAtDetection: false, url: PUBLIC_BASE_URL || null, dashboardUrl: PUBLIC_BASE_URL || null }, options);
}
function notificationQueueSummary() {
    const rows = db.prepare('SELECT status,COUNT(*) AS count FROM notification_queue GROUP BY status').all();
    const summary = { pending: 0, processing: 0, sent: 0, failed: 0, cancelled: 0 };
    for (const row of rows)
        summary[row.status] = Number(row.count);
    const recentFailures = db.prepare("SELECT id,event_id,region,channel,attempts,max_attempts,last_error,updated_at FROM notification_queue WHERE status='failed' ORDER BY updated_at DESC LIMIT 20").all();
    const next = db.prepare("SELECT next_attempt_at FROM notification_queue WHERE status='pending' ORDER BY next_attempt_at LIMIT 1").get();
    return { ...summary, recentFailures, nextDeliveryAt: next?.next_attempt_at || null };
}
function eventServerAlertSummary(event, decision, queueRows = [], logRows = []) {
    const displayChannel = (channel) => channel === 'email' ? 'Email' : channel === 'ntfy' ? 'ntfy' : channel === 'discord' ? 'Discord' : channel === 'gotify' ? 'Gotify' : channel === 'webhook' ? 'Webhook' : channel;
    const channels = [...new Set([...queueRows, ...logRows].map((row) => row.channel).filter(Boolean))];
    const channelText = channels.length ? channels.map(displayChannel).join(', ') : '';
    const currentByChannel = new Map();
    for (const row of logRows)
        if (!currentByChannel.has(row.channel))
            currentByChannel.set(row.channel, row);
    for (const row of queueRows)
        currentByChannel.set(row.channel, row);
    const currentRows = [...currentByChannel.values()];
    const statuses = new Set(currentRows.map((row) => row.status));
    const sentChannels = currentRows.filter((row) => row.status === 'sent').map((row) => row.channel);
    const failedChannels = currentRows.filter((row) => row.status === 'failed').map((row) => row.channel);
    if (sentChannels.length && failedChannels.length)
        return { state: 'partial', label: 'Partial', detail: `Sent through ${sentChannels.map(displayChannel).join(', ')}; failed through ${failedChannels.map(displayChannel).join(', ')}.`, channels, mode: event.serverAlert?.mode || null, deliverAt: event.serverAlert?.deliverAt || null };
    if (statuses.has('failed') || (!queueRows.length && failedChannels.length))
        return { state: 'failed', label: 'Failed', detail: `Server delivery failed${channelText ? ` through ${channelText}` : ''}. Open Operations for details.`, channels, mode: event.serverAlert?.mode || null, deliverAt: event.serverAlert?.deliverAt || null };
    if (statuses.has('processing'))
        return { state: 'sending', label: 'Sending', detail: `Sending the server alert${channelText ? ` through ${channelText}` : ''}.`, channels, mode: event.serverAlert?.mode || null, deliverAt: event.serverAlert?.deliverAt || null };
    if (statuses.has('pending')) {
        const attempts = Math.max(0, ...queueRows.map((row) => Number(row.attempts) || 0));
        const mode = event.serverAlert?.mode || null;
        const label = attempts ? 'Retrying' : mode === 'digest' ? 'Digest' : mode === 'after-quiet-hours' ? 'Quiet hours' : 'Queued';
        const next = queueRows.map((row) => row.next_attempt_at).filter(Boolean).sort()[0] || event.serverAlert?.deliverAt || null;
        const explanation = mode === 'digest' ? 'Queued for the daily digest' : mode === 'after-quiet-hours' ? 'Held until quiet hours end' : attempts ? 'Waiting for another delivery attempt' : 'Server alert queued';
        return { state: attempts ? 'retrying' : mode === 'digest' ? 'digest' : mode === 'after-quiet-hours' ? 'quiet' : 'queued', label, detail: `${explanation}${channelText ? ` through ${channelText}` : ''}.`, channels, mode, deliverAt: next };
    }
    if (sentChannels.length || statuses.has('sent'))
        return { state: 'sent', label: sentChannels.length === 1 ? `Sent · ${displayChannel(sentChannels[0])}` : sentChannels.length > 1 ? `Sent · ${sentChannels.length} channels` : 'Sent', detail: `Server alert sent${channelText ? ` through ${channelText}` : ''}.`, channels, mode: event.serverAlert?.mode || null, deliverAt: event.serverAlert?.deliverAt || null };
    if (statuses.has('cancelled')) {
        const expired = currentRows.some(row => (row.last_error || row.detail) === 'Alert expired before delivery.');
        const removed = currentRows.some(row => (row.last_error || row.detail) === 'Channel removed from this alert route.');
        const dismissed = currentRows.some(row => (row.last_error || row.detail) === 'Dismissed by owner after delivery failure.');
        return { state: 'muted', label: expired ? 'Expired' : dismissed ? 'Dismissed' : 'Cancelled', detail: expired ? 'The alert expired before delivery; its original observation remains in Activity.' : dismissed ? 'The failed delivery was dismissed without sending it again; its failed attempt remains in delivery history.' : removed ? 'Pending delivery was cancelled because this channel was removed from the alert route.' : decision.reason === 'purchased' ? 'Pending delivery was cancelled when this watch was marked purchased.' : 'Server delivery was cancelled by a watch or channel change.', channels, mode: event.serverAlert?.mode || null, deliverAt: event.serverAlert?.deliverAt || null };
    }
    const snapshot = event.serverAlert;
    if (snapshot?.state === 'no-channel')
        return { state: 'no-channel', label: 'No channel', detail: 'This event matched your alert rules, but no server notification channel was configured.', channels: [], mode: snapshot.mode || null, deliverAt: snapshot.deliverAt || null };
    const reason = snapshot?.reason || decision.reason;
    if (!decision.allowed || snapshot?.state === 'muted') {
        const reasons = {
            'collection-only': 'Individual alerts are suppressed by an enabled collection-only alert. Saved watch rules are retained.',
            'not-watched': 'The product was not watched when this change was detected.',
            paused: 'Alerts for this product were paused when the change was detected.',
            purchased: 'This watch was marked purchased; its alerts are stopped.',
            'condition-not-met': 'Availability and price did not meet this watch condition.',
            'condition-already-matched': 'This watch already alerted for the current qualifying availability.',
            disabled: 'This event type was disabled by your alert rules.',
            cooldown: 'The alert was suppressed by the configured cooldown.',
            'unsupported-event': 'This event type does not send server alerts.',
            'variant-baseline': 'The initial discovery of an exact variant does not send a new-product alert.',
            'collection-disabled': 'Readiness alerts for this collection are disabled.',
        };
        const labels = { 'not-watched': 'Not watched', paused: 'Alerts paused', purchased: 'Purchased', disabled: 'Rule filtered', cooldown: 'Cooldown', 'collection-only': 'Collection only', 'collection-disabled': 'Collection alerts off', 'condition-not-met': 'Target not met', 'condition-already-matched': 'Already alerted', 'variant-baseline': 'Variant discovered', 'unsupported-event': 'No alert for this type' };
        return { state: 'muted', reason, label: labels[reason] || 'No alert', detail: reasons[reason] || 'No server alert was sent for this event.', channels: [], mode: null, deliverAt: null };
    }
    if (snapshot?.state === 'queued')
        return { state: 'queued', label: 'Alerted', detail: 'A server alert was queued when this change was detected; detailed delivery history is no longer available.', channels: snapshot.channels || [], mode: snapshot.mode || null, deliverAt: snapshot.deliverAt || null };
    return { state: 'no-channel', label: 'No channel', detail: 'No server-side notification delivery was recorded for this event.', channels: [], mode: null, deliverAt: null };
}
function retryDelaySeconds(attempts) {
    return Math.min(30 * 60, 30 * (2 ** Math.max(0, attempts - 1)));
}
function transientDeliveryFailure(message) {
    return /\b(?:fetch failed|network (?:error|connection failed)|notification response was interrupted|aborted|premature close|socket hang up|connection (?:closed|reset|refused|timed out)|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|HTTP (?:429|50[0234])|SMTP (?:4\d\d|connection closed))\b/i.test(String(message || ''));
}
function recoverFailedDeliveriesAfterOutage(region) {
    const since = recoveryWindows[region];
    if (!since)
        return 0;
    const now = isoNow();
    let queued = 0;
    db.exec('SAVEPOINT monitor_recovery');
    try {
        const rows = db.prepare("SELECT id,last_error FROM notification_queue WHERE region=? AND status='failed' AND updated_at>?").all(region, since);
        const update = db.prepare("UPDATE notification_queue SET status='pending',attempts=0,next_attempt_at=?,last_error=NULL,updated_at=? WHERE id=? AND status='failed'");
        for (const row of rows) {
            if (transientDeliveryFailure(row.last_error))
                queued += Number(update.run(now, now, row.id).changes || 0);
        }
        setMeta(recoveryWindowKey(region), '');
        db.exec('RELEASE monitor_recovery');
    }
    catch (err) {
        db.exec('ROLLBACK TO monitor_recovery');
        db.exec('RELEASE monitor_recovery');
        throw err;
    }
    recoveryWindows[region] = null;
    if (queued) {
        writeAppLog('info', 'notifications', `Requeued ${queued} failed delivery job(s) after Store connectivity recovered.`);
        processNotificationQueue().catch((err) => writeAppLog('error', 'notifications', 'Recovery queue worker failed.', { error: err?.message || String(err) }));
    }
    return queued;
}
function alertExpired(event, currentPolicy = eventAlertDelivery(event), now = Date.now()) {
    if (!['restock', 'restock_date', 'collection_ready'].includes(event.type) && !['target_price', 'price_drop'].includes(event.alertKind))
        return false;
    const limits = [event.deliveryPolicy?.maxAlertAgeMinutes, currentPolicy.maxAlertAgeMinutes].filter(value => Number.isInteger(value) && value > 0);
    return Boolean(limits.length && now - new Date(event.detectedAt).getTime() >= Math.min(...limits) * 60000);
}
function delayedAlertContext(event, now = Date.now()) {
    const ageSeconds = Math.floor((now - new Date(event.detectedAt).getTime()) / 1000);
    if (!Number.isFinite(ageSeconds) || ageSeconds < 60 || ['test', 'operational'].includes(event.type))
        return event;
    const region = event.region || currentRegion();
    const product = states[region]?.products[event.sourceSlug || event.slug];
    let freshness = productFreshness(product, region), status = null, price = null;
    if (event.type === 'collection_ready') {
        const collection = watchCollections(region).find(item => item.id === event.collectionId);
        if (collection) {
            const ready = collection.readiness;
            freshness = { state: coverageFresh(region) && !ready.unknown && !(collection.budgetRequired && ready.budget.state === 'unknown') ? 'confirmed' : 'unknown', checkedAt: ready.checkedAt };
            status = collection.archived ? 'Archived' : ready.ready ? 'Ready' : ready.unknown ? 'Unknown' : 'Not ready';
        }
    }
    else if (product) {
        status = product.unlisted ? 'Unlisted' : product.inStock ? 'In stock' : product.comingSoon ? 'Coming soon' : 'Sold out';
        price = product.price || null;
    }
    const timeZone = event.notificationTimeZone || NOTIFICATION_TIME_ZONE;
    const format = value => new Date(value).toLocaleString('en-US', { timeZone, timeZoneName: 'short' });
    const current = freshness.state === 'confirmed' && status ? `Latest confirmed status: ${status}${price ? `; ${price}` : ''} (checked ${format(freshness.checkedAt)}).`
        : `Current status is unconfirmed${freshness.state === 'pending' ? ': a change is awaiting confirmation' : ': waiting for a complete, recent check'}.${status ? ` Last known status: ${status}${price ? `; ${price}` : ''}.` : ''}`;
    const deliveryContext = { asOf: new Date(now).toISOString(), ageSeconds, freshness, status, price, message: `Detected ${format(event.detectedAt)}. ${current}` };
    return { ...event, deliveryContext };
}
let notificationWorkerRunning = false;
async function processNotificationQueue() {
    if (notificationWorkerRunning)
        return;
    notificationWorkerRunning = true;
    try {
        db.prepare("UPDATE notification_queue SET status='pending',updated_at=? WHERE status='processing' AND updated_at<?")
            .run(isoNow(), new Date(Date.now() - 5 * 60 * 1000).toISOString());
        const due = db.prepare("SELECT * FROM notification_queue WHERE status='pending' AND next_attempt_at<=? ORDER BY id LIMIT 50").all(isoNow());
        const groups = new Map();
        for (const row of due) {
            const key = (NOTIFICATION_GROUP_SECONDS > 0 || DIGEST_ENABLED) ? `${row.channel}:${row.region}` : String(row.id);
            if (!groups.has(key))
                groups.set(key, []);
            groups.get(key).push(row);
        }
        for (const pendingRows of groups.values()) {
            const rows = pendingRows.filter((row) => {
                if (db.prepare('SELECT status FROM notification_queue WHERE id=?').get(row.id)?.status !== 'pending')
                    return false;
                const event = safeJsonParse(row.payload_json, {});
                if (watchDeliveryInactive(event, row.region)) {
                    cancelDeliveryJob(row, 'Watch paused, purchased or removed.');
                    return false;
                }
                const policy = eventAlertDelivery(event);
                if (policy.channels !== null && !policy.channels.includes(row.channel)) {
                    cancelDeliveryJob(row, 'Channel removed from this alert route.');
                    return false;
                }
                if (alertExpired(event, policy)) {
                    cancelDeliveryJob(row, 'Alert expired before delivery.');
                    return false;
                }
                if ((event.type === 'collection_ready' && !collectionAlertActive(event.collectionId, row.region)) || (event.slug && !['test', 'operational', 'collection_ready'].includes(event.type) && collectionAlertSuppressors(event.slug, row.region).length)) {
                    db.prepare("UPDATE notification_queue SET status='cancelled',last_error='Alert disabled by collection settings.',updated_at=? WHERE id=?").run(isoNow(), row.id);
                    return false;
                }
                return true;
            });
            if (!rows.length)
                continue;
            const ids = rows.map((row) => row.id);
            const marks = ids.map(() => '?').join(',');
            if (!channelConfigured(rows[0].channel)) {
                db.prepare(`UPDATE notification_queue SET status='cancelled',last_error='Channel disabled or no longer configured.',updated_at=? WHERE id IN (${marks})`).run(isoNow(), ...ids);
                continue;
            }
            db.prepare(`UPDATE notification_queue SET status='processing',updated_at=? WHERE id IN (${marks})`).run(isoNow(), ...ids);
            const events = rows.map((row) => delayedAlertContext(safeJsonParse(row.payload_json, {})));
            const event = events.length > 1 ? { id: `digest-${rows[0].id}`, type: 'digest', alertKind: 'digest', events, region: rows[0].region, detectedAt: isoNow(), notificationTimeZone: NOTIFICATION_TIME_ZONE, url: PUBLIC_BASE_URL || null, dashboardUrl: PUBLIC_BASE_URL || null } : events[0];
            try {
                await regionContext.run(rows[0].region, () => sendChannel(rows[0].channel, event));
                db.prepare(`UPDATE notification_queue SET status='sent',attempts=attempts+1,last_error=NULL,updated_at=? WHERE id IN (${marks})`).run(isoNow(), ...ids);
                for (const [index, row] of rows.entries())
                    logNotification(row.event_id, row.channel, 'sent', `attempt ${row.attempts + 1}${events.length > 1 ? `; grouped ${events.length}` : ''}${events[index].deliveryContext ? `; delayed alert context: ${events[index].deliveryContext.message}` : ''}`);
                if (monitors[rows[0].region])
                    monitors[rows[0].region].lastAlertAt = isoNow();
            }
            catch (err) {
                const message = String(err?.message || err).slice(0, 1000);
                let terminalFailure = false;
                for (const row of rows) {
                    // A restore or watch edit may have cancelled this job during network I/O.
                    if (db.prepare('SELECT status FROM notification_queue WHERE id=?').get(row.id)?.status !== 'processing')
                        continue;
                    const pendingEvent = safeJsonParse(row.payload_json, {});
                    if (watchDeliveryInactive(pendingEvent, row.region)) {
                        cancelDeliveryJob(row, 'Watch paused, purchased or removed.');
                        continue;
                    }
                    if ((pendingEvent.type === 'collection_ready' && !collectionAlertActive(pendingEvent.collectionId, row.region)) || (pendingEvent.slug && !['test', 'operational', 'collection_ready'].includes(pendingEvent.type) && collectionAlertSuppressors(pendingEvent.slug, row.region).length)) {
                        db.prepare("UPDATE notification_queue SET status='cancelled',updated_at=? WHERE id=?").run(isoNow(), row.id);
                        continue;
                    }
                    const attempts = Number(row.attempts) + 1;
                    const failed = attempts >= Number(row.max_attempts);
                    terminalFailure ||= failed;
                    db.prepare('UPDATE notification_queue SET status=?,attempts=?,next_attempt_at=?,last_error=?,updated_at=? WHERE id=?')
                        .run(failed ? 'failed' : 'pending', attempts, new Date(Date.now() + retryDelaySeconds(attempts) * 1000).toISOString(), message, isoNow(), row.id);
                    logNotification(row.event_id, row.channel, failed ? 'failed' : 'retrying', `${message}; attempt ${attempts}/${row.max_attempts}`);
                }
                writeAppLog('warn', 'notifications', `Notification delivery failed for ${rows[0].channel}.`, { error: message, jobs: ids });
                if (terminalFailure)
                    enqueueOperationalAlert('notifications', 'Notification delivery failed', `${rows[0].channel} exhausted its retry limit.`, rows[0].region, { excludeChannels: [rows[0].channel] });
            }
        }
        db.prepare("DELETE FROM notification_queue WHERE status='sent' AND updated_at<?").run(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
    }
    finally {
        notificationWorkerRunning = false;
    }
}
let notificationWorkerTimer = null;
function scheduleNotificationWorker() {
    if (notificationWorkerTimer)
        clearInterval(notificationWorkerTimer);
    notificationWorkerTimer = setInterval(() => processNotificationQueue().catch((err) => writeAppLog('error', 'notifications', 'Queue worker failed.', { error: err?.message || String(err) })), 10000);
    notificationWorkerTimer.unref();
    processNotificationQueue().catch(() => { });
}
function recordEvent(event) {
    db.prepare(`INSERT INTO events(id,region,detected_at,data_json,type,slug,name,alert_kind) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json,type=excluded.type,slug=excluded.slug,name=excluded.name,alert_kind=excluded.alert_kind`)
        .run(event.id, event.region || currentRegion(), event.detectedAt || isoNow(), JSON.stringify(event), event.type || null, event.slug || null, event.name || null, event.alertKind || event.type || null);
    state.events.push(event);
    if (state.events.length > 1000)
        state.events = state.events.slice(-1000);
    pruneEvents();
}
function pruneEvents() {
    if (!EVENT_RETENTION_DAYS)
        return;
    const cutoff = new Date(Date.now() - EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM events WHERE detected_at<?').run(cutoff);
}
function clearPendingTransition(slug, kind, region = currentRegion()) {
    db.prepare('DELETE FROM pending_transitions WHERE region=? AND slug=? AND kind=?').run(region, slug, kind);
}
function clearPendingTransitions(slug, kinds = null, region = currentRegion()) {
    if (!kinds)
        return db.prepare('DELETE FROM pending_transitions WHERE region=? AND slug=?').run(region, slug);
    for (const kind of kinds)
        clearPendingTransition(slug, kind, region);
}
function observePendingTransition(slug, kind, candidate, required = 2, region = currentRegion()) {
    const serialized = JSON.stringify(candidate);
    const existing = db.prepare('SELECT candidate_json,first_seen_at,observations FROM pending_transitions WHERE region=? AND slug=? AND kind=?').get(region, slug, kind);
    const same = existing?.candidate_json === serialized;
    const observations = same ? Number(existing.observations || 0) + 1 : 1;
    const firstObservedAt = same ? existing.first_seen_at : isoNow();
    const lastObservedAt = isoNow();
    db.prepare(`INSERT INTO pending_transitions(region,slug,kind,candidate_json,first_seen_at,last_seen_at,observations) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(region,slug,kind) DO UPDATE SET candidate_json=excluded.candidate_json,first_seen_at=excluded.first_seen_at,last_seen_at=excluded.last_seen_at,observations=excluded.observations`)
        .run(region, slug, kind, serialized, firstObservedAt, lastObservedAt, observations);
    const evidence = { policy: 'consecutive-valid-observations', kind, observations, required, firstObservedAt, confirmedAt: observations >= required ? lastObservedAt : null };
    if (observations >= required)
        clearPendingTransition(slug, kind, region);
    return { confirmed: observations >= required, evidence };
}
function pendingTransitions(region = null, limit = 100) {
    const rows = region
        ? db.prepare('SELECT region,slug,kind,candidate_json,first_seen_at,last_seen_at,observations FROM pending_transitions WHERE region=? ORDER BY last_seen_at DESC LIMIT ?').all(region, limit)
        : db.prepare('SELECT region,slug,kind,candidate_json,first_seen_at,last_seen_at,observations FROM pending_transitions ORDER BY last_seen_at DESC LIMIT ?').all(limit);
    return rows.map((row) => ({ region: row.region, slug: row.slug, kind: row.kind, candidate: safeJsonParse(row.candidate_json, {}), firstObservedAt: row.first_seen_at, lastObservedAt: row.last_seen_at, observations: Number(row.observations) }));
}
// Only consecutive complete checks in this process can establish an interval.
// Restarts, failures, partial catalogs and overdue polling always break coverage.
const coverageSessions = new Map();
function coverageToleranceMs() { return (POLL_SECONDS * 1.5 + 60) * 1000; }
function recordInventoryCoverage(at = isoNow()) {
    const region = currentRegion();
    const previous = coverageSessions.get(region);
    const continuous = previous && new Date(at).getTime() - new Date(previous.at).getTime() <= coverageToleranceMs();
    const pending = new Set(db.prepare('SELECT DISTINCT slug FROM pending_transitions WHERE region=?').all(region).map((row) => row.slug));
    db.exec('SAVEPOINT inventory_coverage');
    try {
        let id;
        if (continuous) {
            id = previous.id;
            db.prepare('UPDATE monitor_coverage SET ended_at=?,checks=checks+1 WHERE id=?').run(at, id);
        }
        else {
            id = Number(db.prepare('INSERT INTO monitor_coverage(region,started_at,ended_at) VALUES(?,?,?)').run(region, at, at).lastInsertRowid);
        }
        const latest = db.prepare('SELECT * FROM inventory_history WHERE region=? AND slug=? ORDER BY ended_at DESC,id DESC LIMIT 1');
        const extend = db.prepare('UPDATE inventory_history SET ended_at=? WHERE id=?');
        const insert = db.prepare('INSERT INTO inventory_history(region,slug,started_at,ended_at,status,in_stock,price_text,price_value,currency) VALUES(?,?,?,?,?,?,?,?,?)');
        for (const product of Object.values(state.products)) {
            // Pending stock or price evidence cannot establish availability at a price.
            if (pending.has(product.slug))
                continue;
            const price = product.unlisted ? null : product.price || null;
            const last = latest.get(region, product.slug);
            if (continuous && last?.ended_at === previous.at && last.status === product.status && Boolean(last.in_stock) === Boolean(product.inStock) && last.price_text === price && last.currency === REGIONS[region].currency) {
                extend.run(at, last.id);
            }
            else
                insert.run(region, product.slug, at, at, product.status, product.inStock ? 1 : 0, price, priceValue(price), REGIONS[region].currency);
        }
        db.exec('RELEASE inventory_coverage');
        coverageSessions.set(region, { id, at });
    }
    catch (err) {
        db.exec('ROLLBACK TO inventory_coverage');
        db.exec('RELEASE inventory_coverage');
        throw err;
    }
}
function productInsights(slug, days = 30, now = Date.now()) {
    const region = currentRegion();
    const product = state.products[slug];
    const since = new Date(now - days * 86400000).toISOString();
    const until = new Date(now).toISOString();
    const historySince = db.prepare('SELECT MIN(started_at) AS at FROM inventory_history WHERE region=? AND slug=?').get(region, slug)?.at || null;
    const rows = db.prepare(`SELECT started_at AS startedAt,ended_at AS endedAt,status,in_stock AS inStock,price_text AS price,price_value AS priceValue,currency
    FROM inventory_history WHERE region=? AND slug=? AND ended_at>=? AND started_at<=? ORDER BY started_at,id`).all(region, slug, since, until);
    const intervals = rows.map((row) => ({ ...row, inStock: Boolean(row.inStock), startedAt: row.startedAt < since ? since : row.startedAt, endedAt: row.endedAt > until ? until : row.endedAt }));
    let cursor = since;
    const timeline = [];
    let observedMs = 0;
    let availableMs = 0;
    for (const interval of intervals) {
        if (interval.startedAt > cursor)
            timeline.push({ startedAt: cursor, endedAt: interval.startedAt, status: 'Unknown', unknown: true });
        const duration = Math.max(0, new Date(interval.endedAt).getTime() - new Date(interval.startedAt).getTime());
        observedMs += duration;
        if (interval.inStock)
            availableMs += duration;
        timeline.push(interval);
        cursor = interval.endedAt;
    }
    if (cursor < until)
        timeline.push({ startedAt: cursor, endedAt: until, status: 'Unknown', unknown: true });
    const exactPriceScope = Boolean(product.variantId) || !Object.values(state.products).some((item) => item.parentSlug === slug);
    const prices = [7, 30, 90].map((period) => {
        const start = new Date(now - period * 86400000).toISOString();
        const values = exactPriceScope ? db.prepare(`SELECT MIN(price_value) AS lowest,MIN(CASE WHEN in_stock=1 THEN price_value END) AS lowestAvailable,COUNT(*) AS samples
      FROM inventory_history WHERE region=? AND slug=? AND currency=? AND ended_at>=? AND started_at<=? AND price_value IS NOT NULL`).get(region, slug, REGIONS[region].currency, start, until) : { lowest: null, lowestAvailable: null, samples: 0 };
        return { days: period, ...values, fullWindow: Boolean(historySince && historySince <= start && HISTORY_RETENTION_DAYS >= period) };
    });
    const restockSince = historySince && historySince > since ? historySince : since;
    const restocks = historySince ? db.prepare("SELECT observed_at AS detectedAt FROM product_observations WHERE region=? AND slug=? AND observed_at>=? AND observed_at<=? AND instr('+' || change_type || '+', '+restock+')>0 ORDER BY observed_at").all(region, slug, restockSince, until) : [];
    const target = watchRule(slug).targetPrice;
    const current = priceValue(product.price);
    return { days, since, until, historySince, currency: REGIONS[region].currency, exactPriceScope, prices, timeline: timeline.slice(-600), timelineTruncated: timeline.length > 600,
        observedSeconds: Math.round(observedMs / 1000), availableSeconds: Math.round(availableMs / 1000), unknownSeconds: Math.max(0, days * 86400 - Math.round(observedMs / 1000)),
        restocks, targetPrice: target, currentPrice: current, targetDifference: exactPriceScope && current !== null && target !== null ? Math.round((current - target) * 100) / 100 : null,
        fullWindow: Boolean(historySince && historySince <= since && HISTORY_RETENTION_DAYS >= days),
        currentConfirmed: !product.unlisted && coverageFresh(region) && !db.prepare('SELECT 1 FROM pending_transitions WHERE region=? AND slug=?').get(region, slug),
    };
}
function coverageFresh(region = currentRegion()) {
    const latest = coverageSessions.get(region);
    return Boolean(latest && Date.now() - new Date(latest.at).getTime() <= coverageToleranceMs());
}
function collectionReadiness(collection, region = currentRegion()) {
    const products = states[region]?.products || {};
    const pending = db.prepare('SELECT slug,kind FROM pending_transitions WHERE region=?').all(region);
    const fresh = coverageFresh(region);
    const items = collection.slugs.map((slug) => {
        const product = Object.hasOwn(products, slug) ? products[slug] : null;
        const rule = watchRule(slug, region);
        const member = collection.items.find((item) => item.slug === slug);
        const item = { slug, name: product?.name || slug, unitPrice: priceValue(product?.price), targetPrice: rule.targetPrice, quantity: member.quantity, purchasedQuantity: member.purchasedQuantity, remainingQuantity: member.quantity - member.purchasedQuantity, state: 'unknown', reason: 'Waiting for a complete store check.' };
        if (member.purchasedQuantity >= member.quantity)
            return { ...item, state: 'purchased', reason: 'Already purchased.' };
        if (!fresh || !product)
            return item;
        const variants = !product.variantId ? Object.values(products).filter((entry) => entry.parentSlug === slug) : [];
        const candidates = variants.length ? variants : [product];
        const uncertain = (entry) => pending.some((row) => row.slug === entry.slug && (row.kind !== 'price' || rule.targetPrice !== null));
        const matching = candidates.filter((entry) => !uncertain(entry) && !entry.unlisted && entry.inStock && (rule.targetPrice === null || (priceValue(entry.price) !== null && priceValue(entry.price) <= rule.targetPrice)))
            .sort((a, b) => (priceValue(a.price) ?? Infinity) - (priceValue(b.price) ?? Infinity) || a.slug.localeCompare(b.slug))[0];
        if (matching)
            return { ...item, state: 'ready', reason: rule.targetPrice === null ? 'Available.' : 'Available at or below target.', matchingSlug: matching.slug, unitPrice: priceValue(matching.price) };
        if (candidates.some((entry) => uncertain(entry) || (entry.inStock && rule.targetPrice !== null && priceValue(entry.price) === null)))
            return { ...item, reason: 'Waiting for confirmed availability or price.' };
        return { ...item, state: 'waiting', reason: candidates.some((entry) => entry.inStock && !entry.unlisted) ? 'Available above target price.' : product.unlisted ? 'Unlisted by the Store.' : 'Not available.' };
    });
    const count = (value) => items.filter((item) => item.state === value).length;
    const purchased = count('purchased');
    const remaining = items.length - purchased;
    const qualifying = count('ready');
    const budget = collectionBudgetCondition(collection, items, region, fresh, pending);
    return { ready: remaining > 0 && qualifying === remaining && (!collection.budgetRequired || budget.state === 'within'), remaining, qualifying, purchased, waiting: count('waiting'), unknown: count('unknown'), items, budget, checkedAt: coverageSessions.get(region)?.at || null,
        confirmedNotReady: remaining === 0 || count('waiting') > 0 || budget.state === 'over' };
}
function collectionBudgetCondition(collection, items, region, fresh, pending) {
    const currency = REGIONS[region].currency;
    const result = { state: 'off', total: null, difference: null, currency, reason: 'Project budget is not an alert condition.' };
    if (!collection.budgetRequired)
        return result;
    const unknown = (reason) => ({ ...result, state: 'unknown', reason });
    if (collection.budget == null)
        return unknown('Set a project budget in Edit collection.');
    let cents = 0;
    for (const item of items) {
        const member = collection.items.find(value => value.slug === item.slug);
        if (member.purchasedQuantity && member.paidTotal === null)
            return unknown('Record the amount paid for purchased units to confirm the project total.');
        cents += Math.round((member.paidTotal || 0) * 100);
        if (!item.remainingQuantity)
            continue;
        if (!fresh || item.state !== 'ready')
            return unknown('Waiting for confirmed availability and prices for all remaining items.');
        const product = states[region]?.products[item.matchingSlug];
        if (!product || priceValue(product.price) === null || pending.some(row => row.slug === product.slug))
            return unknown('Waiting for a confirmed price for each remaining item.');
        // An unknown or pending alternative price must not falsely rearm an over-budget period.
        const alternatives = Object.values(states[region]?.products || {}).filter(value => value.parentSlug === item.slug && value.inStock && !value.unlisted);
        if (alternatives.some(value => priceValue(value.price) === null || pending.some(row => row.slug === value.slug)))
            return unknown('Waiting for confirmed variant prices. Select an exact variant to narrow this condition.');
        cents += Math.round(priceValue(product.price) * 100) * item.remainingQuantity;
    }
    const difference = (Math.round(collection.budget * 100) - cents) / 100;
    return { ...result, state: difference >= 0 ? 'within' : 'over', total: cents / 100, difference,
        reason: difference >= 0 ? `Estimated project total ${(cents / 100).toFixed(2)} ${currency} is within budget.` : `${Math.abs(difference).toFixed(2)} ${currency} over budget.` };
}
function cancelCollectionAlerts(id, region = currentRegion()) {
    db.prepare("UPDATE notification_queue SET status='cancelled',updated_at=? WHERE region=? AND status IN ('pending','failed') AND json_extract(payload_json,'$.collectionId')=?").run(isoNow(), region, id);
}
function reconcileWatchChanges(region = currentRegion(), ids = null) {
    autoBuy.invalidateIneligible(region);
    for (const collection of watchCollections(region)) {
        if (ids && !ids.includes(collection.id))
            continue;
        const result = collection.readiness;
        db.prepare('UPDATE watch_collections SET ready_state=? WHERE region=? AND id=?').run(result.ready ? 1 : result.confirmedNotReady ? 0 : null, region, collection.id);
        cancelCollectionAlerts(collection.id, region);
    }
}
function evaluateCollectionAlerts() {
    for (const collection of watchCollections()) {
        const result = collection.readiness;
        if (!result.ready && !result.confirmedNotReady)
            continue; // Unknown never rearms.
        const previous = db.prepare('SELECT ready_state FROM watch_collections WHERE region=? AND id=?').get(currentRegion(), collection.id)?.ready_state;
        const shouldAlert = !collection.archived && collection.notifyReady && result.ready && previous === 0;
        db.exec('SAVEPOINT collection_readiness');
        const eventsBefore = state.events.slice();
        try {
            db.prepare('UPDATE watch_collections SET ready_state=? WHERE region=? AND id=?').run(result.ready ? 1 : 0, currentRegion(), collection.id);
            if (shouldAlert) {
                const at = isoNow();
                const dashboardUrl = PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL.replace(/\/$/, '')}/?region=${currentRegion()}&collection=${encodeURIComponent(collection.id)}#watchlist` : null;
                const event = { id: crypto.randomUUID(), type: 'collection_ready', alertKind: 'collection_ready', collectionId: collection.id, name: collection.name, slug: null,
                    detail: `All ${result.remaining} remaining items are available and meet their target prices. ${result.purchased} already purchased.${collection.budgetRequired ? ` ${result.budget.reason}` : ''}`, readiness: result,
                    status: 'Ready', region: currentRegion(), detectedAt: at, watchedAtDetection: false, url: null, dashboardUrl, notificationTimeZone: NOTIFICATION_TIME_ZONE,
                    triggerReason: `You enabled notifications when all remaining items in this collection qualify${collection.budgetRequired ? ' and the project is within budget' : ''}.`,
                    confirmation: { policy: 'confirmed-collection-conditions', observations: 1, required: 1, firstObservedAt: at, confirmedAt: at } };
                recordEvent(event);
                enqueueAlert(event);
            }
            db.exec('RELEASE collection_readiness');
        }
        catch (err) {
            db.exec('ROLLBACK TO collection_readiness');
            db.exec('RELEASE collection_readiness');
            state.events = eventsBefore;
            throw err;
        }
    }
}
function recordMonitorCheck(outcome, startedAt, detail = null) {
    if (!tableExists('monitor_checks'))
        return;
    const duration = Math.max(0, Date.now() - startedAt);
    db.prepare(`INSERT INTO monitor_checks(region,checked_at,outcome,catalog_count,duration_ms,detail,partial_errors_json,retry_after_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(currentRegion(), isoNow(), outcome, monitor.productCount || null, duration, detail ? String(detail).slice(0, 2000) : null, JSON.stringify(monitor.partialErrors || []), monitor.retryAfterAt || null);
    db.prepare('DELETE FROM monitor_checks WHERE id NOT IN (SELECT id FROM monitor_checks ORDER BY id DESC LIMIT 2000)').run();
}
function applyCombinedWatchConditions(events, prefs, returnedPrices) {
    if (prefs.allActivity || monitor.partialErrors.length)
        return;
    const stockEvents = events.filter((event) => ['restock', 'price_change'].includes(event.type));
    const pendingPrices = new Set(db.prepare("SELECT slug FROM pending_transitions WHERE region=? AND kind='price'").all(currentRegion()).map(row => row.slug));
    for (const slug of state.watchlist) {
        const rule = watchRule(slug);
        if (!rule.availableUnderTarget)
            continue;
        const product = state.products[slug];
        if (!product)
            continue;
        const variants = !product.variantId ? Object.values(state.products).filter((item) => item.parentSlug === slug) : [];
        const qualifies = (item) => item && !item.unlisted && item.inStock === true && priceValue(item.price) !== null && priceValue(item.price) <= rule.targetPrice;
        const candidates = stockEvents.filter((event) => variants.length ? event.parentSlug === slug && event.slug !== slug : event.slug === slug);
        let candidate = candidates.find(qualifies);
        const prior = db.prepare('SELECT matched FROM watch_condition_state WHERE region=? AND slug=?').get(currentRegion(), slug);
        const matched = Boolean(prior?.matched);
        // The price on a fast restock can be above target for only one poll.
        // Returning to the retained price produces no ordinary price-change event.
        const items = variants.length ? variants : [product];
        const returned = items.find(item => returnedPrices.has(item.slug) && qualifies(item));
        if (!candidate && prior?.matched === 0 && returned && !rulePaused(rule)) {
            const { restock, evidence } = returnedPrices.get(returned.slug);
            if (priceValue(restock.price) > rule.targetPrice) {
                candidate = createEvent('price_change', { ...restock, lastChangedAt: restock.detectedAt }, returned, true, evidence);
                if (!variants.length)
                    events.push(candidate);
            }
        }
        // Rearm only from confirmed values. A fast restock may use the observed
        // price before its separate price-change confirmation arrives.
        // Never enter a condition by combining a new restock with an old price.
        // A pending price also cannot rearm an already matched condition.
        const qualifyingNow = Boolean(candidate) || items.some(item => item.inStock && !item.unlisted && (pendingPrices.has(item.slug) ? matched : qualifies(item)));
        for (const event of stockEvents.filter((item) => item.slug === slug)) {
            event.conditionSuppressed = true;
            event.conditionSuppressionReason = matched ? 'condition-already-matched' : 'condition-not-met';
        }
        if (candidate && !matched && !rulePaused(rule)) {
            let alert = candidate;
            if (variants.length) {
                // An Any variant watch can qualify while the parent's availability is
                // unchanged. Capture the matching variant and its exact Store URL.
                alert = { ...candidate, id: crypto.randomUUID(), slug, sourceSlug: candidate.slug, watchedAtDetection: true, watchScope: 'any-variant', targetPrice: rule.targetPrice, immediateRestock: rule.immediateRestock };
                events.push(alert);
            }
            alert.conditionSuppressed = false;
            alert.conditionEntered = true;
            alert.alertKind = alert.type === 'price_change' ? 'target_price' : alert.type;
            alert.triggerReason = `Available at or below the ${rule.targetPrice} ${REGIONS[currentRegion()].currency} target.`;
            delete alert.serverAlert;
        }
        db.prepare('INSERT INTO watch_condition_state(region,slug,matched) VALUES(?,?,?) ON CONFLICT(region,slug) DO UPDATE SET matched=excluded.matched')
            .run(currentRegion(), slug, qualifyingNow ? 1 : 0);
    }
}
async function checkStore(reason = 'timer') {
    if (monitor.checking)
        return { skipped: true, reason: 'already checking' };
    if (Date.parse(monitor.retryAfterAt) > Date.now()) {
        return { ok: false, skipped: true, retryAfterAt: monitor.retryAfterAt, error: 'Store rate limit active. Wait until ' + monitor.retryAfterAt + ' before checking again.' };
    }
    const startedAt = Date.now();
    let observationSnapshot = null;
    let observationOpen = false;
    monitor.checking = true;
    monitor.lastCheckAt = isoNow();
    monitor.partialErrors = [];
    monitor.retryAfterAt = null;
    monitor.cycle += 1;
    console.log(`[monitor] ${monitor.lastCheckAt} check #${monitor.cycle} (${reason})`);
    try {
        const baseline = states[currentRegion()];
        const catalog = await fetchCatalog();
        if (baseline !== states[currentRegion()])
            return { skipped: true, reason: 'region restored during check' };
        const catalogCount = catalog.filter((product) => !product.variantId).length;
        const knownCount = Object.values(state.products).filter((product) => !product.unlisted && !product.variantId).length;
        if (!MOCK_MODE && knownCount >= 20 && catalogCount < Math.max(10, Math.floor(knownCount * MIN_CATALOG_RATIO))) {
            throw new Error(`Catalog health guard rejected ${catalogCount} products; previous baseline has ${knownCount}. No stock state was changed.`);
        }
        const region = currentRegion();
        observationSnapshot = {
            products: state.products, events: state.events.slice(),
            monitor: { productCount: monitor.productCount, lastSuccessAt: monitor.lastSuccessAt, consecutiveFailures: monitor.consecutiveFailures, catalogHealth: monitor.catalogHealth, pendingChanges: monitor.pendingChanges },
            recoveryWindow: recoveryWindows[region],
        };
        db.exec('SAVEPOINT monitor_observation');
        observationOpen = true;
        const incoming = {};
        const notifications = [];
        const prefs = notificationPreferences();
        const watch = new Set(state.watchlist);
        const hadBaseline = knownCount > 0;
        const detectedEvents = [];
        const returnedPrices = new Map();
        const pendingPriceSlugs = new Set(db.prepare("SELECT slug FROM pending_transitions WHERE region=? AND kind='price'").all(currentRegion()).map(row => row.slug));
        const queueEvent = (event) => { detectedEvents.push(event); };
        // Partial catalogs never advance evidence or replace confirmed values.
        for (const product of monitor.partialErrors.length ? [] : catalog) {
            const previous = state.products[product.slug];
            if (!previous) {
                clearPendingTransitions(product.slug);
                product.firstDiscoveredAt = product.lastSeenAt;
                product.lastChangedAt = product.lastSeenAt;
                product.unlisted = false;
                incoming[product.slug] = product;
                recordProductObservation(product, 'discovered');
                if (hadBaseline && !product.variantId) {
                    const event = createEvent('new_product', null, product, false);
                    queueEvent(event);
                }
                continue;
            }
            clearPendingTransition(product.slug, 'unlisted');
            const watchedAtDetection = watch.has(product.slug);
            const changeTypes = [];
            let effective = {
                ...previous,
                variantId: product.variantId || null,
                variantSlug: product.variantSlug || null,
                variantTitle: product.variantTitle || null,
                parentSlug: product.parentSlug || null,
                sku: product.sku || null,
                variantKeys: product.variantKeys || [],
                name: product.name,
                category: product.category,
                imageUrl: product.imageUrl || previous.imageUrl || null,
                url: product.url,
                region: product.region,
                lastSeenAt: product.lastSeenAt,
                firstDiscoveredAt: previous.firstDiscoveredAt || previous.lastSeenAt || product.lastSeenAt,
            };
            if (previous.unlisted) {
                clearPendingTransitions(product.slug);
                effective = { ...product, firstDiscoveredAt: effective.firstDiscoveredAt, lastChangedAt: product.lastSeenAt, unlisted: false };
                changeTypes.push('relisted');
                queueEvent(createEvent(product.inStock ? 'restock' : 'status_change', previous, effective, watchedAtDetection, {
                    policy: 'catalog-reappearance', kind: 'relisted', observations: 1, required: 1, firstObservedAt: product.lastSeenAt, confirmedAt: product.lastSeenAt,
                }));
            }
            else {
                const availabilityChanged = Boolean(previous.inStock) !== Boolean(product.inStock);
                if (availabilityChanged && product.inStock) {
                    clearPendingTransition(product.slug, 'availability');
                    clearPendingTransition(product.slug, 'restock_eta');
                    effective = { ...effective, inStock: true, status: product.status, comingSoon: product.comingSoon, restockEtaAt: product.restockEtaAt, soldOutAt: product.soldOutAt, unlisted: false };
                    changeTypes.push('restock');
                    queueEvent(createEvent('restock', previous, { ...effective, price: product.price }, watchedAtDetection, {
                        policy: 'restock-fast-path', kind: 'availability', observations: 1, required: 1, firstObservedAt: product.lastSeenAt, confirmedAt: product.lastSeenAt,
                    }));
                }
                else if (availabilityChanged) {
                    const pending = observePendingTransition(product.slug, 'availability', { inStock: false, status: product.status, comingSoon: product.comingSoon });
                    if (pending.confirmed) {
                        effective = { ...effective, inStock: false, status: product.status, comingSoon: product.comingSoon, soldOutAt: product.soldOutAt || product.lastSeenAt, unlisted: false };
                        changeTypes.push('sold-out');
                        queueEvent(createEvent('sold_out', previous, effective, watchedAtDetection, pending.evidence));
                    }
                }
                else {
                    clearPendingTransition(product.slug, 'availability');
                    effective.inStock = product.inStock;
                    effective.soldOutAt = product.soldOutAt;
                }
                if ((!availabilityChanged || !product.inStock) && previous.restockEtaAt !== product.restockEtaAt) {
                    const pending = observePendingTransition(product.slug, 'restock_eta', { restockEtaAt: product.restockEtaAt });
                    if (pending.confirmed) {
                        effective.restockEtaAt = product.restockEtaAt;
                        changeTypes.push('restock-date');
                        if (!previous.restockEtaAt && product.restockEtaAt)
                            queueEvent(createEvent('restock_date', previous, effective, watchedAtDetection, pending.evidence));
                    }
                }
                else if (!availabilityChanged || !product.inStock) {
                    clearPendingTransition(product.slug, 'restock_eta');
                }
                if (!availabilityChanged && previous.status !== product.status) {
                    const pending = observePendingTransition(product.slug, 'status', { status: product.status, comingSoon: product.comingSoon });
                    if (pending.confirmed) {
                        effective = { ...effective, status: product.status, comingSoon: product.comingSoon, unlisted: false };
                        changeTypes.push('status');
                        queueEvent(createEvent('status_change', previous, effective, watchedAtDetection, pending.evidence));
                    }
                }
                else if (!availabilityChanged) {
                    clearPendingTransition(product.slug, 'status');
                    effective.status = product.status;
                    effective.comingSoon = product.comingSoon;
                }
                else {
                    clearPendingTransition(product.slug, 'status');
                }
                if (previous.price && product.price && previous.price !== product.price) {
                    const pending = observePendingTransition(product.slug, 'price', { price: product.price });
                    if (pending.confirmed) {
                        effective.price = product.price;
                        changeTypes.push('price');
                        queueEvent(createEvent('price_change', previous, effective, watchedAtDetection, pending.evidence));
                    }
                }
                else {
                    const restock = pendingPriceSlugs.has(product.slug) && product.inStock && previous.inStock && product.price
                        && (watchRule(product.slug).availableUnderTarget || (product.parentSlug && watchRule(product.parentSlug).availableUnderTarget))
                        && state.events.findLast(event => event.slug === product.slug && ['restock', 'price_change', 'sold_out'].includes(event.type));
                    if (restock?.type === 'restock' && restock.price !== product.price) {
                        const pending = observePendingTransition(product.slug, 'price', { price: product.price });
                        if (pending.confirmed)
                            returnedPrices.set(product.slug, { restock, evidence: pending.evidence });
                    }
                    else {
                        clearPendingTransition(product.slug, 'price');
                    }
                    if (!previous.price && product.price)
                        effective.price = product.price;
                }
            }
            effective.lastChangedAt = changeTypes.length ? product.lastSeenAt : (previous.lastChangedAt || previous.lastSeenAt || product.lastSeenAt);
            incoming[product.slug] = effective;
            recordProductObservation(effective, changeTypes.join('+') || 'observed');
        }
        // Missing products are never treated as sold out. Two complete, valid
        // catalogs are required before a product is classified as unlisted.
        if (!monitor.partialErrors.length) {
            for (const previous of Object.values(state.products)) {
                if (incoming[previous.slug] || previous.unlisted)
                    continue;
                clearPendingTransitions(previous.slug, ['availability', 'status', 'price', 'restock_eta']);
                const pending = observePendingTransition(previous.slug, 'unlisted', { status: 'Unlisted', unlisted: true });
                if (!pending.confirmed)
                    continue;
                const unlisted = { ...previous, status: 'Unlisted', inStock: false, comingSoon: false, unlisted: true, lastChangedAt: isoNow() };
                incoming[previous.slug] = unlisted;
                recordProductObservation(unlisted, 'unlisted');
                queueEvent(createEvent('status_change', previous, unlisted, watch.has(previous.slug), pending.evidence));
            }
        }
        // Preserve last-known-good data for partial catalogs and pending changes.
        state.products = { ...state.products, ...incoming };
        if (monitor.partialErrors.length)
            coverageSessions.delete(currentRegion());
        else
            recordInventoryCoverage();
        applyCombinedWatchConditions(detectedEvents, prefs, returnedPrices);
        for (const event of detectedEvents) {
            const decision = notificationDecision(event, prefs);
            if (!decision.allowed)
                event.serverAlert = { recordedAt: event.detectedAt, state: 'muted', reason: decision.reason };
            recordEvent(event);
            if (decision.allowed)
                notifications.push(event);
        }
        const partial = monitor.partialErrors.length > 0;
        if (partial) {
            monitor.consecutiveFailures++;
        }
        else {
            monitor.productCount = catalogCount;
            monitor.lastSuccessAt = isoNow();
            monitor.consecutiveFailures = 0;
        }
        monitor.lastError = null;
        monitor.catalogHealth = partial ? 'degraded' : 'healthy';
        monitor.pendingChanges = Number(db.prepare('SELECT COUNT(*) AS count FROM pending_transitions WHERE region=?').get(currentRegion())?.count || 0);
        pruneProductObservations();
        pruneEvents();
        for (const event of notifications)
            enqueueAlert(event);
        if (!monitor.partialErrors.length)
            autoBuy.observe(currentRegion(), state.products);
        if (!monitor.partialErrors.length)
            evaluateCollectionAlerts();
        persistState(states[region], region);
        try {
            const stat = typeof fs.statfsSync === 'function' ? fs.statfsSync(USER_DATA_DIR) : null;
            const free = stat ? Number(stat.bavail) * Number(stat.bsize) : null;
            if (free !== null && free < 1024 * 1024 * 1024)
                enqueueOperationalAlert('disk', 'Storage space is low', `Only ${Math.max(0, Math.round(free / 1024 / 1024))} MB remains in the GearBeacon data filesystem.`);
        }
        catch { }
        if (partial && monitor.consecutiveFailures === 3)
            enqueueOperationalAlert('monitor', 'Store monitoring is degraded', `${REGIONS[region].label} has not returned a complete catalog for three checks.`);
        writeAppLog(partial ? 'warn' : 'info', 'monitor', partial ? 'Store returned an incomplete catalog.' : `Store check succeeded for ${currentRegion()}.`, { reason, products: monitor.productCount, notificationEvents: notifications.length, catalogHealth: monitor.catalogHealth, pendingChanges: monitor.pendingChanges });
        if (monitor.partialErrors.length)
            preserveRecoveryWindow(currentRegion(), startedAt);
        recordMonitorCheck(partial ? 'partial' : 'success', startedAt, partial ? 'Incomplete catalog. Confirmed values preserved.' : null);
        db.exec('RELEASE monitor_observation');
        observationOpen = false;
        console.log(`[monitor] ${partial ? 'partial' : 'success'}: ${monitor.productCount} products, ${notifications.length} notification event(s)`);
        if (!monitor.partialErrors.length) {
            try {
                recoverFailedDeliveriesAfterOutage(currentRegion());
            }
            catch (err) {
                writeAppLog('error', 'notifications', 'Delivery recovery after Store check failed.', { error: String(err?.message || err) });
            }
        }
        return { ok: true, products: monitor.productCount, notifications: notifications.length, catalogHealth: monitor.catalogHealth, pendingChanges: monitor.pendingChanges };
    }
    catch (err) {
        if (observationOpen) {
            db.exec('ROLLBACK TO monitor_observation');
            db.exec('RELEASE monitor_observation');
            state.products = observationSnapshot.products;
            state.events = observationSnapshot.events;
            Object.assign(monitor, observationSnapshot.monitor);
            recoveryWindows[currentRegion()] = observationSnapshot.recoveryWindow;
        }
        coverageSessions.delete(currentRegion());
        preserveRecoveryWindow(currentRegion(), startedAt);
        monitor.consecutiveFailures += 1;
        monitor.lastError = err?.message || String(err);
        monitor.retryAfterAt = err?.retryAfterAt || null;
        if (monitor.retryAfterAt)
            setMeta('store_retry_after_' + currentRegion(), monitor.retryAfterAt);
        const lastSuccessAge = monitor.lastSuccessAt ? (Date.now() - new Date(monitor.lastSuccessAt).getTime()) / 1000 : Infinity;
        monitor.catalogHealth = lastSuccessAge > staleAfterSeconds() ? 'stale' : 'error';
        console.error('[monitor] failed:', monitor.lastError);
        writeAppLog('error', 'monitor', `Store check failed for ${currentRegion()}.`, { reason, error: monitor.lastError, consecutiveFailures: monitor.consecutiveFailures });
        recordMonitorCheck('failed', startedAt, monitor.lastError);
        if (monitor.consecutiveFailures === 3)
            enqueueOperationalAlert('monitor', 'Store monitoring is unhealthy', `${REGIONS[currentRegion()].label} has failed three consecutive checks: ${monitor.lastError}`);
        return { ok: false, error: monitor.lastError, consecutiveFailures: monitor.consecutiveFailures };
    }
    finally {
        monitor.checking = false;
        monitor.lastDurationMs = Date.now() - startedAt;
    }
}
const monitorTimers = new Map();
function monitorDelaySeconds() {
    let delay = monitor.consecutiveFailures ? Math.min(Math.max(POLL_SECONDS, 15 * 60), POLL_SECONDS * (2 ** Math.min(monitor.consecutiveFailures, 4))) : POLL_SECONDS;
    if (monitor.retryAfterAt)
        delay = Math.max(delay, Math.ceil((new Date(monitor.retryAfterAt).getTime() - Date.now()) / 1000));
    // Never jitter earlier than an upstream Retry-After deadline.
    const jitter = monitor.retryAfterAt ? 1 + Math.random() * 0.1 : 0.95 + Math.random() * 0.1;
    return Math.max(5, Math.round(delay * jitter));
}
function scheduleMonitor() {
    const region = currentRegion();
    if (monitorTimers.has(region))
        clearTimeout(monitorTimers.get(region));
    const delaySeconds = monitorDelaySeconds();
    const due = Math.min(8640000000000000, Date.now() + delaySeconds * 1000);
    monitor.nextCheckAt = new Date(due).toISOString();
    // A long Retry-After can exceed Node's maximum timer delay.
    function arm() {
        const timer = setTimeout(() => regionContext.run(region, async () => {
            if (Date.now() < due)
                return arm();
            await checkStore('timer');
            scheduleMonitor();
        }), Math.max(1, Math.min(2147483647, due - Date.now())));
        monitorTimers.set(region, timer);
        timer.unref();
    }
    arm();
}
function productFreshness(product, region = currentRegion()) {
    if (!product)
        return { state: 'unknown', checkedAt: null, expiresAt: null, pendingKinds: [] };
    const identities = [product.slug, ...(!product.variantId && Array.isArray(product.variantKeys) ? product.variantKeys : [])];
    const pending = db.prepare(`SELECT DISTINCT kind FROM pending_transitions WHERE region=? AND slug IN (${identities.map(() => '?').join(',')})`).all(region, ...identities);
    const checkedAt = db.prepare('SELECT ended_at FROM inventory_history WHERE region=? AND slug=? ORDER BY ended_at DESC,id DESC LIMIT 1').get(region, product.slug)?.ended_at || null;
    const fresh = coverageFresh(region);
    return { state: !fresh ? checkedAt ? 'stale' : 'unknown' : pending.length ? 'pending' : checkedAt ? 'confirmed' : 'unknown', checkedAt,
        expiresAt: checkedAt ? new Date(new Date(coverageSessions.get(region)?.at || checkedAt).getTime() + coverageToleranceMs()).toISOString() : null,
        pendingKinds: pending.map(row => row.kind) };
}
function productForApi(product) {
    if (!product)
        return null;
    const watched = state.watchlist.includes(product.slug);
    const watch = watched ? db.prepare('SELECT created_at FROM watchlist WHERE region=? AND slug=?').get(currentRegion(), product.slug) : null;
    const collections = watched ? db.prepare('SELECT collection_id FROM watch_collection_members WHERE region=? AND slug=?').all(currentRegion(), product.slug).map((row) => row.collection_id) : [];
    return { ...product, freshness: productFreshness(product), watched, watchedAt: watch?.created_at || null, watchRule: watched ? watchRule(product.slug) : null, collections, alertSummary: watched ? alertConfiguration(product) : null, autoBuy: watched ? autoBuy.rule(currentRegion(), product.slug) : null };
}
function collectionAlertActive(id, region = currentRegion()) {
    const value = db.prepare('SELECT notify_ready,archived FROM watch_collections WHERE region=? AND id=?').get(region, id);
    return Boolean(value?.notify_ready && !value.archived);
}
function watchOverview(collections, region = currentRegion()) {
    const items = (states[region]?.watchlist || []).filter((slug) => {
        const memberships = collections.filter(collection => collection.slugs.includes(slug));
        return !memberships.length ? !watchRule(slug, region).purchasedAt : memberships.some(collection => !collection.archived && collection.items.some(item => item.slug === slug && item.purchasedQuantity < item.quantity));
    }).map(slug => ({ slug, quantity: 1, purchasedQuantity: 0 }));
    const result = collectionReadiness({ slugs: items.map(item => item.slug), items }, region);
    return { readyToBuy: result.items.filter(item => item.state === 'ready').map(item => item.slug), targetMet: result.items.filter(item => item.state === 'ready' && item.targetPrice !== null).map(item => item.slug), collectionsReady: collections.filter(collection => !collection.archived && collection.readiness.ready).map(collection => collection.id), checkedAt: result.checkedAt };
}
function watchWorkspace() {
    const collections = watchCollections();
    const watchAlerts = Object.fromEntries(state.watchlist.filter(slug => Object.hasOwn(state.products, slug)).map(slug => [slug, alertConfiguration(state.products[slug])]));
    return { collections, overview: watchOverview(collections), watchAlerts };
}
function collectionAlertSuppressors(slug, region = currentRegion()) {
    return db.prepare(`SELECT c.id,c.name FROM watch_collections c JOIN watch_collection_members m ON c.region=m.region AND c.id=m.collection_id
    WHERE m.region=? AND m.slug=? AND c.notify_ready=1 AND c.alerts_only=1 AND c.archived=0 ORDER BY c.name COLLATE NOCASE`).all(region, slug);
}
function cancelSuppressedItemAlerts(region = currentRegion()) {
    db.prepare(`UPDATE notification_queue SET status='cancelled',last_error='Collection alerts only is enabled.',updated_at=?
    WHERE region=? AND status IN ('pending','failed') AND json_extract(payload_json,'$.type') NOT IN ('test','operational','collection_ready')
    AND EXISTS (SELECT 1 FROM watch_collection_members m JOIN watch_collections c ON c.region=m.region AND c.id=m.collection_id
      WHERE m.region=notification_queue.region AND m.slug=json_extract(notification_queue.payload_json,'$.slug') AND c.notify_ready=1 AND c.alerts_only=1 AND c.archived=0)`)
        .run(isoNow(), region);
}
function collectionMoney(value, label) {
    if (value === null)
        return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1000000000)
        throw new Error(`${label} must be between 0 and 1,000,000,000, or empty.`);
    return Math.round(value * 100) / 100;
}
function normalizeCollectionItem(input, base = { quantity: 1, purchasedQuantity: 0, paidTotal: null }) {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('Invalid collection item.');
    const quantity = input.quantity === undefined ? base.quantity : input.quantity;
    const purchasedQuantity = input.purchasedQuantity === undefined ? base.purchasedQuantity : input.purchasedQuantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000)
        throw new Error('Quantity must be a whole number from 1 to 1000.');
    if (!Number.isInteger(purchasedQuantity) || purchasedQuantity < 0 || purchasedQuantity > quantity)
        throw new Error('Purchased quantity must be between zero and the desired quantity.');
    const paidTotal = input.paidTotal !== undefined ? collectionMoney(input.paidTotal, 'Total paid') : purchasedQuantity !== base.purchasedQuantity ? null : base.paidTotal;
    if (!purchasedQuantity && paidTotal !== null)
        throw new Error('Record a purchased quantity before entering the total paid.');
    return { quantity, purchasedQuantity, paidTotal };
}
function collectionItemRows(id, region = currentRegion()) {
    return db.prepare('SELECT slug,quantity,purchased_quantity AS purchasedQuantity,paid_total AS paidTotal FROM watch_collection_members WHERE region=? AND collection_id=? ORDER BY slug').all(region, id);
}
function watchCollections(region = currentRegion()) {
    return db.prepare('SELECT id,name,created_at AS createdAt,notify_ready AS notifyReady,ready_state AS readyState,budget,alerts_only AS alertsOnly,archived,budget_required AS budgetRequired,delivery_json AS deliveryJson FROM watch_collections WHERE region=? ORDER BY name COLLATE NOCASE').all(region)
        .map((collection) => {
        const items = collectionItemRows(collection.id, region);
        const { deliveryJson, ...saved } = collection;
        const value = { ...saved, ...normalizeAlertDelivery(safeJsonParse(deliveryJson, {})), notifyReady: Boolean(collection.notifyReady), alertsOnly: Boolean(collection.alertsOnly), archived: Boolean(collection.archived), budgetRequired: Boolean(collection.budgetRequired), items, slugs: items.map((item) => item.slug) };
        let spentCents = 0, remainingCents = 0, missingPaid = 0, missingPrices = 0, missing = 0;
        for (const item of items) {
            const unitPrice = priceValue(states[region]?.products[item.slug]?.price);
            const remaining = item.quantity - item.purchasedQuantity;
            const unknownPaid = item.purchasedQuantity > 0 && item.paidTotal === null;
            const unknownPrice = remaining > 0 && unitPrice === null;
            if (unknownPaid)
                missingPaid++;
            if (unknownPrice)
                missingPrices++;
            if (unknownPaid || unknownPrice)
                missing++;
            spentCents += Math.round((item.paidTotal || 0) * 100);
            if (unitPrice !== null)
                remainingCents += Math.round(unitPrice * 100) * remaining;
        }
        const total = (spentCents + remainingCents) / 100;
        const pricing = { total, currency: REGIONS[region].currency, priced: items.length - missing, missing, items: items.length };
        const planning = { quantity: items.reduce((sum, item) => sum + item.quantity, 0), purchasedQuantity: items.reduce((sum, item) => sum + item.purchasedQuantity, 0), completedItems: items.filter((item) => item.purchasedQuantity === item.quantity).length,
            spent: spentCents / 100, remainingCost: remainingCents / 100, estimatedTotal: total, missingPaid, missingPrices, budgetDifference: collection.budget === null || missing ? null : Math.round((collection.budget - total) * 100) / 100 };
        const result = { ...value, pricing, planning, readiness: collectionReadiness(value, region) };
        return { ...result, alertSummary: regionContext.run(region, () => alertConfiguration(null, result)) };
    });
}
function insertCollectionMember(region, id, slug) {
    db.prepare('INSERT INTO watch_collection_members(region,collection_id,slug,purchased_quantity) VALUES(?,?,?,?)').run(region, id, slug, watchRule(slug, region).purchasedAt ? 1 : 0);
}
function collectionName(value) {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name))
        throw new Error('Collection names must contain 1 to 80 printable characters.');
    return name;
}
function collectionMembers(value) {
    if (!Array.isArray(value) || value.length > 1000 || value.some((slug) => typeof slug !== 'string' || !state.watchlist.includes(slug)))
        throw new Error('Choose up to 1000 products from this region\'s watchlist.');
    return [...new Set(value)];
}
// Called inside the collection save transaction, without changing other collections.
function saveCollectionMembers(id, slugs, additive = false) {
    const region = currentRegion();
    const existing = db.prepare('SELECT slug FROM watch_collection_members WHERE region=? AND collection_id=?').all(region, id).map((row) => row.slug);
    const next = additive ? [...new Set([...existing, ...slugs])] : slugs;
    if (existing.length === next.length && next.every((slug) => existing.includes(slug)))
        return;
    for (const slug of existing)
        if (!next.includes(slug))
            db.prepare('DELETE FROM watch_collection_members WHERE region=? AND collection_id=? AND slug=?').run(region, id, slug);
    for (const slug of next)
        if (!existing.includes(slug))
            insertCollectionMember(region, id, slug);
    cancelSuppressedItemAlerts(region);
    reconcileWatchChanges(region, [id]);
}
function setWatchCollections(slug, ids, region = currentRegion()) {
    if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== 'string'))
        throw new Error('Choose up to 50 collections.');
    const unique = [...new Set(ids)];
    const affected = [...unique, ...db.prepare('SELECT collection_id FROM watch_collection_members WHERE region=? AND slug=?').all(region, slug).map((row) => row.collection_id)];
    const existingIds = affected.slice(unique.length);
    if (unique.length === existingIds.length && unique.every((id) => existingIds.includes(id)))
        return;
    if (unique.some((id) => !db.prepare('SELECT id FROM watch_collections WHERE region=? AND id=?').get(region, id)))
        throw new Error('Collection not found in this region.');
    db.exec('SAVEPOINT set_watch_collections');
    try {
        for (const id of existingIds)
            if (!unique.includes(id))
                db.prepare('DELETE FROM watch_collection_members WHERE region=? AND collection_id=? AND slug=?').run(region, id, slug);
        for (const id of unique)
            if (!existingIds.includes(id))
                insertCollectionMember(region, id, slug);
        cancelSuppressedItemAlerts(region);
        reconcileWatchChanges(region, affected);
        db.exec('RELEASE set_watch_collections');
    }
    catch (err) {
        db.exec('ROLLBACK TO set_watch_collections');
        db.exec('RELEASE set_watch_collections');
        throw err;
    }
}
const WATCH_IMPORT_FIELD_ORDER = ['url', 'producturl', 'storeurl', 'slug', 'sku', 'product', 'model', 'modelnumber', 'identifier', 'name'];
const WATCH_IMPORT_FIELDS = new Set(WATCH_IMPORT_FIELD_ORDER);
const WATCH_IMPORT_CONTAINERS = new Set(['watchlist', 'products', 'items', 'entries']);
function watchImportKey(value) {
    return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
function watchImportError(message) {
    const err = new Error(message);
    err.statusCode = 400;
    throw err;
}
function collectWatchImportJson(value, output, parentKey = 'items', depth = 0) {
    if (depth > 8 || value == null)
        return;
    if (typeof value === 'string' || typeof value === 'number') {
        if (depth <= 1 || WATCH_IMPORT_FIELDS.has(watchImportKey(parentKey)) || WATCH_IMPORT_CONTAINERS.has(watchImportKey(parentKey)))
            output.push(String(value));
        return;
    }
    if (Array.isArray(value)) {
        value.forEach((item) => collectWatchImportJson(item, output, parentKey, depth + 1));
        return;
    }
    if (typeof value !== 'object')
        return;
    const entries = Object.entries(value);
    const containers = entries.filter(([key]) => WATCH_IMPORT_CONTAINERS.has(watchImportKey(key)));
    if (containers.length) {
        for (const [key, item] of containers)
            collectWatchImportJson(item, output, key, depth + 1);
        return;
    }
    for (const wanted of WATCH_IMPORT_FIELD_ORDER) {
        const entry = entries.find(([key, item]) => watchImportKey(key) === wanted && item != null && (typeof item !== 'string' || item.trim()));
        if (entry) {
            collectWatchImportJson(entry[1], output, entry[0], depth + 1);
            return;
        }
    }
}
function parseWatchImportCsv(text) {
    const rows = [[]];
    let cell = '';
    let quoted = false;
    for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (character === '"') {
            if (quoted && text[index + 1] === '"') {
                cell += '"';
                index += 1;
            }
            else
                quoted = !quoted;
        }
        else if (character === ',' && !quoted) {
            rows.at(-1).push(cell);
            cell = '';
        }
        else if ((character === '\n' || character === '\r') && !quoted) {
            if (character === '\r' && text[index + 1] === '\n')
                index += 1;
            rows.at(-1).push(cell);
            cell = '';
            rows.push([]);
        }
        else
            cell += character;
    }
    rows.at(-1).push(cell);
    const populated = rows.filter((row) => row.some((value) => String(value).trim()));
    if (!populated.length)
        return [];
    const importColumns = populated[0].map((value, index) => ({ index, key: watchImportKey(value) }))
        .filter((item) => WATCH_IMPORT_FIELDS.has(item.key))
        .sort((a, b) => WATCH_IMPORT_FIELD_ORDER.indexOf(a.key) - WATCH_IMPORT_FIELD_ORDER.indexOf(b.key));
    const values = importColumns.length
        ? populated.slice(1).map((row) => importColumns.map((item) => row[item.index]).find((value) => String(value ?? '').trim()))
        : populated.flat();
    return values;
}
function parseWatchImportContent(content, fileName = '') {
    const text = String(content || '').replace(/^\uFEFF/, '').trim();
    if (!text)
        watchImportError('Paste at least one Store link, product SKU, or slug.');
    if (Buffer.byteLength(text) > 200 * 1024)
        watchImportError('Watchlist imports must be 200 KB or smaller.');
    let references = [];
    const looksJson = /^\s*[\[{]/.test(text) || /\.json$/i.test(String(fileName));
    if (looksJson) {
        const parsed = safeJsonParse(text, null);
        if (parsed == null)
            watchImportError('The selected JSON file is not valid JSON.');
        collectWatchImportJson(parsed, references);
    }
    else if (/\.csv$/i.test(String(fileName)) || text.includes(',')) {
        references = parseWatchImportCsv(text);
    }
    else {
        references = text.split(/[\r\n;\t]+/);
    }
    references = references.map((value) => String(value ?? '').trim()).filter(Boolean);
    const ignoredHeaders = new Set([...WATCH_IMPORT_FIELDS, ...WATCH_IMPORT_CONTAINERS]);
    references = references.filter((value) => !ignoredHeaders.has(watchImportKey(value)));
    if (!references.length)
        watchImportError('No product links, SKUs, or slugs were found in that import.');
    if (references.length > 1000)
        watchImportError('A watchlist import can contain at most 1,000 entries.');
    return references.map((value) => value.slice(0, 500));
}
function normalizedWatchImportIdentifier(value) {
    return String(value || '').trim().toLowerCase()
        .replace(/^(?:slug|sku|product|model|identifier)\s*[:=]\s*/i, '')
        .replace(/^['"]|['"]$/g, '')
        .replace(/[_\s]+/g, '-')
        .replace(/[^a-z0-9-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
}
function watchImportReference(value) {
    const input = String(value || '').trim();
    let candidate = input;
    let sourceRegion = null;
    let variant = null;
    let invalidUrl = false;
    const urlCandidate = /^(?:https?:\/\/|(?:[a-z]{2}\.)?store\.ui\.com\/)/i.test(input) ? (/^https?:\/\//i.test(input) ? input : `https://${input}`) : null;
    if (urlCandidate) {
        try {
            const url = new URL(urlCandidate);
            const hostname = url.hostname.toLowerCase();
            const hostRegion = Object.entries(REGIONS).find(([, config]) => new URL(config.origin).hostname === hostname)?.[0] || null;
            if (!hostRegion)
                invalidUrl = true;
            const segments = url.pathname.split('/').map((part) => decodeURIComponent(part)).filter(Boolean);
            sourceRegion = REGIONS[String(segments[0] || '').toLowerCase()] ? String(segments[0]).toLowerCase() : hostRegion;
            const productIndex = segments.lastIndexOf('products');
            candidate = productIndex >= 0 && segments[productIndex + 1] ? segments[productIndex + 1] : '';
            variant = url.searchParams.has('variant') ? url.searchParams.get('variant') : null;
        }
        catch {
            invalidUrl = true;
            candidate = '';
        }
    }
    return { input, identifier: normalizedWatchImportIdentifier(candidate), sourceRegion, invalidUrl, variant };
}
function previewWatchImport(content, fileName = '') {
    const region = currentRegion();
    const references = parseWatchImportContent(content, fileName);
    const products = Object.values(state.products);
    const bySlug = new Map(products.map((product) => [String(product.slug).toLowerCase(), product]));
    const byName = new Map(products.map((product) => [normalizedWatchImportIdentifier(product.name), product]));
    const bySku = new Map(products.filter((product) => product.sku).map((product) => [normalizedWatchImportIdentifier(product.sku), product]));
    const byVariantSlug = new Map(products.filter((product) => product.variantSlug).map((product) => [normalizedWatchImportIdentifier(product.variantSlug), product]));
    const slugPrefixes = products.map((product) => String(product.slug).toLowerCase()).sort((a, b) => b.length - a.length);
    const seenProducts = new Set();
    const items = references.map((value, index) => {
        const reference = watchImportReference(value);
        let product = bySlug.get(reference.identifier) || bySku.get(reference.identifier) || byVariantSlug.get(reference.identifier) || byName.get(reference.identifier) || null;
        if (reference.variant !== null)
            product = products.find((item) => item.parentSlug === reference.identifier && item.variantSlug === reference.variant.toLowerCase()) || null;
        if (!product && reference.identifier && reference.variant === null) {
            const prefix = slugPrefixes.find((slug) => reference.identifier.startsWith(`${slug}-`));
            if (prefix && !bySlug.get(prefix)?.variantKeys?.length)
                product = bySlug.get(prefix) || null;
        }
        const base = { id: index + 1, input: reference.input, identifier: reference.identifier || null, sourceRegion: reference.sourceRegion, destinationRegion: region };
        if (reference.invalidUrl)
            return { ...base, status: 'unrecognized', label: 'Unsupported URL', detail: 'Only links from official regional UniFi Store hosts can be imported.' };
        if (!product)
            return { ...base, status: 'unrecognized', label: 'Not in catalog', detail: `No matching product is currently listed in the ${REGIONS[region].label} catalog. It may be discontinued or use a different identifier.` };
        const productData = { slug: product.slug, sku: product.sku || product.slug, variantId: product.variantId || null, name: product.name, category: product.category, price: product.price || null, imageUrl: product.imageUrl || null };
        if (reference.sourceRegion && reference.sourceRegion !== region)
            return { ...base, ...productData, status: 'region-mismatch', label: 'Other region', detail: `This link is for ${REGIONS[reference.sourceRegion].label}. Switch GearBeacon to that Store region to import it.` };
        if (seenProducts.has(product.slug))
            return { ...base, ...productData, status: 'duplicate', label: 'Duplicate', detail: 'This product appears more than once in the import and will only be considered once.' };
        seenProducts.add(product.slug);
        if (state.watchlist.includes(product.slug))
            return { ...base, ...productData, status: 'already', label: 'Already watched', detail: 'Already on this watchlist. Its existing alert rules will be preserved.' };
        return { ...base, ...productData, status: 'addable', label: 'Ready', detail: `${product.category}${product.price ? ` · ${product.price}` : ''} · Add to ${REGIONS[region].label}.` };
    });
    const count = (status) => items.filter((item) => item.status === status).length;
    return {
        region,
        regionLabel: REGIONS[region].label,
        items,
        summary: {
            submitted: items.length,
            matched: items.filter((item) => item.slug).length,
            addable: count('addable'),
            alreadyWatched: count('already'),
            duplicates: count('duplicate'),
            regionMismatch: count('region-mismatch'),
            unrecognized: count('unrecognized'),
        },
    };
}
function productDetailsForApi(slug, days = 30) {
    const product = Object.hasOwn(state.products, slug) ? state.products[slug] : null;
    if (!product)
        return null;
    const history = productObservations(slug);
    return {
        product: productForApi(product),
        variants: Object.values(state.products).filter((item) => item.parentSlug === (product.parentSlug || product.slug)).map(productForApi),
        parent: product.parentSlug ? productForApi(state.products[product.parentSlug]) : null,
        ...watchWorkspace(),
        history,
        insights: productInsights(slug, days),
        historyRetentionDays: HISTORY_RETENTION_DAYS,
        capabilities: { alertDelivery: true },
        firstObservedAt: history.length ? history[history.length - 1].observedAt : product.firstDiscoveredAt || product.lastSeenAt || null,
        lastChangedAt: product.lastChangedAt || history[0]?.observedAt || null,
        notificationDecision: state.watchlist.includes(slug) ? notificationDecision({ type: 'restock', slug, region: currentRegion(), watchedAtDetection: true }) : null,
    };
}
function backupSummary() {
    const backups = listBackups().filter((item) => item.name.endsWith('.sqlite3'));
    const secondaryBackups = SECONDARY_BACKUP_DIR ? listBackups(SECONDARY_BACKUP_DIR) : [];
    return {
        count: backups.length,
        retention: BACKUP_RETENTION,
        intervalHours: BACKUP_INTERVAL_HOURS,
        latest: backups[0] || null,
        secondary: {
            configured: Boolean(SECONDARY_BACKUP_DIR),
            directory: SECONDARY_BACKUP_DIR || null,
            encrypted: SECONDARY_ENCRYPTED_EXPORTS,
            count: secondaryBackups.length,
            latest: secondaryBackups[0] || null,
            sameFilesystem: backupLocationsShareDevice(),
        },
    };
}
let backupTimer = null;
const BACKUP_SCHEDULE_KEY = 'scheduled_backup_due';
function scheduleBackups(completed = false) {
    if (backupTimer)
        clearTimeout(backupTimer);
    const interval = BACKUP_INTERVAL_HOURS * 3600000;
    const saved = safeJsonParse(getMeta(BACKUP_SCHEDULE_KEY), null);
    if (!interval) {
        if (saved) {
            try {
                setMeta(BACKUP_SCHEDULE_KEY, '');
            }
            catch {
                console.error('[backups] Could not clear the next backup time.');
            }
        }
        return;
    }
    // Persist the deadline so edits and restarts do not indefinitely postpone it.
    const now = Date.now();
    const due = !completed && saved?.interval === interval && Number.isFinite(saved.due)
        ? Math.min(saved.due, now + interval) : now + interval;
    if (saved?.due !== due || saved.interval !== interval) {
        try {
            setMeta(BACKUP_SCHEDULE_KEY, JSON.stringify({ interval, due }));
        }
        catch {
            console.error('[backups] Could not persist the next backup time.');
        }
    }
    const arm = () => {
        backupTimer = setTimeout(run, Math.min(2147483647, Math.max(1, due - Date.now())));
        backupTimer.unref();
    };
    function run() {
        if (Date.now() < due)
            return arm();
        try {
            for (const region of ACTIVE_REGIONS)
                flushState(region);
            const backup = createDatabaseBackup('scheduled');
            if (backup) {
                console.log(`[data] scheduled backup created: ${backup.filename}`);
                writeAppLog('info', 'backups', 'Scheduled backup created and validated.', { filename: backup.filename, size: backup.size, secondary: backup.secondary || null });
                if (backup.secondary?.ok === false)
                    enqueueOperationalAlert('backup', 'Secondary recovery copy failed', backup.secondary.error || 'The primary backup succeeded but its secondary copy did not.');
            }
        }
        catch (err) {
            console.error('[data] scheduled backup failed:', err?.message || err);
            writeAppLog('error', 'backups', 'Scheduled backup failed.', { error: err?.message || String(err) });
            enqueueOperationalAlert('backup', 'Scheduled backup failed', String(err?.message || err));
        }
        finally {
            // Even a failed attempt waits for the next interval.
            scheduleBackups(true);
        }
    }
    arm();
}
function dataInfo() {
    let databaseSize = 0;
    try {
        databaseSize = fs.statSync(DB_FILE).size;
    }
    catch { }
    return {
        persistent: true,
        engine: 'SQLite',
        databasePath: DB_FILE,
        userDataDir: USER_DATA_DIR,
        backupDir: BACKUP_DIR,
        schemaVersion: schemaVersion(),
        expectedSchemaVersion: DATABASE_SCHEMA_VERSION,
        integrity: databaseIntegrity(),
        databaseSize,
        freeSpace: typeof fs.statfsSync === 'function' ? (() => { try {
            const stat = fs.statfsSync(USER_DATA_DIR);
            return Number(stat.bavail) * Number(stat.bsize);
        }
        catch {
            return null;
        } })() : null,
        backup: backupSummary(),
        history: {
            observations: tableExists('product_observations') ? Number(db.prepare('SELECT COUNT(*) AS count FROM product_observations').get()?.count || 0) : 0,
            insightIntervals: Number(db.prepare('SELECT COUNT(*) AS count FROM inventory_history').get()?.count || 0),
            coverageIntervals: Number(db.prepare('SELECT COUNT(*) AS count FROM monitor_coverage').get()?.count || 0),
            retentionDays: HISTORY_RETENTION_DAYS,
        },
        activity: {
            events: Number(db.prepare('SELECT COUNT(*) AS count FROM events').get()?.count || 0),
            retentionDays: EVENT_RETENTION_DAYS,
        },
        legacySource: getMeta('legacy_source'),
    };
}
function securityWarnings() {
    const warnings = [];
    if (ACCESS_MODE === 'local' && !isLoopbackHost(BIND_HOST))
        warnings.push({ severity: 'high', code: 'local-remote', settingsTab: 'general', message: 'Local mode is exposed beyond loopback without owner authentication.' });
    if (ACCESS_MODE !== 'local' && !ownerCredential())
        warnings.push({ severity: 'high', code: 'owner-setup', settingsTab: 'security', message: 'Owner password setup is incomplete.' });
    if (ACCESS_MODE === 'private' && !COOKIE_SECURE && !PUBLIC_BASE_URL.startsWith('https://'))
        warnings.push({ severity: 'medium', code: 'plain-http', settingsTab: 'general', message: 'Remote access is using HTTP. Prefer a private VPN or authenticated HTTPS reverse proxy.' });
    if (ACCESS_MODE === 'proxy' && !PUBLIC_BASE_URL.startsWith('https://'))
        warnings.push({ severity: 'high', code: 'proxy-url', settingsTab: 'general', message: 'Proxy mode should use an HTTPS public URL.' });
    if (!SMTP_REJECT_UNAUTHORIZED && smtpConfigured())
        warnings.push({ severity: 'medium', code: 'smtp-certificates', settingsTab: 'notifications', message: 'SMTP certificate verification is disabled.' });
    if (setupRequired())
        warnings.push({ severity: 'high', code: 'setup-token', settingsTab: 'security', message: 'Complete owner setup and remove any configured setup token.' });
    if (SECONDARY_BACKUP_DIR && backupLocationsShareDevice() === true)
        warnings.push({ severity: 'medium', code: 'backup-same-device', settingsTab: 'data', message: 'Primary and secondary backups are on the same storage device. Use a NAS share or separately mounted volume for stronger recovery.' });
    return warnings;
}
function appConfigurationForApi() {
    const config = storedAppConfig();
    return {
        config,
        secretsConfigured: secretStatus(),
        availableRegions: Object.entries(REGIONS).map(([key, value]) => ({ key, label: value.label, currency: value.currency })),
        runtime: { regions: [...ACTIVE_REGIONS], accessMode: ACCESS_MODE, bindHost: BIND_HOST },
        restartPending: config.accessMode !== ACCESS_MODE || config.bindHost !== BIND_HOST || JSON.stringify(config.regions) !== JSON.stringify(ACTIVE_REGIONS),
    };
}
function operationsSummary() {
    const backupRows = tableExists('backup_log') ? db.prepare('SELECT id,filename,reason,status,size,detail,created_at FROM backup_log ORDER BY id DESC LIMIT 30').all() : [];
    const notificationRows = db.prepare('SELECT id,event_id,channel,status,detail,created_at FROM notification_log ORDER BY id DESC LIMIT 50').all();
    const storage = dataInfo();
    const warnings = securityWarnings();
    const queue = notificationQueueSummary();
    const unhealthyRegions = ACTIVE_REGIONS.filter(region => !monitoring.health(monitors[region], staleAfterSeconds()).ok);
    const pending = pendingTransitions(null, 100);
    const latestSecondaryAttempt = backupRows.map((row) => safeJsonParse(row.detail, null)?.secondary).find((item) => item?.configured);
    const secondaryUnavailable = storage.backup.secondary.configured && storage.backup.latest && !storage.backup.secondary.latest;
    const issues = [
        ...warnings.map((item) => ({ severity: item.severity === 'high' ? 'action' : 'degraded', message: item.message, settingsTab: item.settingsTab })),
        ...(queue.failed ? [{ severity: 'action', message: `${queue.failed} notification delivery job${queue.failed === 1 ? '' : 's'} failed.`, settingsTab: 'operations', settingsSection: 'delivery' }] : []),
        ...(!storage.integrity.ok ? [{ severity: 'action', message: 'Database integrity check failed.', settingsTab: 'data' }] : []),
        ...(latestSecondaryAttempt?.ok === false || secondaryUnavailable ? [{ severity: 'degraded', message: 'The latest primary backup succeeded, but the secondary recovery copy is unavailable.', settingsTab: 'data' }] : []),
        ...(unhealthyRegions.length ? [{ severity: 'degraded', message: `${unhealthyRegions.length} store region${unhealthyRegions.length === 1 ? ' is' : 's are'} unhealthy.` }] : []),
    ];
    const overall = issues.some((item) => item.severity === 'action') ? 'action' : issues.length ? 'degraded' : 'healthy';
    return {
        generatedAt: isoNow(),
        uptimeSeconds: Math.floor(process.uptime()),
        runtime: {
            version: APP_VERSION,
            commit: String(process.env.GEARBEACON_BUILD_COMMIT || BUILD_INFO.commit || '').trim() || null,
            image: String(process.env.GEARBEACON_IMAGE || BUILD_INFO.image || '').trim() || null,
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
            standalone: runningAsSea,
        },
        regions: ACTIVE_REGIONS.map((region) => ({ region, label: REGIONS[region].label, ...monitors[region], health: monitoring.health(monitors[region], staleAfterSeconds()), watchCount: states[region].watchlist.length, storedProductCount: Object.keys(states[region].products).length })),
        summary: { state: overall, label: overall === 'action' ? 'Action required' : overall === 'degraded' ? 'Degraded' : 'Healthy', issues },
        notifications: { queue, recent: notificationRows },
        backups: { ...backupSummary(), history: backupRows, integrity: storage.integrity },
        monitoringConfidence: { pending, count: Number(db.prepare('SELECT COUNT(*) AS count FROM pending_transitions').get()?.count || 0), recentChecks: db.prepare('SELECT region,checked_at AS checkedAt,outcome,catalog_count AS catalogCount,duration_ms AS durationMs,detail,partial_errors_json AS partialErrors,retry_after_at AS retryAfterAt FROM monitor_checks ORDER BY id DESC LIMIT 30').all().map((row) => ({ ...row, partialErrors: safeJsonParse(row.partialErrors, []) })) },
        storage: { databasePath: storage.databasePath, databaseSize: storage.databaseSize, freeSpace: storage.freeSpace, userDataDir: storage.userDataDir },
        securityWarnings: warnings,
        onboardingComplete: getSetting('onboarding_complete', '0') === '1',
    };
}
// Calendar-date filters use the same timezone as the feed headings. Binary search
// also handles 23/25-hour days and zones whose clocks change at midnight.
function activityDayBoundary(value, timeZone, end = false) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value)
        throw new Error('Activity dates must be valid ISO dates.');
    if (end)
        date.setUTCDate(date.getUTCDate() + 1);
    const target = date.toISOString().slice(0, 10);
    const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const key = (at) => {
        const parts = Object.fromEntries(formatter.formatToParts(new Date(at)).map(part => [part.type, part.value]));
        return `${parts.year}-${parts.month}-${parts.day}`;
    };
    let low = date.getTime() - 36 * 3600000, high = date.getTime() + 36 * 3600000;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (key(middle) < target)
            low = middle + 1;
        else
            high = middle;
    }
    return new Date(low).toISOString();
}
function activityFilterSql(url) {
    const scope = String(url.searchParams.get('scope') || url.searchParams.get('region') || DEFAULT_REGION).toLowerCase();
    const regions = scope === 'all' ? [...ACTIVE_REGIONS] : ACTIVE_REGIONS.includes(scope) ? [scope] : null;
    if (!regions)
        throw new Error(`Activity region must be all or one of: ${ACTIVE_REGIONS.join(', ')}.`);
    const conditions = [`e.region IN (${regions.map(() => '?').join(',')})`];
    const parameters = [...regions];
    const type = String(url.searchParams.get('type') || 'all').toLowerCase();
    const allowedTypes = ['restock', 'restock_date', 'sold_out', 'price_change', 'status_change', 'new_product', 'collection_ready'];
    if (type !== 'all') {
        if (!allowedTypes.includes(type))
            throw new Error('Activity type is not supported.');
        conditions.push('e.type=?');
        parameters.push(type);
    }
    const search = String(url.searchParams.get('search') || '').trim().toLowerCase().slice(0, 200);
    if (search) {
        conditions.push("(lower(COALESCE(e.name,'')) LIKE ? OR lower(COALESCE(e.slug,'')) LIKE ?)");
        parameters.push(`%${search}%`, `%${search}%`);
    }
    let timeZone;
    try {
        timeZone = validTimeZone(url.searchParams.get('timeZone') || 'UTC');
    }
    catch {
        throw new Error('Activity timezone must be a valid IANA timezone.');
    }
    const normalizeDate = (value, end = false) => {
        if (!value)
            return null;
        const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
        if (dateOnly)
            return activityDayBoundary(value, timeZone, end);
        const date = new Date(value);
        if (Number.isNaN(date.valueOf()))
            throw new Error('Activity dates must be valid ISO dates.');
        return date.toISOString();
    };
    const from = normalizeDate(String(url.searchParams.get('from') || ''));
    const to = normalizeDate(String(url.searchParams.get('to') || ''), true);
    if (from) {
        conditions.push('e.detected_at>=?');
        parameters.push(from);
    }
    if (to) {
        conditions.push('e.detected_at<?');
        parameters.push(to);
    }
    const delivery = String(url.searchParams.get('delivery') || 'all').toLowerCase();
    if (!['all', 'sent', 'pending', 'failed', 'not-sent'].includes(delivery))
        throw new Error('Activity delivery filter is not supported.');
    if (delivery === 'sent')
        conditions.push("(EXISTS (SELECT 1 FROM notification_queue nq WHERE nq.event_id=e.id AND nq.status='sent') OR EXISTS (SELECT 1 FROM notification_log nl WHERE nl.event_id=e.id AND nl.status='sent'))");
    if (delivery === 'pending')
        conditions.push("EXISTS (SELECT 1 FROM notification_queue nq WHERE nq.event_id=e.id AND nq.status IN ('pending','processing'))");
    if (delivery === 'failed')
        conditions.push("(EXISTS (SELECT 1 FROM notification_queue nq WHERE nq.event_id=e.id AND nq.status='failed') OR EXISTS (SELECT 1 FROM notification_log nl WHERE nl.event_id=e.id AND nl.status='failed'))");
    if (delivery === 'not-sent')
        conditions.push('NOT EXISTS (SELECT 1 FROM notification_queue nq WHERE nq.event_id=e.id) AND NOT EXISTS (SELECT 1 FROM notification_log nl WHERE nl.event_id=e.id)');
    return { where: conditions.join(' AND '), parameters, filters: { scope, type, search, from, to, delivery, timeZone } };
}
// This is read-time context, separate from the immutable event and alert snapshot.
// A per-response cache avoids repeating current-product queries for busy feeds.
function activityEventContext(event, cache) {
    const region = event.region || DEFAULT_REGION;
    const slug = event.slug;
    if (event.type === 'collection_ready') {
        const key = `collections:${region}`;
        if (!cache.has(key))
            cache.set(key, watchCollections(region));
        const collection = cache.get(key).find(item => item.id === event.collectionId);
        const ready = collection?.readiness;
        return { asOf: isoNow(), collection: true, current: collection ? {
                status: collection.archived ? 'Archived' : ready.ready ? 'Ready' : 'Not ready',
                inStock: null, freshness: { state: coverageFresh(region) && !ready.unknown && (!collection.budgetRequired || ready.budget?.state !== 'unknown') ? 'confirmed' : 'unknown', checkedAt: ready.checkedAt },
            } : { status: null, inStock: null, freshness: { state: 'unknown', checkedAt: null } },
            watch: { watched: false, parentWatched: false, collections: collection ? [{ id: collection.id, name: collection.name, archived: collection.archived, viaParent: false }] : [] }, price: null, identity: null };
    }
    const key = JSON.stringify([region, slug]);
    if (!cache.has(key)) {
        const product = states[region]?.products[slug];
        const parentSlug = product?.parentSlug || event.parentSlug;
        const watched = Boolean(states[region]?.watchlist.includes(slug));
        const parentWatched = Boolean(parentSlug && states[region]?.watchlist.includes(parentSlug));
        const collections = db.prepare(`SELECT c.id,c.name,c.archived,m.slug FROM watch_collection_members m
      JOIN watch_collections c ON c.region=m.region AND c.id=m.collection_id WHERE m.region=? AND (m.slug=? OR m.slug=?) ORDER BY c.name`).all(region, slug || '', parentSlug || '');
        const unique = new Map();
        for (const item of collections) {
            if (!unique.has(item.id) || item.slug === slug)
                unique.set(item.id, { id: item.id, name: item.name, archived: Boolean(item.archived), viaParent: item.slug !== slug });
        }
        const exactPriceScope = Boolean(product) && (Boolean(product.variantId) || !Object.values(states[region].products).some(item => item.parentSlug === slug));
        cache.set(key, {
            current: { status: product ? product.unlisted ? 'Unlisted' : product.inStock ? 'In stock' : product.comingSoon ? 'Coming soon' : 'Sold out' : null,
                inStock: product ? Boolean(product.inStock && !product.unlisted) : null, price: product?.price || null, freshness: productFreshness(product, region) },
            watch: { watched, parentWatched, collections: [...unique.values()] },
            identity: { parentSlug: parentSlug || null, variantId: product?.variantId || null, variantTitle: product?.variantTitle || null, sku: product?.sku || null },
            exactPriceScope, targetPrice: watched ? watchRule(slug, region).targetPrice : null,
        });
    }
    const current = cache.get(key);
    const value = typeof event.priceValue === 'number' && Number.isFinite(event.priceValue) ? event.priceValue : priceValue(event.price);
    const identity = { parentSlug: event.parentSlug || current.identity.parentSlug, variantId: event.variantId || current.identity.variantId, variantTitle: event.variantTitle || current.identity.variantTitle, sku: event.sku || current.identity.sku };
    const exactPriceScope = current.exactPriceScope && (!event.variantId || event.variantId === current.identity.variantId);
    let low30 = null;
    const detected = new Date(event.detectedAt).getTime();
    if (exactPriceScope && value !== null && Number.isFinite(detected)) {
        const since = new Date(detected - 30 * 86400000).toISOString(), until = new Date(detected).toISOString();
        // End the window at this event; later bargains must not rewrite its comparison.
        const stats = db.prepare(`SELECT MIN(price_value) AS lowest,COUNT(price_value) AS samples,
      MIN(started_at) AS firstObservedAt, SUM(MAX(0,julianday(MIN(ended_at,?))-julianday(MAX(started_at,?))))*86400 AS observedSeconds
      FROM inventory_history WHERE region=? AND slug=? AND currency=? AND ended_at>=? AND started_at<=? AND price_value IS NOT NULL`).get(until, since, region, slug, REGIONS[region].currency, since, until);
        low30 = { ...stats, since, until, fullWindow: Boolean(stats.firstObservedAt && stats.firstObservedAt <= since && HISTORY_RETENTION_DAYS >= 30 && stats.observedSeconds > 0),
            isLowest: false };
        low30.isLowest = low30.fullWindow && stats.lowest !== null && value <= stats.lowest;
    }
    return { asOf: isoNow(), current: current.current, watch: current.watch, identity,
        price: { currency: REGIONS[region]?.currency || null, exactPriceScope, eventPrice: value, targetPrice: exactPriceScope ? current.targetPrice : null,
            targetDifference: exactPriceScope && value !== null && current.targetPrice !== null ? Math.round((value - current.targetPrice) * 100) / 100 : null, low30 } };
}
function activitySummary(filter, ceiling) {
    const difference = `COALESCE(json_extract(e.data_json,'$.priceDifference'),json_extract(e.data_json,'$.priceValue')-json_extract(e.data_json,'$.previousPriceValue'),CASE WHEN json_extract(e.data_json,'$.alertKind')='price_drop' THEN -1 END)`;
    const counts = db.prepare(`SELECT COUNT(*) AS total,
    SUM(e.type='restock') AS restocks,SUM(e.type='sold_out') AS soldOut,SUM(e.type='price_change') AS priceChanges,
    SUM(CASE WHEN e.type='price_change' AND ${difference}<0 THEN 1 ELSE 0 END) AS priceDrops,
    SUM(CASE WHEN e.type='price_change' AND ${difference}>0 THEN 1 ELSE 0 END) AS priceIncreases,
    SUM(e.type='status_change') AS statusChanges,SUM(e.type='restock_date') AS restockDates,SUM(e.type='new_product') AS newProducts,SUM(e.type='collection_ready') AS collectionReady
    FROM events e WHERE ${filter.where} AND e.rowid<=?`).get(...filter.parameters, ceiling);
    return { ...Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, Number(value) || 0])), timeZone: filter.filters.timeZone, asOf: isoNow() };
}
function enrichActivityEvents(events) {
    const eventIds = events.map((event) => event.id).filter(Boolean);
    const queueByEvent = new Map();
    const logsByEvent = new Map();
    if (eventIds.length) {
        for (let offset = 0; offset < eventIds.length; offset += 500) {
            const ids = eventIds.slice(offset, offset + 500);
            const placeholders = ids.map(() => '?').join(',');
            for (const row of db.prepare(`SELECT event_id,channel,status,attempts,max_attempts,next_attempt_at,last_error,updated_at FROM notification_queue WHERE event_id IN (${placeholders})`).all(...ids)) {
                if (!queueByEvent.has(row.event_id))
                    queueByEvent.set(row.event_id, []);
                queueByEvent.get(row.event_id).push(row);
            }
            for (const row of db.prepare(`SELECT event_id,channel,status,detail,created_at FROM notification_log WHERE event_id IN (${placeholders}) ORDER BY id DESC`).all(...ids)) {
                if (!logsByEvent.has(row.event_id))
                    logsByEvent.set(row.event_id, []);
                logsByEvent.get(row.event_id).push(row);
            }
        }
    }
    const contextCache = new Map();
    return events.map((event) => regionContext.run(event.region || DEFAULT_REGION, () => {
        const decision = notificationDecision(event);
        return { ...event, context: activityEventContext(event, contextCache), notificationDecision: decision, serverAlert: eventServerAlertSummary(event, decision, queueByEvent.get(event.id) || [], logsByEvent.get(event.id) || []) };
    }));
}
function activityQuery(url, { exportLimit = null } = {}) {
    const filter = activityFilterSql(url);
    const latest = db.prepare('SELECT rowid AS sequence,id FROM events ORDER BY rowid DESC LIMIT 1').get();
    let ceiling = Number(latest?.sequence || 0), anchor = latest?.id || '', snapshotReset = false;
    const requestedSnapshot = exportLimit ? null : url.searchParams.get('snapshot');
    if (requestedSnapshot !== null) {
        const match = /^(\d+):(.{0,200})$/.exec(requestedSnapshot);
        if (!match || !Number.isSafeInteger(Number(match[1])))
            throw new Error('Activity snapshot is invalid.');
        const sequence = Number(match[1]);
        if (sequence === 0 && !match[2] || db.prepare('SELECT id FROM events WHERE rowid=?').get(sequence)?.id === match[2]) {
            ceiling = sequence;
            anchor = match[2];
        }
        else
            snapshotReset = true; // Retention or a restore removed the reading boundary.
    }
    const snapshot = `${ceiling}:${anchor}`;
    const newCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM events e WHERE ${filter.where} AND e.rowid>?`).get(...filter.parameters, ceiling)?.count || 0);
    // A bounded, separately paginated range supplies arrivals above the page being read.
    // Validate both the row sequence and ID so a restore cannot silently reuse a cursor.
    let floor = 0;
    const after = exportLimit ? null : url.searchParams.get('after');
    if (after !== null) {
        const match = /^(\d+):(.{0,200})$/.exec(after);
        if (!match || !Number.isSafeInteger(Number(match[1])))
            throw new Error('Activity cursor is invalid.');
        const sequence = Number(match[1]);
        if (sequence <= ceiling && (sequence === 0 && !match[2] || db.prepare('SELECT id FROM events WHERE rowid=?').get(sequence)?.id === match[2]))
            floor = sequence;
        else
            snapshotReset = true;
    }
    const where = `${filter.where} AND e.rowid<=?${after !== null ? ' AND e.rowid>?' : ''}`;
    const parameters = [...filter.parameters, ceiling, ...(after !== null ? [floor] : [])];
    const count = Number(db.prepare(`SELECT COUNT(*) AS count FROM events e WHERE ${where}`).get(...parameters)?.count || 0);
    const requestedLimit = Number(url.searchParams.get('limit') || 20);
    const requestedPage = Number(url.searchParams.get('page') || 1);
    const limit = exportLimit || (Number.isInteger(requestedLimit) ? Math.min(100, Math.max(10, requestedLimit)) : 20);
    const pages = Math.max(1, Math.ceil(count / limit));
    const page = exportLimit ? 1 : Number.isInteger(requestedPage) ? Math.min(pages, Math.max(1, requestedPage)) : 1;
    const offset = exportLimit ? 0 : (page - 1) * limit;
    const rows = db.prepare(`SELECT e.data_json FROM events e WHERE ${where} ORDER BY e.detected_at DESC,e.id DESC LIMIT ? OFFSET ?`).all(...parameters, limit, offset);
    const events = enrichActivityEvents(rows.map((row) => safeJsonParse(row.data_json, null)).filter(Boolean));
    const summary = activitySummary(filter, after !== null ? ceiling : Number(latest?.sequence || 0));
    return { events, count, page, limit, pages, snapshot, newCount, snapshotReset, summary, filters: filter.filters, truncated: Boolean(exportLimit && count > exportLimit) };
}
function csvCell(value) {
    const text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    return `"${text.replaceAll('"', '""')}"`;
}
function activityCsv(events) {
    const columns = ['detectedAt', 'region', 'type', 'alertKind', 'name', 'slug', 'previousStatus', 'status', 'previousPrice', 'price', 'previousRestockEtaAt', 'restockEtaAt', 'delivery', 'confirmationPolicy', 'confirmationObservations'];
    const rows = events.map((event) => [event.detectedAt, event.region, event.type, event.alertKind, event.name, event.slug, event.previousStatus, event.status, event.previousPrice, event.price, event.previousRestockEtaAt, event.restockEtaAt, event.serverAlert?.state, event.confirmation?.policy, event.confirmation?.observations]);
    return `${columns.map(csvCell).join(',')}\r\n${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}
function backupFileForTest(input = {}) {
    const location = input.location === 'secondary' ? 'secondary' : 'primary';
    const directory = location === 'secondary' ? SECONDARY_BACKUP_DIR : BACKUP_DIR;
    if (!directory)
        throw new Error('The secondary backup destination is not configured.');
    const available = listBackups(directory);
    const requested = String(input.filename || '').trim();
    const backup = requested ? available.find((item) => item.name === path.basename(requested) && item.name === requested) : available[0];
    if (!backup)
        throw new Error(`No ${location} backup is available to test.`);
    return { ...backup, location };
}
function testBackupRestore(input = {}) {
    const backup = backupFileForTest(input);
    if (backup.name.endsWith('.sqlite3')) {
        const integrity = databaseIntegrity(backup.path);
        const target = new DatabaseSync(backup.path, { readOnly: true });
        try {
            const schema = Number(target.prepare('SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations').get()?.version || 0);
            const required = ['watchlist', 'products', 'events', 'settings'];
            const tables = new Set(target.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
            const missing = required.filter((name) => !tables.has(name));
            return { ok: integrity.ok && schema > 0 && schema <= DATABASE_SCHEMA_VERSION && !missing.length, testedAt: isoNow(), filename: backup.name, location: backup.location, format: 'sqlite', integrity, schemaVersion: schema, compatible: schema > 0 && schema <= DATABASE_SCHEMA_VERSION, missingTables: missing, size: backup.size };
        }
        finally {
            target.close();
        }
    }
    const wrapper = safeJsonParse(fs.readFileSync(backup.path, 'utf8'), null);
    const encrypted = wrapper?.format === 'GearBeaconEncryptedBackup';
    const passphrase = input.passphrase || (backup.location === 'secondary' ? storedSecrets().secondaryBackupPassphrase : '');
    const snapshot = decryptSnapshot(wrapper, passphrase);
    const preview = previewSnapshot(snapshot);
    return { ok: true, testedAt: isoNow(), filename: backup.name, location: backup.location, format: encrypted ? 'encrypted-json' : 'json', encrypted, size: backup.size, preview };
}
function diagnosticItem(id, label, status, detail, action = null) {
    return { id, label, status, detail, ...(action ? { action } : {}) };
}
async function runDiagnostics({ network = true } = {}) {
    const checks = [];
    const integrity = databaseIntegrity();
    checks.push(diagnosticItem('database', 'Database integrity', integrity.ok ? 'pass' : 'fail', integrity.ok ? 'SQLite integrity check returned OK.' : integrity.messages.join('; '), 'data'));
    try {
        fs.accessSync(USER_DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
        fs.accessSync(BACKUP_DIR, fs.constants.R_OK | fs.constants.W_OK);
        checks.push(diagnosticItem('storage-write', 'Data and backup access', 'pass', 'The process can read and write both primary directories.', 'data'));
    }
    catch (err) {
        checks.push(diagnosticItem('storage-write', 'Data and backup access', 'fail', String(err?.message || err), 'data'));
    }
    try {
        const key = secretKey();
        if (getSetting('encrypted_notification_secrets', ''))
            storedSecrets();
        checks.push(diagnosticItem('secret-key', 'Local encryption key', key.length === 32 ? 'pass' : 'fail', 'The separate key file is readable and saved credentials can be decrypted.', 'notifications'));
    }
    catch (err) {
        checks.push(diagnosticItem('secret-key', 'Local encryption key', 'fail', String(err?.message || err), 'notifications'));
    }
    try {
        const tested = testBackupRestore({ location: 'primary' });
        checks.push(diagnosticItem('restore', 'Latest primary backup', tested.ok ? 'pass' : 'fail', tested.ok ? `${tested.filename} passed a non-destructive restore-read test.` : `${tested.filename} is not compatible or complete.`, 'data'));
    }
    catch (err) {
        checks.push(diagnosticItem('restore', 'Latest primary backup', 'warn', String(err?.message || err), 'data'));
    }
    if (SECONDARY_BACKUP_DIR) {
        try {
            ensureSecondaryBackupDirectory();
            const same = backupLocationsShareDevice();
            checks.push(diagnosticItem('secondary', 'Secondary recovery destination', same ? 'warn' : 'pass', same ? 'The destination is writable but appears to use the same storage device as the primary database.' : 'The destination is writable and appears to use separate storage.', 'data'));
            try {
                const tested = testBackupRestore({ location: 'secondary' });
                checks.push(diagnosticItem('secondary-restore', 'Latest secondary recovery copy', tested.ok ? 'pass' : 'fail', tested.ok ? `${tested.filename} passed its restore-read test.` : 'The latest secondary recovery copy failed validation.', 'data'));
            }
            catch (err) {
                checks.push(diagnosticItem('secondary-restore', 'Latest secondary recovery copy', 'warn', String(err?.message || err), 'data'));
            }
        }
        catch (err) {
            checks.push(diagnosticItem('secondary', 'Secondary recovery destination', 'fail', String(err?.message || err), 'data'));
        }
    }
    else
        checks.push(diagnosticItem('secondary', 'Secondary recovery destination', 'warn', 'No secondary destination is configured. Primary backups remain on the GearBeacon data filesystem.', 'data'));
    const storage = dataInfo();
    checks.push(diagnosticItem('disk', 'Free storage', storage.freeSpace === null ? 'warn' : storage.freeSpace >= 1024 * 1024 * 1024 ? 'pass' : 'fail', storage.freeSpace === null ? 'Free-space reporting is unavailable on this platform.' : `${Math.round(storage.freeSpace / 1024 / 1024)} MB is available.`, 'data'));
    const queue = notificationQueueSummary();
    checks.push(diagnosticItem('delivery', 'Notification queue', queue.failed ? 'fail' : 'pass', queue.failed ? `${queue.failed} delivery job${queue.failed === 1 ? '' : 's'} exhausted the retry limit.` : `${queue.pending + queue.processing} jobs pending; no terminal failures.`, 'notifications'));
    for (const region of ACTIVE_REGIONS) {
        const current = monitors[region];
        let status = monitoring.health(current, staleAfterSeconds()).ok ? 'pass' : 'warn';
        let detail = current.lastSuccessAt ? `Last successful catalog check: ${current.lastSuccessAt}.` : 'This region has not completed a successful catalog check.';
        if (network && !MOCK_MODE) {
            try {
                const response = await regionContext.run(region, () => fetchWithTimeout(`${REGIONS[region].origin}/${REGIONS[region].path}`, { headers: HEADERS }, 8000));
                if (!response.ok)
                    throw storeHttpError(response, 'Store reachability probe');
                try {
                    await response.body?.cancel();
                }
                catch { }
                status = 'pass';
                detail = 'DNS, TLS, and the UniFi Store endpoint responded successfully.';
            }
            catch (err) {
                status = 'fail';
                detail = String(err?.message || err);
            }
        }
        else if (MOCK_MODE) {
            status = 'pass';
            detail = 'Mock catalog endpoint is available.';
        }
        if (status !== 'fail' && !monitoring.health(current, staleAfterSeconds()).ok) {
            status = 'warn';
            detail = 'Waiting for a complete, recent catalog. ' + detail;
        }
        checks.push(diagnosticItem(`store-${region}`, `${REGIONS[region].label} store`, status, detail));
    }
    for (const warning of securityWarnings())
        checks.push(diagnosticItem(`security-${warning.code}`, 'Access configuration', warning.severity === 'high' ? 'fail' : 'warn', warning.message, warning.settingsTab));
    const failed = checks.filter((item) => item.status === 'fail').length;
    const warned = checks.filter((item) => item.status === 'warn').length;
    const result = { ok: failed === 0, generatedAt: isoNow(), summary: { status: failed ? 'fail' : warned ? 'warn' : 'pass', failed, warned, passed: checks.length - failed - warned }, checks };
    writeAppLog(failed ? 'error' : warned ? 'warn' : 'info', 'diagnostics', 'Owner ran installation diagnostics.', result.summary);
    return result;
}
function scrubSupportValue(value, key = '') {
    if (/password|secret|token|credential|session|cookie|authorization|path$|directory$|dir$/i.test(key))
        return '[redacted]';
    if (/^(?:remoteAddress|address|ip|host|hostname|forwardedFor)$/i.test(key))
        return '[redacted]';
    if (/^(?:name|slug|slugs|sku|variantId|variantSlug|variantTitle|variantKeys|parentSlug|sourceSlug|watchlist|watchRules|collections|collectionName|collectionId|readiness|inventoryHistory|candidate|product|products|productHistory)$/i.test(key))
        return '[redacted]';
    if (Array.isArray(value))
        return value.map((item) => scrubSupportValue(item));
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubSupportValue(item, name)]));
    if (typeof value === 'string')
        return value
            .replace(/; delayed alert context: [\s\S]*/, '; delayed alert context: [redacted]')
            .replace(/(bearer\s+)[^\s,;]+/ig, '$1[redacted]')
            .replace(/(password|secret|token|authorization)(["'=:\s]+)[^\s,"'}]+/ig, '$1$2[redacted]')
            .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/ig, '[url redacted]')
            .replace(/\b[A-Z]:\\(?:[^\\\r\n]+\\)*[^\\\r\n]*/ig, '[local path redacted]')
            .replace(/(^|[\s("'=])\/(?:Users|home|var|data|mnt|srv|opt|tmp|private|Library)(?:\/[^\s"',;)}]+)*/g, '$1[local path redacted]')
            .replace(/(?<![\w:])\[?(?:[a-f\d]{0,4}:){2,}[a-f\d:.]*(?:%[\w.-]+)?\]?/ig, (candidate) => net.isIP(candidate.replace(/^\[|\]$/g, '').replace(/\.+$/, '').split('%')[0]) ? '[address redacted]' : candidate)
            .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[address redacted]')
            .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/ig, '[address redacted]');
    return value;
}
function supportBundle() {
    const config = storedAppConfig();
    const safeConfig = {
        ...config,
        bindHost: '[redacted]',
        publicBaseUrl: config.publicBaseUrl ? '[configured]' : '',
        allowedOrigins: (config.allowedOrigins || []).length ? [`${config.allowedOrigins.length} configured`] : [],
        secondaryBackupDir: config.secondaryBackupDir ? '[configured]' : '',
        ntfyBaseUrl: config.ntfyBaseUrl ? '[configured]' : '',
        ntfyTopic: config.ntfyTopic ? '[configured]' : '',
        gotifyBaseUrl: config.gotifyBaseUrl ? '[configured]' : '',
        smtpHost: config.smtpHost ? '[configured]' : '',
        smtpUser: config.smtpUser ? '[configured]' : '',
        smtpFrom: config.smtpFrom ? '[configured]' : '',
        smtpTo: (config.smtpTo || []).length ? ['[configured]'] : [],
    };
    const logs = db.prepare('SELECT level,source,message,detail_json,created_at FROM app_log ORDER BY id DESC LIMIT 500').all().map((row) => ({ ...row, detail: safeJsonParse(row.detail_json, null), detail_json: undefined }));
    return scrubSupportValue({
        format: 'GearBeaconSupportBundle', formatVersion: 1, generatedAt: isoNow(),
        note: 'Secrets, credentials, sessions, recipient addresses, notification destinations, and product/watch/collection data are excluded or redacted.',
        runtime: operationsSummary().runtime,
        configuration: safeConfig,
        operations: operationsSummary(),
        data: { ...dataInfo(), databasePath: '[local path redacted]', userDataDir: '[local path redacted]', backupDir: '[local path redacted]' },
        logs,
    });
}
function updatePreparation() {
    for (const region of ACTIVE_REGIONS)
        flushState(region);
    const backup = createDatabaseBackup(`pre-update-${APP_VERSION}`);
    const docker = Boolean(process.env.GEARBEACON_IMAGE || BUILD_INFO.image);
    const commands = {
        win32: `.\\update-windows.ps1 -Version <new-version> -BackupConfirmed${PORT === 8787 ? '' : ` -Port ${PORT}`}`,
        darwin: `./update-mac-linux.sh <new-version> --backup-confirmed${PORT === 8787 ? '' : ` --port ${PORT}`}`,
        linux: `./update-mac-linux.sh <new-version> --backup-confirmed${PORT === 8787 ? '' : ` --port ${PORT}`}`,
        docker: './update-docker.sh <new-version> --backup-confirmed',
    };
    writeAppLog('info', 'updates', 'Owner prepared a validated pre-update backup.', { backup: backup?.filename });
    return {
        ok: true,
        backup,
        command: docker ? commands.docker : commands[process.platform] || null,
        dockerCommand: commands.docker,
        warning: docker
            ? 'Review the release notes. Run the Docker helper from the Compose project directory on the host.'
            : 'GearBeacon will never install an update silently. Review the release notes, stop the service, and run the matching helper yourself.',
        rollback: 'Stop GearBeacon, restore a validated pre-update SQLite file compatible with the previous version and its matching secrets.key, then reinstall that version and verify startup. Never start an older application against a migrated database.',
    };
}
function exportSnapshot() {
    for (const region of ACTIVE_REGIONS)
        flushState(region);
    const settings = {};
    if (tableExists('settings')) {
        for (const row of db.prepare('SELECT key,value FROM settings').all()) {
            if (!/password|secret|token|credential|session|^owner_(?:security_policy|totp(?:_pending)?)$|^notification_private_hosts$/i.test(row.key))
                settings[row.key] = row.value;
        }
    }
    const regionData = {};
    for (const region of ACTIVE_REGIONS) {
        const watchRules = {};
        for (const row of db.prepare('SELECT slug,rule_json FROM watch_rules WHERE region=?').all(region))
            watchRules[row.slug] = normalizeWatchRule(safeJsonParse(row.rule_json, {}));
        const watchCreatedAt = {};
        for (const row of db.prepare('SELECT slug,created_at FROM watchlist WHERE region=?').all(region))
            watchCreatedAt[row.slug] = row.created_at;
        regionData[region] = {
            watchlist: [...states[region].watchlist],
            watchCreatedAt,
            products: states[region].products,
            events: db.prepare('SELECT data_json FROM events WHERE region=? ORDER BY detected_at').all(region)
                .map((row) => safeJsonParse(row.data_json, null)).filter(Boolean),
            watchRules,
            collections: watchCollections(region).map(({ readiness, pricing, planning, alertSummary, ...collection }) => collection),
            monitoringCoverage: db.prepare('SELECT started_at AS startedAt,ended_at AS endedAt,checks FROM monitor_coverage WHERE region=? ORDER BY started_at,id').all(region),
            inventoryHistory: db.prepare('SELECT slug,started_at AS startedAt,ended_at AS endedAt,status,in_stock AS inStock,price_text AS price,price_value AS priceValue,currency FROM inventory_history WHERE region=? ORDER BY slug,started_at,id').all(region).map((row) => ({ ...row, inStock: Boolean(row.inStock) })),
            conditionState: db.prepare('SELECT slug,matched FROM watch_condition_state WHERE region=?').all(region),
            productHistory: db.prepare(`SELECT slug,observed_at AS observedAt,change_type AS changeType,status,in_stock AS inStock,price_text AS price,price_value AS priceValue
        FROM product_observations WHERE region=? ORDER BY observed_at`).all(region).map((row) => ({ ...row, inStock: Boolean(row.inStock) })),
        };
    }
    return {
        format: 'GearBeaconBackup',
        formatVersion: 10,
        exportedAt: isoNow(),
        appVersion: APP_VERSION,
        schemaVersion: schemaVersion(),
        defaultRegion: DEFAULT_REGION,
        activeRegions: [...ACTIVE_REGIONS],
        regions: regionData,
        autoBuy: autoBuy.exportData(),
        settings,
    };
}
function encryptSnapshot(snapshot, passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length < 12)
        throw new Error('Export passphrase must be at least 12 characters.');
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(passphrase, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot), 'utf8'), cipher.final()]);
    return {
        format: 'GearBeaconEncryptedBackup',
        formatVersion: 1,
        encryption: 'AES-256-GCM',
        keyDerivation: 'scrypt',
        salt: salt.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: ciphertext.toString('base64'),
    };
}
function decryptSnapshot(wrapper, passphrase) {
    if (wrapper?.format !== 'GearBeaconEncryptedBackup')
        return wrapper;
    if (typeof passphrase !== 'string' || !passphrase)
        throw new Error('This backup is encrypted. Enter its passphrase.');
    try {
        const salt = Buffer.from(String(wrapper.salt || ''), 'base64');
        const iv = Buffer.from(String(wrapper.iv || ''), 'base64');
        const tag = Buffer.from(String(wrapper.tag || ''), 'base64');
        const ciphertext = Buffer.from(String(wrapper.data || ''), 'base64');
        const key = crypto.scryptSync(passphrase, salt, 32);
        const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8'));
    }
    catch {
        throw new Error('The backup passphrase is incorrect or the encrypted file is damaged.');
    }
}
function normalizeImportedSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object')
        throw new Error('Backup file is not valid JSON data.');
    const isBackup = snapshot.format === 'GearBeaconBackup';
    const isLegacy = !snapshot.format && (Array.isArray(snapshot.watchlist) || snapshot.products || Array.isArray(snapshot.events));
    if (!isBackup && !isLegacy)
        throw new Error('This file is not a GearBeacon backup or legacy GearBeacon state file.');
    if (isBackup && Number(snapshot.formatVersion || 0) > 10)
        throw new Error(`This backup format (${snapshot.formatVersion}) is newer than GearBeacon ${APP_VERSION} supports.`);
    validateBackupShape(snapshot, Object.keys(REGIONS));
    if (snapshot.settings?.app_config !== undefined) {
        const config = safeJsonParse(snapshot.settings.app_config, null);
        if (!config || typeof config !== 'object' || Array.isArray(config))
            throw new Error('Invalid application settings in backup.');
        normalizeAppConfig(config, DEFAULT_APP_CONFIG);
    }
    autoBuy.validateImport(snapshot.autoBuy);
    const normalizeRegion = (value) => ({
        watchlist: Array.isArray(value?.watchlist) ? value.watchlist.map(String).filter(Boolean) : [],
        watchCreatedAt: value?.watchCreatedAt && typeof value.watchCreatedAt === 'object' && !Array.isArray(value.watchCreatedAt) ? value.watchCreatedAt : {},
        products: value?.products && typeof value.products === 'object' && !Array.isArray(value.products) ? value.products : {},
        events: Array.isArray(value?.events) ? value.events : [],
        watchRules: value?.watchRules && typeof value.watchRules === 'object' && !Array.isArray(value.watchRules) ? value.watchRules : {},
        collections: Array.isArray(value?.collections) ? value.collections : [],
        conditionState: Array.isArray(value?.conditionState) ? value.conditionState : [],
        monitoringCoverage: value?.monitoringCoverage ?? [],
        inventoryHistory: value?.inventoryHistory ?? [],
        productHistory: Array.isArray(value?.productHistory) ? value.productHistory : [],
    });
    const regions = {};
    if (snapshot.regions && typeof snapshot.regions === 'object' && !Array.isArray(snapshot.regions)) {
        for (const [region, value] of Object.entries(snapshot.regions)) {
            if (REGIONS[region])
                regions[region] = normalizeRegion(value);
        }
    }
    else {
        const region = REGIONS[snapshot.region] ? snapshot.region : currentRegion();
        regions[region] = normalizeRegion(snapshot);
    }
    validateSnapshotProducts(regions);
    validateSnapshotCollections(regions);
    validateSnapshotInsights(regions);
    return {
        regions,
        settings: snapshot.settings && typeof snapshot.settings === 'object' && !Array.isArray(snapshot.settings) ? snapshot.settings : {},
    };
}
function validateSnapshotProducts(regions) {
    const text = (value, limit = 1000) => typeof value === 'string' && value.length > 0 && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value);
    for (const [region, value] of Object.entries(regions)) {
        for (const [slug, product] of Object.entries(value.products)) {
            if (!product || typeof product !== 'object' || Array.isArray(product) || !text(slug, 500) || product.slug !== slug
                || !text(product.name) || !text(product.category) || !text(product.status, 100) || typeof product.inStock !== 'boolean'
                || (product.region !== undefined && product.region !== region))
                throw new Error('Backup contains an invalid product identity or availability.');
            for (const key of ['comingSoon', 'unlisted'])
                if (product[key] !== undefined && typeof product[key] !== 'boolean')
                    throw new Error('Backup contains invalid product flags.');
            for (const key of ['price', 'variantId', 'variantSlug', 'variantTitle', 'sku', 'parentSlug']) {
                if (product[key] != null && typeof product[key] !== 'string')
                    throw new Error('Backup contains invalid product details.');
            }
            for (const key of ['lastSeenAt', 'lastChangedAt', 'firstDiscoveredAt', 'restockEtaAt', 'soldOutAt']) {
                if (product[key] != null && (typeof product[key] !== 'string' || !Number.isFinite(Date.parse(product[key]))))
                    throw new Error('Backup contains invalid product timestamps.');
            }
            for (const key of ['url', 'imageUrl']) {
                if (product[key] == null)
                    continue;
                try {
                    if (typeof product[key] !== 'string')
                        throw new Error();
                    const url = new URL(product[key]);
                    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
                        throw new Error();
                }
                catch {
                    throw new Error('Backup contains an invalid product URL.');
                }
            }
            if (product.parentSlug != null && (!text(product.parentSlug, 500) || !Object.hasOwn(value.products, product.parentSlug)))
                throw new Error('Backup contains an unknown product parent.');
            if (product.variantKeys !== undefined && (!Array.isArray(product.variantKeys) || product.variantKeys.some(key => typeof key !== 'string' || !Object.hasOwn(value.products, key))))
                throw new Error('Backup contains invalid product variants.');
        }
    }
}
function validateSnapshotCollections(regions) {
    // Preview and restore both validate before making any changes to a region.
    for (const regionState of Object.values(regions)) {
        if (regionState.collections.length > 50)
            throw new Error('A region can contain at most 50 collections.');
        const names = new Set();
        const ids = new Set();
        for (const collection of regionState.collections) {
            if (!collection || typeof collection !== 'object')
                throw new Error('Backup contains an invalid collection.');
            collection.name = collectionName(collection.name);
            if (!/^[a-z0-9-]{1,80}$/i.test(collection.id || '') || ids.has(collection.id) || names.has(collection.name.toLowerCase()))
                throw new Error('Backup contains invalid or duplicate collections.');
            if (!Array.isArray(collection.slugs) || collection.slugs.some((slug) => typeof slug !== 'string' || !regionState.watchlist.includes(slug)))
                throw new Error('Backup collection contains an unknown watch.');
            ids.add(collection.id);
            names.add(collection.name.toLowerCase());
            if (collection.notifyReady !== undefined && typeof collection.notifyReady !== 'boolean')
                throw new Error('Backup contains invalid collection notification settings.');
            if (collection.readyState !== undefined && ![null, 0, 1].includes(collection.readyState))
                throw new Error('Backup contains invalid collection alert state.');
            if (collection.archived !== undefined && typeof collection.archived !== 'boolean')
                throw new Error('Backup contains an invalid collection archive setting.');
            Object.assign(collection, normalizeAlertDelivery(collection));
            collection.budget = collectionMoney(collection.budget === undefined ? null : collection.budget, 'Collection budget');
            if (collection.alertsOnly !== undefined && typeof collection.alertsOnly !== 'boolean')
                throw new Error('Backup contains an invalid collection alert mode.');
            if (collection.budgetRequired !== undefined && typeof collection.budgetRequired !== 'boolean')
                throw new Error('Backup contains an invalid collection budget alert setting.');
            if (collection.slugs.length > 1000)
                throw new Error('A collection can contain at most 1000 items.');
            const memberSlugs = [...new Set(collection.slugs)];
            if (collection.items === undefined)
                collection.items = memberSlugs.map((slug) => ({ slug, quantity: 1, purchasedQuantity: regionState.watchRules[slug]?.purchasedAt ? 1 : 0, paidTotal: null }));
            if (!Array.isArray(collection.items) || collection.items.length !== memberSlugs.length)
                throw new Error('Backup collection item plans do not match its members.');
            const itemSlugs = new Set();
            collection.items = collection.items.map((item) => {
                if (!item || !memberSlugs.includes(item.slug) || itemSlugs.has(item.slug))
                    throw new Error('Backup contains an unknown or duplicate collection item.');
                itemSlugs.add(item.slug);
                return { slug: item.slug, ...normalizeCollectionItem(item) };
            });
        }
        for (const rule of Object.values(regionState.watchRules))
            normalizeWatchRule(rule);
    }
}
function validateSnapshotInsights(regions) {
    const validTime = (value) => typeof value === 'string' && !Number.isNaN(new Date(value).valueOf()) && new Date(value).toISOString() === value;
    for (const [region, value] of Object.entries(regions)) {
        for (const key of ['monitoringCoverage', 'inventoryHistory']) {
            if (!Array.isArray(value[key]) || value[key].length > 100000)
                throw new Error('Backup contains too many or invalid insight intervals.');
            const ends = new Map();
            for (const row of value[key]) {
                if (!row || !validTime(row.startedAt) || !validTime(row.endedAt) || row.startedAt > row.endedAt || new Date(row.endedAt).getTime() > Date.now() + 60000)
                    throw new Error('Backup contains invalid insight timestamps.');
                const identity = key === 'inventoryHistory' ? row.slug : region;
                if (ends.has(identity) && row.startedAt < ends.get(identity))
                    throw new Error('Backup insight intervals overlap or are out of order.');
                ends.set(identity, row.endedAt);
                if (key === 'monitoringCoverage') {
                    if (!Number.isSafeInteger(row.checks) || row.checks < 1)
                        throw new Error('Backup contains an invalid monitoring check count.');
                }
                else if (typeof row.slug !== 'string' || !Object.hasOwn(value.products, row.slug) || (typeof row.status !== 'string' || !row.status || row.status.length > 100 || /[\x00-\x1f\x7f]/.test(row.status)) || typeof row.inStock !== 'boolean' || row.currency !== REGIONS[region].currency || (row.price !== null && (typeof row.price !== 'string' || row.price.length > 100)) || (row.priceValue !== null && (typeof row.priceValue !== 'number' || !Number.isFinite(row.priceValue) || row.priceValue < 0)))
                    throw new Error('Backup contains invalid product insight values.');
            }
        }
    }
}
function importSnapshot(snapshot) {
    const normalized = normalizeImportedSnapshot(snapshot);
    const importedRegions = Object.keys(normalized.regions).filter((region) => ACTIVE_REGIONS.includes(region));
    if (!importedRegions.length)
        throw new Error(`This backup does not contain any configured region (${ACTIVE_REGIONS.join(', ')}).`);
    for (const region of ACTIVE_REGIONS)
        flushState(region);
    const safety = createDatabaseBackup('pre-import');
    let watchCount = 0;
    let eventCount = 0;
    const previousStates = new Map(importedRegions.map((region) => [region, states[region]]));
    const previousPairing = autoBuy.pairingForRollback();
    let importedConfig = null;
    let importedSecrets = null;
    db.exec('BEGIN IMMEDIATE');
    try {
        for (const [region, regionState] of Object.entries(normalized.regions)) {
            if (!ACTIVE_REGIONS.includes(region))
                continue;
            db.prepare('DELETE FROM pending_transitions WHERE region=?').run(region);
            db.prepare('DELETE FROM notification_cooldowns WHERE region=? AND slug NOT LIKE ?').run(region, 'operational:%');
            db.prepare(`UPDATE notification_queue SET status='cancelled',last_error='Region restored from backup.',updated_at=?
      WHERE region=? AND status IN ('pending','failed','processing') AND json_extract(payload_json,'$.type') NOT IN ('operational','test')`).run(isoNow(), region);
            persistState(regionState, region, { replaceEvents: true });
            const restoreWatchCreatedAt = db.prepare('UPDATE watchlist SET created_at=? WHERE region=? AND slug=?');
            for (const [slug, createdAt] of Object.entries(regionState.watchCreatedAt || {})) {
                const parsed = new Date(String(createdAt));
                if (regionState.watchlist.includes(slug) && !Number.isNaN(parsed.valueOf()))
                    restoreWatchCreatedAt.run(parsed.toISOString(), region, slug);
            }
            db.prepare('DELETE FROM watch_rules WHERE region=?').run(region);
            for (const [slug, rule] of Object.entries(regionState.watchRules || {}))
                saveWatchRule(String(slug), rule, region);
            db.prepare('DELETE FROM watch_collections WHERE region=?').run(region);
            for (const collection of regionState.collections) {
                const createdAt = collection.createdAt && !Number.isNaN(new Date(collection.createdAt).valueOf()) ? new Date(collection.createdAt).toISOString() : isoNow();
                db.prepare('INSERT INTO watch_collections(region,id,name,created_at,notify_ready,ready_state,budget,alerts_only,archived,budget_required,delivery_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(region, collection.id, collection.name, createdAt, collection.notifyReady ? 1 : 0, collection.readyState ?? null, collection.budget, collection.alertsOnly ? 1 : 0, collection.archived ? 1 : 0, collection.budgetRequired ? 1 : 0, JSON.stringify(normalizeAlertDelivery(collection)));
                for (const item of collection.items)
                    db.prepare('INSERT INTO watch_collection_members(region,collection_id,slug,quantity,purchased_quantity,paid_total) VALUES(?,?,?,?,?,?)').run(region, collection.id, item.slug, item.quantity, item.purchasedQuantity, item.paidTotal);
            }
            db.prepare('DELETE FROM watch_condition_state WHERE region=?').run(region);
            for (const item of regionState.conditionState)
                if (regionState.watchlist.includes(item?.slug)) {
                    db.prepare('INSERT OR REPLACE INTO watch_condition_state(region,slug,matched) VALUES(?,?,?)').run(region, item.slug, item.matched ? 1 : 0);
                }
            db.prepare('DELETE FROM product_observations WHERE region=?').run(region);
            const addHistory = db.prepare(`INSERT INTO product_observations(region,slug,observed_at,change_type,status,in_stock,price_text,price_value) VALUES(?,?,?,?,?,?,?,?)`);
            for (const item of regionState.productHistory || []) {
                const observed = new Date(item.observedAt);
                if (Number.isNaN(observed.valueOf()))
                    continue;
                addHistory.run(region, String(item.slug), observed.toISOString(), String(item.changeType || 'imported').slice(0, 80), item.status ? String(item.status) : null, item.inStock ? 1 : 0, item.price ? String(item.price) : null, priceValue(item.priceValue ?? item.price));
            }
            states[region] = loadState(region);
            db.prepare('DELETE FROM monitor_coverage WHERE region=?').run(region);
            db.prepare('DELETE FROM inventory_history WHERE region=?').run(region);
            const addCoverage = db.prepare('INSERT INTO monitor_coverage(region,started_at,ended_at,checks) VALUES(?,?,?,?)');
            const addInventory = db.prepare('INSERT INTO inventory_history(region,slug,started_at,ended_at,status,in_stock,price_text,price_value,currency) VALUES(?,?,?,?,?,?,?,?,?)');
            for (const row of regionState.monitoringCoverage)
                addCoverage.run(region, row.startedAt, row.endedAt, row.checks);
            for (const row of regionState.inventoryHistory)
                addInventory.run(region, row.slug, row.startedAt, row.endedAt, row.status, row.inStock ? 1 : 0, row.price, row.priceValue, row.currency);
            watchCount += states[region].watchlist.length;
            eventCount += Number(db.prepare('SELECT COUNT(*) AS count FROM events WHERE region=?').get(region).count);
        }
        if (tableExists('settings')) {
            const importedKeys = new Set(Object.keys(normalized.settings));
            const remove = db.prepare('DELETE FROM settings WHERE key=?');
            for (const row of db.prepare('SELECT key FROM settings').all()) {
                if (!/password|secret|token|credential|session|^owner_(?:security_policy|totp(?:_pending)?)$|^notification_private_hosts$/i.test(row.key) && !importedKeys.has(row.key))
                    remove.run(row.key);
            }
            const put = db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`);
            for (const [key, value] of Object.entries(normalized.settings)) {
                if (!/password|secret|token|credential|session|^owner_(?:security_policy|totp(?:_pending)?)$|^notification_private_hosts$/i.test(key))
                    put.run(String(key), String(value), isoNow());
            }
            importedConfig = storedAppConfig();
            importedSecrets = storedSecrets();
        }
        autoBuy.importData(snapshot.autoBuy);
        setMeta('last_import_at', isoNow());
        db.exec('COMMIT');
    }
    catch (err) {
        try {
            db.exec('ROLLBACK');
        }
        catch { }
        for (const [region, previous] of previousStates)
            states[region] = previous;
        autoBuy.restorePairingAfterRollback(previousPairing);
        throw err;
    }
    for (const region of importedRegions) {
        coverageSessions.delete(region);
        Object.assign(monitors[region], { pendingChanges: 0, catalogHealth: 'starting', lastSuccessAt: null, partialErrors: [], consecutiveFailures: 0, lastError: null });
        monitors[region].productCount = Object.values(states[region].products).filter((product) => !product.variantId).length;
    }
    if (importedConfig) {
        applyAppConfig(importedConfig, importedSecrets);
        scheduleBackups();
        for (const region of ACTIVE_REGIONS)
            regionContext.run(region, scheduleMonitor);
    }
    return { ok: true, watchCount, eventCount, importedRegions, safetyBackup: safety, configuration: appConfigurationForApi(), preferences: notificationPreferences() };
}
function previewSnapshot(snapshot) {
    const normalized = normalizeImportedSnapshot(snapshot);
    const regions = Object.entries(normalized.regions).map(([region, value]) => ({
        region,
        configured: ACTIVE_REGIONS.includes(region),
        watchCount: value.watchlist.length,
        productCount: Object.keys(value.products).length,
        eventCount: value.events.length,
        historyCount: value.productHistory.length,
        insightCount: value.inventoryHistory.length,
        coverageCount: value.monitoringCoverage.length,
        collectionCount: value.collections.length,
        variantWatchCount: value.watchlist.filter((slug) => value.products[slug]?.variantId).length,
        purchasedCount: value.watchlist.filter((slug) => value.watchRules[slug]?.purchasedAt).length,
    }));
    return { ok: true, regions, willImport: regions.filter((item) => item.configured).map((item) => item.region) };
}
function compareVersions(a, b) {
    const pa = String(a || '0').replace(/^v/i, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
    const pb = String(b || '0').replace(/^v/i, '').split('.').map((x) => Number.parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const diff = (pa[i] || 0) - (pb[i] || 0);
        if (diff)
            return diff;
    }
    return 0;
}
function releaseVersion(value) {
    const version = String(value || '').replace(/^v/, '');
    if (version.length > 128)
        return null;
    const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
    if (!match || match.slice(1, 4).some(part => !Number.isSafeInteger(Number(part))))
        return null;
    const pre = match[4] ? match[4].split('.') : [];
    if (pre.some(part => /^0\d+$/.test(part)))
        return null;
    return { version, core: match.slice(1, 4).map(Number), pre };
}
function compareReleaseVersions(a, b) {
    const left = releaseVersion(a), right = releaseVersion(b);
    if (!left || !right)
        throw new Error('Invalid release version.');
    for (let index = 0; index < 3; index++)
        if (left.core[index] !== right.core[index])
            return Math.sign(left.core[index] - right.core[index]);
    if (!left.pre.length || !right.pre.length)
        return Number(!left.pre.length) - Number(!right.pre.length);
    for (let index = 0; index < Math.max(left.pre.length, right.pre.length); index++) {
        const x = left.pre[index], y = right.pre[index];
        if (x === y)
            continue;
        if (x === undefined || y === undefined)
            return x === undefined ? -1 : 1;
        const numericX = /^\d+$/.test(x), numericY = /^\d+$/.test(y);
        if (numericX !== numericY)
            return numericX ? -1 : 1;
        if (numericX && x.length !== y.length)
            return Math.sign(x.length - y.length);
        return x < y ? -1 : 1;
    }
    return 0;
}
function runningBuildIdentity() {
    const override = String(process.env.GEARBEACON_UPDATE_CHANNEL || 'auto').trim().toLowerCase();
    if (!['auto', 'main', 'dev'].includes(override))
        throw new Error('GEARBEACON_UPDATE_CHANNEL must be auto, main, or dev.');
    const validCommit = value => /^[a-f0-9]{40}$/i.test(String(value || '')) ? String(value).toLowerCase() : null;
    const git = args => {
        if (runningAsSea || !fs.existsSync(path.join(PROJECT_ROOT, '.git')))
            return '';
        try {
            return execFileSync('git', args, { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 2000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        }
        catch {
            return '';
        }
    };
    const branch = git(['symbolic-ref', '--short', 'HEAD']);
    const taggedVersion = git(['tag', '--points-at', 'HEAD']).split('\n').map(releaseVersion).find(value => value?.core.join('.') === APP_VERSION);
    const imageTag = String(process.env.GEARBEACON_IMAGE || '').split(':').at(-1);
    const packaged = releaseVersion(process.env.GEARBEACON_PACKAGE_VERSION || BUILD_INFO.packageVersion || imageTag);
    const version = packaged?.core.join('.') === APP_VERSION ? packaged.version : taggedVersion?.version || APP_VERSION;
    const recorded = String(process.env.GEARBEACON_BUILD_BRANCH || BUILD_INFO.branch || '');
    const channel = override !== 'auto' ? override : ['main', 'dev'].includes(branch) ? branch : ['main', 'dev'].includes(recorded) ? recorded
        : releaseVersion(version)?.pre.length || imageTag === 'dev' ? 'dev' : 'main';
    return { channel, version, commit: validCommit(git(['rev-parse', 'HEAD'])) || validCommit(process.env.GEARBEACON_BUILD_COMMIT) || validCommit(BUILD_INFO.commit) };
}
function releaseLink(value) {
    try {
        const url = new URL(value);
        return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
    }
    catch {
        return null;
    }
}
function normalizeReleasePayload(payload, source) {
    if (!payload || typeof payload !== 'object' || payload.draft)
        return null;
    const version = releaseVersion(payload.latestVersion || payload.tag_name);
    if (!version)
        return null;
    const prerelease = Boolean(payload.prerelease || version.pre.length);
    const channel = payload.channel || (prerelease ? 'dev' : 'main');
    if (channel !== RUNNING_BUILD.channel || RUNNING_BUILD.channel === 'main' && prerelease)
        return null;
    const assets = Array.isArray(payload.assets) ? payload.assets : [];
    const zip = assets.find(asset => /gearbeacon.*\.zip$/i.test(String(asset?.name || '')));
    return { latestVersion: version.version, channel, prerelease,
        downloadUrl: releaseLink(payload.downloadUrl || zip?.browser_download_url || payload.html_url),
        releasePageUrl: releaseLink(payload.releasePageUrl || payload.html_url),
        releaseNotesUrl: releaseLink(payload.releaseNotesUrl || payload.releasePageUrl || payload.html_url),
        releaseNotes: typeof (payload.releaseNotes || payload.notes || payload.body) === 'string' ? String(payload.releaseNotes || payload.notes || payload.body).slice(0, 100000) : null,
        publishedAt: payload.publishedAt || payload.published_at || null,
        minimumSchemaVersion: Number(payload.minimumSchemaVersion || 0) || null,
        maximumSchemaVersion: Number(payload.maximumSchemaVersion || 0) || null,
        minimumNodeVersion: payload.minimumNodeVersion || null, source };
}
async function fetchUpdateJson(url, signal) {
    const response = await fetch(url, { signal, headers: { Accept: 'application/vnd.github+json, application/json', 'User-Agent': `GearBeacon/${APP_VERSION}`, 'X-GitHub-Api-Version': '2022-11-28' } });
    if (!response.ok) {
        const retry = response.headers.get('retry-after');
        const reset = response.headers.get('x-ratelimit-remaining') === '0' ? Number(response.headers.get('x-ratelimit-reset')) * 1000 : 0;
        if (retry || reset)
            updateRetryAfter = Math.max(updateRetryAfter, reset || 0, /^\d+$/.test(retry || '') ? Date.now() + Number(retry) * 1000 : Date.parse(retry || '') || 0);
        await response.body?.cancel();
        const error = new Error(`Update source returned HTTP ${response.status}.`);
        error.statusCode = response.status;
        throw error;
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024)
            throw new Error('Update information exceeded the size limit.');
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function githubRepositoryApi() {
    const url = new URL(GITHUB_RELEASE_API);
    if (!/\/releases(?:\/latest)?\/?$/.test(url.pathname))
        throw new Error('The development update source must use a GitHub repository releases endpoint.');
    url.pathname = url.pathname.replace(/\/releases(?:\/latest)?\/?$/, '');
    url.search = '';
    url.hash = '';
    return url.href;
}
async function githubFile(api, file, commit, signal) {
    const payload = await fetchUpdateJson(`${api}/contents/${file}?ref=${commit}`, signal);
    if (payload.type !== 'file' || payload.encoding !== 'base64' || typeof payload.content !== 'string')
        throw new Error('Invalid repository file response.');
    return Buffer.from(payload.content, 'base64').toString('utf8');
}
async function developmentManifest(signal) {
    const api = githubRepositoryApi();
    const head = await fetchUpdateJson(`${api}/commits/dev`, signal);
    if (!/^[a-f0-9]{40}$/i.test(head.sha || ''))
        throw new Error('The development update source did not identify its commit.');
    const commit = head.sha.toLowerCase();
    const payload = JSON.parse(await githubFile(api, 'release-manifest.json', commit, signal));
    const manifest = normalizeReleasePayload({ ...payload, channel: 'dev', releasePageUrl: null, releaseNotesUrl: null, downloadUrl: null }, 'GitHub dev');
    if (!manifest)
        throw new Error('The development update source did not include a valid version.');
    let comparison = 'unknown';
    if (RUNNING_BUILD.commit === commit)
        comparison = 'identical';
    else if (RUNNING_BUILD.commit) {
        try {
            const compared = await fetchUpdateJson(`${api}/compare/${RUNNING_BUILD.commit}...${commit}?per_page=1`, signal);
            if (['ahead', 'behind', 'identical', 'diverged'].includes(compared.status))
                comparison = compared.status;
        }
        catch (error) {
            if (error.statusCode !== 404 && error.statusCode !== 422)
                throw error;
        }
    }
    // A published prerelease may provide notes for this exact development commit.
    // Never send a dev build to an older stable release that shares its base version.
    if (releaseVersion(manifest.latestVersion).pre.length) {
        try {
            const release = await fetchUpdateJson(`${api}/releases/tags/v${manifest.latestVersion}`, signal);
            const normalized = normalizeReleasePayload(release, 'GitHub dev');
            const tag = normalized && await fetchUpdateJson(`${api}/commits/${encodeURIComponent(release.tag_name)}`, signal);
            if (tag?.sha === commit)
                manifest.releaseNotesUrl = normalized.releaseNotesUrl;
        }
        catch (error) {
            if (error.statusCode !== 404)
                manifest.warning = 'Release notes are temporarily unavailable.';
        }
    }
    if (!manifest.releaseNotesUrl && !signal.aborted && Date.now() >= updateRetryAfter) {
        for (const file of ['docs/CHANGELOG.md', 'docs/RELEASE_NOTES.md']) {
            try {
                await githubFile(api, file, commit, signal);
                manifest.releaseNotesUrl = `https://github.com/alexphillips-dev/GearBeacon/blob/${commit}/${file}`;
                break;
            }
            catch (error) {
                if (error.statusCode !== 404) {
                    manifest.warning = 'Release notes are temporarily unavailable.';
                    break;
                }
            }
        }
    }
    return { ...manifest, latestCommit: commit, comparison, publishedAt: head.commit?.committer?.date || manifest.publishedAt };
}
async function readUpdateManifest() {
    const signal = AbortSignal.timeout(15000);
    if (UPDATE_MANIFEST_URL) {
        const url = UPDATE_MANIFEST_URL.replaceAll('{channel}', RUNNING_BUILD.channel);
        const result = normalizeReleasePayload(await fetchUpdateJson(url, signal), 'Configured update manifest');
        if (!result)
            throw new Error('The configured manifest does not contain a release for this update channel.');
        return result;
    }
    if (!GITHUB_RELEASE_API)
        return null;
    if (RUNNING_BUILD.channel === 'dev')
        return developmentManifest(signal);
    const payload = await fetchUpdateJson(GITHUB_RELEASE_API, signal);
    const releases = (Array.isArray(payload) ? payload : [payload]).map(item => normalizeReleasePayload(item, 'GitHub Releases')).filter(Boolean);
    releases.sort((a, b) => compareReleaseVersions(b.latestVersion, a.latestVersion));
    if (!releases.length)
        throw new Error('No stable release is available from this update source.');
    return releases[0];
}
function updateCheckSnapshot() { return { ...updateStatus, checking: Boolean(updateCheckTask) }; }
function scheduleUpdateCheck() {
    if (updateCheckTimer)
        clearTimeout(updateCheckTimer);
    if (!AUTO_UPDATE_CHECKS || !(UPDATE_MANIFEST_URL || GITHUB_RELEASE_API))
        return;
    const next = Math.max(Date.parse(updateStatus.nextCheckAt || '') || 0, updateRetryAfter);
    updateCheckTimer = setTimeout(() => { void checkForUpdates(); }, Math.max(0, next - Date.now()));
    updateCheckTimer.unref();
}
async function checkForUpdates() {
    if (updateCheckTask) {
        await updateCheckTask;
        return updateCheckSnapshot();
    }
    if (Date.now() < updateRetryAfter)
        return updateCheckSnapshot();
    updateCheckTask = (async () => {
        const attempted = isoNow();
        try {
            const manifest = await readUpdateManifest();
            if (!manifest) {
                updateStatus = { ...updateStatus, verified: false, warning: 'Online update checks are disabled.', lastAttemptAt: attempted, nextCheckAt: null };
                return updateCheckSnapshot();
            }
            const versionNewer = compareReleaseVersions(manifest.latestVersion, RUNNING_BUILD.version) > 0;
            const updateAvailable = compareVersions(manifest.latestVersion, APP_VERSION) >= 0 && (RUNNING_BUILD.channel === 'dev' && manifest.comparison
                ? manifest.comparison === 'ahead' || manifest.comparison === 'unknown' && versionNewer
                : versionNewer);
            const compatibilityWarnings = [];
            if (Number(manifest.latestVersion.split('.')[0]) > Number(APP_VERSION.split('.')[0]))
                compatibilityWarnings.push('This is a major-version update. Review migration and rollback notes before continuing.');
            if (manifest.minimumSchemaVersion && schemaVersion() < manifest.minimumSchemaVersion)
                compatibilityWarnings.push(`The release requires database schema v${manifest.minimumSchemaVersion}; GearBeacon will create a validated backup before migration.`);
            if (manifest.maximumSchemaVersion && schemaVersion() > manifest.maximumSchemaVersion)
                compatibilityWarnings.push('This database is newer than the release supports. Do not downgrade without restoring a compatible backup.');
            if (!runningAsSea && manifest.minimumNodeVersion && compareVersions(process.versions.node, manifest.minimumNodeVersion) < 0)
                compatibilityWarnings.push(`Source installs require Node.js ${manifest.minimumNodeVersion} or newer for this release.`);
            updateStatus = { ...manifest, currentVersion: RUNNING_BUILD.version, currentCommit: RUNNING_BUILD.commit, channel: RUNNING_BUILD.channel, updateAvailable,
                verified: true, stale: false, compatibilityWarnings, checkedAt: isoNow(), lastAttemptAt: attempted, nextCheckAt: new Date(Date.now() + 86400000).toISOString(), automatic: AUTO_UPDATE_CHECKS,
                warning: manifest.comparison === 'unknown' ? 'The installed commit could not be compared; only version changes can be detected.' : manifest.comparison === 'diverged' ? 'This checkout has diverged from dev; review its history before updating.' : manifest.warning || null };
        }
        catch (error) {
            const safeMessage = String(error?.message || '').startsWith('The ') || String(error?.message || '').startsWith('No ') || String(error?.message || '').startsWith('Update ') ? error.message : 'The update source could not be checked.';
            updateStatus = { ...updateStatus, stale: true, warning: safeMessage, lastAttemptAt: attempted, nextCheckAt: new Date(Math.max(Date.now() + 3600000, updateRetryAfter)).toISOString() };
        }
        return updateCheckSnapshot();
    })();
    try {
        await updateCheckTask;
    }
    finally {
        updateCheckTask = null;
        scheduleUpdateCheck();
    }
    return updateCheckSnapshot();
}
function isLoopbackHost(host) {
    const normalized = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
    return normalized === 'localhost' || normalized === '::1' || normalized === '0:0:0:0:0:0:0:1' || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}
function requestFromLoopbackProxy(req) {
    return ACCESS_MODE === 'proxy' && isLoopbackHost(req.socket.remoteAddress);
}
function randomToken(bytes = 32) {
    return crypto.randomBytes(bytes).toString('base64url');
}
function safeEqualText(left, right) {
    const a = crypto.createHash('sha256').update(String(left)).digest();
    const b = crypto.createHash('sha256').update(String(right)).digest();
    return crypto.timingSafeEqual(a, b);
}
const PASSWORD_HASH_VERSION = 'scrypt-v2';
const PASSWORD_HASH_PROFILES = Object.freeze({
    'scrypt-v1': Object.freeze({ N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }),
    'scrypt-v2': Object.freeze({ N: 16384, r: 8, p: 5, maxmem: 64 * 1024 * 1024 }),
});
function passwordHash(password, version = PASSWORD_HASH_VERSION) {
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
        throw new Error('Owner password must be between 12 and 1024 characters.');
    }
    const profile = PASSWORD_HASH_PROFILES[version];
    if (!profile)
        throw new Error('Unsupported owner password hash version.');
    const salt = crypto.randomBytes(16);
    const hash = crypto.scryptSync(password, salt, 64, profile);
    return `${version}$${salt.toString('base64')}$${hash.toString('base64')}`;
}
function verifyPassword(password, stored) {
    try {
        const [version, saltText, hashText] = String(stored || '').split('$');
        const profile = PASSWORD_HASH_PROFILES[version];
        if (!profile || !saltText || !hashText)
            return false;
        const expected = Buffer.from(hashText, 'base64');
        if (expected.length !== 64)
            return false;
        const actual = crypto.scryptSync(String(password || ''), Buffer.from(saltText, 'base64'), expected.length, profile);
        return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    }
    catch {
        return false;
    }
}
function upgradeOwnerPasswordHash(password, credential) {
    if (!credential || String(credential.password_hash || '').startsWith(`${PASSWORD_HASH_VERSION}$`))
        return false;
    const now = isoNow();
    db.prepare('UPDATE owner_credentials SET password_hash=?,updated_at=? WHERE id=1 AND password_hash=?')
        .run(passwordHash(password), now, credential.password_hash);
    return true;
}
function ownerCredential() {
    return db.prepare('SELECT password_hash,created_at,updated_at FROM owner_credentials WHERE id=1').get() || null;
}
function setOwnerPassword(password) {
    const now = isoNow();
    db.prepare(`INSERT INTO owner_credentials(id,password_hash,created_at,updated_at) VALUES(1,?,?,?)
    ON CONFLICT(id) DO UPDATE SET password_hash=excluded.password_hash,updated_at=excluded.updated_at`)
        .run(passwordHash(password), now, now);
}
let setupToken = null;
function configuredOwnerPassword() {
    const file = String(process.env.GEARBEACON_OWNER_PASSWORD_FILE || '').trim();
    if (file)
        return fs.readFileSync(path.resolve(file), 'utf8').replace(/[\r\n]+$/, '');
    return String(process.env.GEARBEACON_OWNER_PASSWORD || '');
}
function initializeOwnerAuthentication() {
    const configured = configuredOwnerPassword();
    const reset = ['1', 'true', 'yes'].includes(String(process.env.GEARBEACON_RESET_OWNER_PASSWORD || '').toLowerCase());
    if (configured && (!ownerCredential() || reset)) {
        setOwnerPassword(configured);
        db.exec('DELETE FROM sessions');
        if (reset && process.env.GEARBEACON_RESET_MFA === '1')
            ownerSecurity.disable();
        console.log(`[security] owner password ${reset ? 'reset' : 'initialized'} from server configuration`);
    }
    if ((ACCESS_MODE !== 'local' || ownerCredential()) && !ownerCredential()) {
        setupToken = String(process.env.GEARBEACON_SETUP_TOKEN || '').trim() || randomToken(18);
    }
}
function authenticationRequired() {
    return ACCESS_MODE !== 'local' || Boolean(ownerCredential());
}
function setupRequired() {
    return authenticationRequired() && !ownerCredential();
}
function cleanSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(isoNow());
}
function parseCookies(req) {
    const result = {};
    for (const part of String(req.headers.cookie || '').split(';')) {
        const index = part.indexOf('=');
        if (index < 1)
            continue;
        const key = part.slice(0, index).trim();
        try {
            result[key] = decodeURIComponent(part.slice(index + 1).trim());
        }
        catch { }
    }
    return result;
}
function sessionForRequest(req) {
    if (!authenticationRequired())
        return { local: true, csrf_token: null };
    cleanSessions();
    const token = parseCookies(req).gearbeacon_session;
    if (!token)
        return null;
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const session = db.prepare('SELECT token_hash,csrf_token,created_at,last_used_at,expires_at,remote_address,user_agent,activity_at,verified_at FROM sessions WHERE token_hash=? AND expires_at>?').get(tokenHash, isoNow());
    if (!session)
        return null;
    const policy = ownerSecurity.policy();
    if (!session.activity_at || Date.now() - Date.parse(session.activity_at) >= policy.idleMinutes * 60000 || Date.now() - Date.parse(session.created_at) >= policy.sessionHours * 3600000) {
        db.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash);
        return null;
    }
    const now = isoNow();
    db.prepare('UPDATE sessions SET last_used_at=? WHERE token_hash=?').run(now, tokenHash);
    return { ...session, last_used_at: now, token };
}
function requestAddress(req) {
    if (requestFromLoopbackProxy(req)) {
        const forwardedValues = String(req.headers['x-forwarded-for'] || '').split(',').map((value) => value.trim()).filter(Boolean);
        const forwarded = forwardedValues[forwardedValues.length - 1] || '';
        if (forwarded)
            return forwarded.slice(0, 128);
    }
    return String(req.socket.remoteAddress || '').slice(0, 128);
}
function createSession(req) {
    cleanSessions();
    const token = randomToken(32);
    const csrfToken = randomToken(24);
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const createdAt = isoNow();
    const expiresAt = new Date(Date.now() + ownerSecurity.policy().sessionHours * 60 * 60 * 1000).toISOString();
    db.prepare('INSERT INTO sessions(token_hash,csrf_token,created_at,last_used_at,expires_at,remote_address,user_agent,activity_at,verified_at) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(tokenHash, csrfToken, createdAt, createdAt, expiresAt, requestAddress(req), String(req.headers['user-agent'] || '').slice(0, 300), createdAt, createdAt);
    return { token, csrfToken, tokenHash, createdAt, expiresAt };
}
function requestUsesHttps(req) {
    return COOKIE_SECURE || (requestFromLoopbackProxy(req) && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https');
}
function sessionCookie(req, token, expiresAt) {
    return `gearbeacon_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Expires=${new Date(expiresAt).toUTCString()}${requestUsesHttps(req) ? '; Secure' : ''}`;
}
function expiredSessionCookie(req) {
    return `gearbeacon_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${requestUsesHttps(req) ? '; Secure' : ''}`;
}
const loginAttempts = new Map();
function loginRateState(req) {
    const key = requestAddress(req) || 'unknown';
    const now = Date.now();
    if (loginAttempts.size > 5000) {
        for (const [address, value] of loginAttempts) {
            if (now - value.startedAt > 30 * 60 * 1000)
                loginAttempts.delete(address);
        }
        while (loginAttempts.size > 5000)
            loginAttempts.delete(loginAttempts.keys().next().value);
    }
    let item = loginAttempts.get(key);
    if (!item || now - item.startedAt > 15 * 60 * 1000)
        item = { count: 0, startedAt: now, blockedUntil: 0 };
    loginAttempts.set(key, item);
    return { key, item, now };
}
function assertLoginAllowed(req) {
    const { item, now } = loginRateState(req);
    if (item.blockedUntil > now) {
        const err = new Error('Too many sign-in attempts. Try again later.');
        err.statusCode = 429;
        throw err;
    }
}
function recordLoginFailure(req) {
    const { item, now } = loginRateState(req);
    item.count += 1;
    if (item.count >= 5)
        item.blockedUntil = now + 15 * 60 * 1000;
}
function clearLoginFailures(req) {
    loginAttempts.delete(requestAddress(req) || 'unknown');
}
function authStatus(req) {
    const session = sessionForRequest(req);
    return {
        accessMode: ACCESS_MODE,
        authenticationRequired: authenticationRequired(),
        setupRequired: setupRequired(),
        authenticated: Boolean(session),
        csrfToken: session?.csrf_token || null,
        sessionExpiresAt: session?.expires_at || null,
        mfaEnabled: ownerSecurity.enabled(),
        sessionPolicy: ownerSecurity.policy(),
        idleExpiresAt: session?.activity_at ? new Date(Date.parse(session.activity_at) + ownerSecurity.policy().idleMinutes * 60000).toISOString() : null,
        onboardingComplete: getSetting('onboarding_complete', '0') === '1',
    };
}
function listSessions(current) {
    cleanSessions();
    return db.prepare('SELECT token_hash,created_at,last_used_at,expires_at,remote_address,user_agent FROM sessions ORDER BY last_used_at DESC').all().map((item) => ({
        id: item.token_hash.slice(0, 16),
        current: item.token_hash === current?.token_hash,
        createdAt: item.created_at,
        lastUsedAt: item.last_used_at,
        expiresAt: item.expires_at,
        remoteAddress: item.remote_address,
        userAgent: item.user_agent,
    }));
}
function outboundConnections() {
    return [
        { name: 'UniFi Store', enabled: true, required: true, destination: [...new Set(ACTIVE_REGIONS.map((region) => REGIONS[region].origin))].join(', '), purpose: 'Inventory checks' },
        { name: 'GitHub Releases', enabled: Boolean(GITHUB_RELEASE_API || UPDATE_MANIFEST_URL), required: false, destination: UPDATE_MANIFEST_URL || GITHUB_RELEASE_API || null, purpose: AUTO_UPDATE_CHECKS ? 'Startup, daily, and manual update checks for the running channel' : 'Manual update checks for the running channel' },
        { name: 'ntfy', enabled: channelConfigured('ntfy'), required: false, destination: NTFY_TOPIC ? NTFY_BASE_URL : null, purpose: 'Notifications' },
        { name: 'Discord', enabled: channelConfigured('discord'), required: false, destination: DISCORD_WEBHOOK_URL ? 'Configured webhook' : null, purpose: 'Notifications' },
        { name: 'Generic webhook', enabled: channelConfigured('webhook'), required: false, destination: GENERIC_WEBHOOK_URL ? 'Configured webhook' : null, purpose: 'Notifications' },
        { name: 'Gotify', enabled: channelConfigured('gotify'), required: false, destination: GOTIFY_BASE_URL || null, purpose: 'Notifications' },
        { name: 'Email', enabled: channelConfigured('email'), required: false, destination: smtpConfigured() ? SMTP_HOST : null, purpose: 'SMTP notifications' },
    ];
}
function apiStatus() {
    return {
        name: 'GearBeacon',
        version: APP_VERSION,
        update: updateCheckSnapshot(),
        region: currentRegion(),
        regionLabel: REGIONS[currentRegion()].label,
        regions: ACTIVE_REGIONS.map((key) => ({ key, label: REGIONS[key].label })),
        pollSeconds: POLL_SECONDS,
        mockMode: MOCK_MODE,
        deployment: { mode: ACCESS_MODE, bindHost: BIND_HOST, publicBaseUrl: PUBLIC_BASE_URL || null, authenticationRequired: authenticationRequired() },
        storage: { engine: 'SQLite', schemaVersion: schemaVersion(), userDataDir: USER_DATA_DIR },
        notifications: {
            ntfyConfigured: channelConfigured('ntfy'),
            discordConfigured: channelConfigured('discord'),
            webhookConfigured: channelConfigured('webhook'),
            gotifyConfigured: channelConfigured('gotify'),
            smtpConfigured: channelConfigured('email'),
            channelEnabled: { ...CHANNEL_ENABLED },
            queue: notificationQueueSummary(),
            preferences: notificationPreferences(),
        },
        privacy: { telemetry: false, publicCloudRequired: false, outboundConnections: outboundConnections() },
        health: {
            ...monitoring.health(monitor, staleAfterSeconds()),
            minCatalogRatio: MIN_CATALOG_RATIO,
        },
        ...monitor,
    };
}
function parseRequestAuthority(value) {
    if (Array.isArray(value))
        return null;
    const text = String(value || '').trim();
    if (!text || /[\s,\\/?#@]/.test(text))
        return null;
    try {
        const parsed = new URL(`http://${text}`);
        if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash)
            return null;
        return { host: parsed.host.toLowerCase(), hostname: parsed.hostname.toLowerCase() };
    }
    catch {
        return null;
    }
}
function configuredProxyAuthorities() {
    const values = [PUBLIC_BASE_URL, ...ALLOWED_ORIGINS];
    return new Set(values.flatMap((value) => {
        try {
            return [new URL(value).host.toLowerCase()];
        }
        catch {
            return [];
        }
    }));
}
function validatedRequestHost(req) {
    const direct = parseRequestAuthority(req.headers.host);
    if (!direct)
        return null;
    if (ACCESS_MODE === 'local') {
        return isLoopbackHost(direct.hostname) ? direct.host : null;
    }
    if (requestFromLoopbackProxy(req)) {
        const forwardedValue = req.headers['x-forwarded-host'];
        const forwarded = forwardedValue ? parseRequestAuthority(forwardedValue) : null;
        if (forwardedValue && !forwarded)
            return null;
        const effective = forwarded || direct;
        const configured = configuredProxyAuthorities();
        if (configured.has(effective.host) || isLoopbackHost(effective.hostname))
            return effective.host;
        return null;
    }
    return direct.host;
}
function allowedRequestOrigin(req, requestHost) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin)
        return { allowed: true, origin: null };
    if (ALLOWED_ORIGINS.includes(origin))
        return { allowed: true, origin };
    try {
        const parsed = new URL(origin);
        if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
            return { allowed: false, origin };
        if (parsed.host.toLowerCase() === requestHost)
            return { allowed: true, origin };
        if (PUBLIC_BASE_URL && new URL(PUBLIC_BASE_URL).origin === parsed.origin)
            return { allowed: true, origin };
    }
    catch { }
    return { allowed: false, origin };
}
function securityHeaders(req, allowedOrigin = null) {
    return {
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data: https://ui.com https://*.ui.com; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        ...(requestUsesHttps(req) ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
        ...(allowedOrigin ? { 'Access-Control-Allow-Origin': allowedOrigin, 'Access-Control-Allow-Credentials': 'true', Vary: 'Origin' } : {}),
    };
}
function commonResponseHeaders(res) {
    return res.gearbeaconHeaders || {};
}
function sendJson(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Access-Control-Allow-Headers': 'Content-Type, X-CSRF-Token',
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Cache-Control': 'no-store',
        ...commonResponseHeaders(res),
    });
    res.end(text);
}
function publicErrorMessage(err, status = 500) {
    if (status >= 500)
        return 'GearBeacon could not complete that request. Check Operations logs for details.';
    return String(err?.message || 'The request could not be completed.').slice(0, 500);
}
function sendJsonDownload(res, body, filename) {
    const text = JSON.stringify(body, null, 2);
    res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Content-Disposition': `attachment; filename="${safeFilePart(filename)}"`,
        'Cache-Control': 'no-store',
        ...commonResponseHeaders(res),
    });
    res.end(text);
}
function sendTextDownload(res, text, filename, type = 'text/plain; charset=utf-8') {
    res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': Buffer.byteLength(text),
        'Content-Disposition': `attachment; filename="${safeFilePart(filename)}"`,
        'Cache-Control': 'no-store',
        ...commonResponseHeaders(res),
    });
    res.end(text);
}
function sendText(res, status, text, type = 'text/plain; charset=utf-8') {
    res.writeHead(status, {
        'Content-Type': type,
        'Content-Length': Buffer.byteLength(text),
        'Cache-Control': 'no-store',
        ...commonResponseHeaders(res),
    });
    res.end(text);
}
function sendEmailPreviewHtml(res, html) {
    const headers = { ...commonResponseHeaders(res) };
    delete headers['X-Frame-Options'];
    headers['Content-Security-Policy'] = "default-src 'none'; img-src 'self' data: https://ui.com https://*.ui.com; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
    headers['Cross-Origin-Resource-Policy'] = 'same-origin';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Cache-Control': 'no-store', ...headers });
    res.end(html);
}
function readBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        let body = '';
        let failed = false;
        req.on('data', (chunk) => {
            if (failed)
                return;
            size += chunk.length;
            if (size > maxBytes) {
                const err = new Error('Request body too large');
                err.statusCode = 413;
                failed = true;
                reject(err);
                return;
            }
            body += chunk;
        });
        req.on('end', () => { if (!failed)
            resolve(body); });
        req.on('error', reject);
    });
}
async function readJsonBody(req, maxBytes = 1024 * 1024) {
    const raw = await readBody(req, maxBytes);
    const parsed = raw ? safeJsonParse(raw, null) : {};
    if (raw && parsed == null) {
        const err = new Error('Request body is not valid JSON.');
        err.statusCode = 400;
        throw err;
    }
    return parsed;
}
function staticFileFor(urlPath) {
    const clean = urlPath === '/' ? '/index.html' : urlPath;
    let decoded;
    try {
        decoded = decodeURIComponent(clean);
    }
    catch {
        return null;
    }
    const full = path.resolve(WEB_DIR, `.${decoded}`);
    const root = path.resolve(WEB_DIR);
    if (full !== root && !full.startsWith(`${root}${path.sep}`))
        return null;
    return full;
}
function contentType(file) {
    const ext = path.extname(file).toLowerCase();
    return ({
        '.html': 'text/html; charset=utf-8',
        '.js': 'application/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
    })[ext] || 'application/octet-stream';
}
async function handleApi(req, res, url) {
    if (req.method === 'OPTIONS')
        return sendJson(res, 204, {});
    // Companion credentials are narrowly scoped to checkout operations. They never grant owner API access.
    if (url.pathname.startsWith('/api/auto-buy/worker/')) {
        try {
            const action = url.pathname.slice('/api/auto-buy/worker/'.length);
            if (req.method === 'POST' && action === 'pair') {
                assertLoginAllowed(req);
                const body = await readJsonBody(req);
                try {
                    return sendJson(res, 200, autoBuy.pair(body));
                }
                catch (err) {
                    recordLoginFailure(req);
                    throw err;
                }
            }
            const c = autoBuy.authenticate(String(req.headers.authorization || '').match(/^Bearer (\S+)$/)?.[1]);
            const match = action.match(/^attempts\/([a-f0-9-]{36})(?:\/(authorize|complete|report))?$/);
            if (req.method === 'GET' && match && !match[2])
                return sendJson(res, 200, { attempt: autoBuy.attempt(c, match[1]) });
            if (req.method !== 'POST')
                return sendJson(res, 405, { error: 'Method not allowed.' });
            const body = await readJsonBody(req);
            if (action === 'heartbeat')
                return sendJson(res, 200, autoBuy.heartbeat(c, body));
            if (action === 'claim')
                return sendJson(res, 200, autoBuy.claim(c));
            if (match?.[2] === 'authorize')
                return sendJson(res, 200, autoBuy.authorize(c, match[1], body));
            if (match?.[2] === 'complete')
                return sendJson(res, 200, autoBuy.complete(c, match[1], body));
            if (match?.[2] === 'report')
                return sendJson(res, 200, autoBuy.report(c, match[1], body));
            return sendJson(res, 404, { error: 'Checkout operation not found.' });
        }
        catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.statusCode ? err.message : 'Invalid checkout request.' });
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/status') {
        return sendJson(res, 200, authStatus(req));
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/setup') {
        if (!setupRequired())
            return sendJson(res, 409, { error: 'Owner setup has already been completed.' });
        try {
            assertLoginAllowed(req);
        }
        catch (err) {
            return sendJson(res, err.statusCode || 429, { error: err.message });
        }
        const body = await readJsonBody(req);
        if (!setupToken || !safeEqualText(body?.setupToken || '', setupToken)) {
            recordLoginFailure(req);
            writeAppLog('warn', 'security', 'Rejected invalid owner setup token.', { remoteAddress: requestAddress(req) });
            return sendJson(res, 401, { error: 'The setup token is invalid.' });
        }
        try {
            setOwnerPassword(body?.password);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        setupToken = null;
        clearLoginFailures(req);
        const created = createSession(req);
        writeAppLog('info', 'security', 'Owner password setup completed.', { remoteAddress: requestAddress(req) });
        res.gearbeaconHeaders = { ...commonResponseHeaders(res), 'Set-Cookie': sessionCookie(req, created.token, created.expiresAt) };
        return sendJson(res, 201, { ok: true, authenticated: true, csrfToken: created.csrfToken, sessionExpiresAt: created.expiresAt });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
        if (!authenticationRequired())
            return sendJson(res, 409, { error: 'Authentication is not enabled for this local-only instance.' });
        if (setupRequired())
            return sendJson(res, 428, { error: 'Owner setup must be completed first.', setupRequired: true });
        try {
            assertLoginAllowed(req);
        }
        catch (err) {
            return sendJson(res, err.statusCode || 429, { error: err.message });
        }
        const body = await readJsonBody(req);
        const credential = ownerCredential();
        if (!verifyPassword(body?.password, credential?.password_hash) || !ownerSecurity.verify(body?.code)) {
            recordLoginFailure(req);
            writeAppLog('warn', 'security', 'Rejected owner sign-in.', { remoteAddress: requestAddress(req) });
            return sendJson(res, 401, { error: 'The owner password or authenticator code is incorrect. Use a fresh code or an unused recovery code.' });
        }
        if (upgradeOwnerPasswordHash(body.password, credential)) {
            writeAppLog('info', 'security', 'Owner password hash was upgraded after a successful sign-in.', { remoteAddress: requestAddress(req) });
        }
        clearLoginFailures(req);
        const created = createSession(req);
        writeAppLog('info', 'security', 'Owner signed in.', { remoteAddress: requestAddress(req) });
        res.gearbeaconHeaders = { ...commonResponseHeaders(res), 'Set-Cookie': sessionCookie(req, created.token, created.expiresAt) };
        return sendJson(res, 200, { ok: true, authenticated: true, csrfToken: created.csrfToken, sessionExpiresAt: created.expiresAt });
    }
    const session = sessionForRequest(req);
    if (!session)
        return sendJson(res, setupRequired() ? 428 : 401, { error: setupRequired() ? 'Owner setup is required.' : 'Authentication is required.', setupRequired: setupRequired() });
    const changesState = !['GET', 'HEAD', 'OPTIONS'].includes(req.method || 'GET');
    if (changesState && authenticationRequired() && !safeEqualText(req.headers['x-csrf-token'] || '', session.csrf_token || '')) {
        return sendJson(res, 403, { error: 'The security token is missing or invalid. Refresh the page and try again.' });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/activity') {
        if (session.token_hash)
            db.prepare('UPDATE sessions SET activity_at=? WHERE token_hash=?').run(isoNow(), session.token_hash);
        return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/verify') {
        if (!session.token_hash)
            return sendJson(res, 200, { ok: true });
        assertLoginAllowed(req);
        const body = await readJsonBody(req);
        if (!verifyPassword(body?.password, ownerCredential()?.password_hash) || !ownerSecurity.verify(body?.code)) {
            recordLoginFailure(req);
            return sendJson(res, 403, { error: 'Verification failed. Check your password and use a fresh authenticator or recovery code.' });
        }
        clearLoginFailures(req);
        db.prepare('UPDATE sessions SET verified_at=?,activity_at=? WHERE token_hash=?').run(isoNow(), isoNow(), session.token_hash);
        return sendJson(res, 200, { ok: true });
    }
    const sensitive = (req.method === 'PUT' && ['/api/config', '/api/auth/password', '/api/auth/security'].includes(url.pathname))
        || /^\/api\/data\/(export(?:\/encrypted)?|preview|import|test-restore)$/.test(url.pathname)
        || (changesState && (url.pathname.startsWith('/api/auth/mfa/') || url.pathname.startsWith('/api/auth/sessions/')));
    if (sensitive && session.token_hash && (!session.verified_at || Date.now() - Date.parse(session.verified_at) >= 5 * 60000)) {
        return sendJson(res, 403, { error: 'Verify your identity to continue.', reauthenticationRequired: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/security') {
        return sendJson(res, 200, { policy: ownerSecurity.policy(), privateNotificationHosts: normalizePrivateHosts(getSetting('notification_private_hosts', process.env.GEARBEACON_NOTIFICATION_PRIVATE_HOSTS || '')), mfaEnabled: ownerSecurity.enabled(), ownerConfigured: Boolean(ownerCredential()) });
    }
    if (url.pathname === '/api/auth/security' && req.method === 'PUT') {
        try {
            const body = await readJsonBody(req);
            const privateHosts = normalizePrivateHosts(body.privateNotificationHosts || []);
            const policy = ownerSecurity.savePolicy(body);
            setSetting('notification_private_hosts', privateHosts.join(','));
            writeAppLog('info', 'security', 'Owner session policy changed.');
            return sendJson(res, 200, { ok: true, policy });
        }
        catch {
            return sendJson(res, 400, { error: 'Session lifetime must be 1–168 hours; idle lock must be 1–120 minutes.' });
        }
    }
    if (url.pathname.startsWith('/api/auth/mfa/') && req.method === 'POST') {
        if (!session.token_hash)
            return sendJson(res, 409, { error: 'Create an owner password before setting up an authenticator.' });
        assertLoginAllowed(req);
        const body = await readJsonBody(req);
        if (url.pathname === '/api/auth/mfa/begin')
            return sendJson(res, 200, ownerSecurity.begin(session));
        if (url.pathname === '/api/auth/mfa/finish') {
            try {
                const result = ownerSecurity.finish(session, body?.code);
                clearLoginFailures(req);
                writeAppLog('info', 'security', 'Authenticator enabled; other browser sessions revoked.');
                return sendJson(res, 200, result);
            }
            catch {
                recordLoginFailure(req);
                return sendJson(res, 400, { error: 'Setup expired or the authenticator code is incorrect. Start again if needed.' });
            }
        }
        if (url.pathname === '/api/auth/mfa/disable') {
            ownerSecurity.disable();
            db.prepare('DELETE FROM sessions WHERE token_hash<>?').run(session.token_hash);
            writeAppLog('info', 'security', 'Authenticator disabled; other browser sessions revoked.');
            return sendJson(res, 200, { ok: true });
        }
    }
    if (url.pathname.startsWith('/api/auto-buy')) {
        try {
            if (req.method === 'GET' && url.pathname === '/api/auto-buy')
                return sendJson(res, 200, autoBuy.status());
            const body = changesState ? await readJsonBody(req) : {};
            if (req.method === 'POST' && url.pathname === '/api/auto-buy/pairing')
                return sendJson(res, 200, autoBuy.startPairing());
            if (req.method === 'POST' && url.pathname === '/api/auto-buy/disconnect')
                return sendJson(res, 200, autoBuy.disconnect());
            if (req.method === 'POST' && url.pathname === '/api/auto-buy/pause-all')
                return sendJson(res, 200, autoBuy.pauseAll());
            if (req.method === 'PUT' && url.pathname === '/api/auto-buy/rules') {
                const region = String(url.searchParams.get('region') || DEFAULT_REGION).toLowerCase();
                if (!ACTIVE_REGIONS.includes(region))
                    return sendJson(res, 400, { error: 'Choose an active Store region.' });
                const slug = String(body.slug || '');
                const addWatch = body.watchIfNeeded === true && !states[region].watchlist.includes(slug);
                db.exec('SAVEPOINT arm_auto_buy');
                let rule;
                try {
                    if (addWatch)
                        db.prepare('INSERT INTO watchlist(region,slug,created_at) VALUES(?,?,?)').run(region, slug, isoNow());
                    rule = autoBuy.save(region, slug, body);
                    db.exec('RELEASE arm_auto_buy');
                }
                catch (err) {
                    db.exec('ROLLBACK TO arm_auto_buy');
                    db.exec('RELEASE arm_auto_buy');
                    throw err;
                }
                if (addWatch)
                    states[region].watchlist.push(slug);
                return sendJson(res, 200, { rule });
            }
            const pause = url.pathname.match(/^\/api\/auto-buy\/rules\/([a-f0-9-]{36})\/pause$/);
            if (req.method === 'POST' && pause)
                return sendJson(res, 200, { rule: autoBuy.pause(pause[1]) });
            const resolve = url.pathname.match(/^\/api\/auto-buy\/attempts\/([a-f0-9-]{36})\/resolve$/);
            if (req.method === 'POST' && resolve)
                return sendJson(res, 200, autoBuy.resolve(resolve[1], body));
            return sendJson(res, 404, { error: 'Auto-buy operation not found.' });
        }
        catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.statusCode ? err.message : 'Invalid purchase instruction.' });
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
        if (session.token_hash)
            db.prepare('DELETE FROM sessions WHERE token_hash=?').run(session.token_hash);
        res.gearbeaconHeaders = { ...commonResponseHeaders(res), 'Set-Cookie': expiredSessionCookie(req) };
        writeAppLog('info', 'security', 'Owner signed out.', { remoteAddress: requestAddress(req) });
        return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/sessions') {
        return sendJson(res, 200, { sessions: listSessions(session) });
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/auth/sessions/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/auth/sessions/'.length));
        if (!/^[a-f0-9]{16}$/.test(id))
            return sendJson(res, 400, { error: 'Invalid session identifier.' });
        db.prepare('DELETE FROM sessions WHERE substr(token_hash,1,16)=?').run(id);
        const currentRevoked = session.token_hash?.startsWith(id);
        if (currentRevoked)
            res.gearbeaconHeaders = { ...commonResponseHeaders(res), 'Set-Cookie': expiredSessionCookie(req) };
        return sendJson(res, 200, { ok: true, currentRevoked });
    }
    if (req.method === 'PUT' && url.pathname === '/api/auth/password') {
        assertLoginAllowed(req);
        const body = await readJsonBody(req);
        const credential = ownerCredential();
        if (credential && !verifyPassword(body?.currentPassword, credential.password_hash)) {
            recordLoginFailure(req);
            return sendJson(res, 401, { error: 'The current owner password is incorrect.' });
        }
        try {
            setOwnerPassword(body?.newPassword);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        db.exec('DELETE FROM sessions');
        clearLoginFailures(req);
        const created = createSession(req);
        writeAppLog('info', 'security', 'Owner password changed; other sessions were revoked.', { remoteAddress: requestAddress(req) });
        res.gearbeaconHeaders = { ...commonResponseHeaders(res), 'Set-Cookie': sessionCookie(req, created.token, created.expiresAt) };
        return sendJson(res, 200, { ok: true, csrfToken: created.csrfToken, sessionExpiresAt: created.expiresAt });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
        return sendJson(res, 200, appConfigurationForApi());
    }
    if (req.method === 'POST' && url.pathname === '/api/config/validate') {
        const body = await readJsonBody(req);
        try {
            const config = normalizeAppConfig(body?.config || body, storedAppConfig());
            return sendJson(res, 200, { ok: true, config });
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'PUT' && url.pathname === '/api/config') {
        const body = await readJsonBody(req);
        try {
            return sendJson(res, 200, { ok: true, ...saveBrowserConfig(body?.config ? { ...body.config, secrets: body.secrets } : body) });
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/onboarding/complete') {
        const hasSuccessfulStoreCheck = ACTIVE_REGIONS.some((region) => Boolean(monitors[region]?.lastSuccessAt));
        if (!hasSuccessfulStoreCheck && !MOCK_MODE)
            return sendJson(res, 409, { error: 'Run at least one successful store check before finishing setup.' });
        setSetting('onboarding_complete', '1');
        writeAppLog('info', 'onboarding', 'Guided first-run setup completed.');
        return sendJson(res, 200, { ok: true, summary: { url: PUBLIC_BASE_URL || `http://localhost:${PORT}`, accessMode: ACCESS_MODE, regions: [...ACTIVE_REGIONS], securityWarnings: securityWarnings() } });
    }
    if (req.method === 'GET' && url.pathname === '/api/operations') {
        return sendJson(res, 200, operationsSummary());
    }
    if (req.method === 'POST' && url.pathname === '/api/operations/diagnostics') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await runDiagnostics({ network: body?.network !== false }));
    }
    if (req.method === 'GET' && url.pathname === '/api/operations/support-bundle') {
        return sendJsonDownload(res, supportBundle(), `GearBeacon-Support-${new Date().toISOString().slice(0, 10)}.json`);
    }
    if (req.method === 'POST' && url.pathname === '/api/data/test-restore') {
        const body = await readJsonBody(req);
        try {
            const result = testBackupRestore(body || {});
            writeAppLog(result.ok ? 'info' : 'error', 'backups', 'Owner completed a non-destructive backup restore test.', { filename: result.filename, location: result.location, ok: result.ok });
            return sendJson(res, result.ok ? 200 : 409, result.ok ? result : { error: 'The selected backup did not pass its restore test.', ...result });
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/activity') {
        try {
            return sendJson(res, 200, activityQuery(url));
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/activity/export') {
        try {
            const result = activityQuery(url, { exportLimit: 10000 });
            const format = String(url.searchParams.get('format') || 'csv').toLowerCase();
            const stamp = new Date().toISOString().slice(0, 10);
            if (format === 'json')
                return sendJsonDownload(res, { exportedAt: isoNow(), ...result }, `GearBeacon-Activity-${stamp}.json`);
            if (format !== 'csv')
                return sendJson(res, 400, { error: 'Activity export format must be csv or json.' });
            return sendTextDownload(res, activityCsv(result.events), `GearBeacon-Activity-${stamp}.csv`, 'text/csv; charset=utf-8');
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/activity/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/activity/'.length));
        const row = db.prepare('SELECT data_json FROM events WHERE id=?').get(id);
        if (!row)
            return sendJson(res, 404, { error: 'Activity event not found.' });
        const event = safeJsonParse(row.data_json, null);
        return sendJson(res, 200, { event: enrichActivityEvents(event ? [event] : [])[0] || null });
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
        const level = String(url.searchParams.get('level') || '').toLowerCase();
        const source = String(url.searchParams.get('source') || '').toLowerCase();
        const search = String(url.searchParams.get('search') || '').toLowerCase();
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit') || 200)));
        let rows = db.prepare('SELECT id,level,source,message,detail_json,created_at FROM app_log ORDER BY id DESC LIMIT ?').all(limit);
        if (level)
            rows = rows.filter((row) => row.level === level);
        if (source)
            rows = rows.filter((row) => row.source.toLowerCase() === source);
        if (search)
            rows = rows.filter((row) => `${row.message} ${row.detail_json || ''}`.toLowerCase().includes(search));
        if (url.searchParams.get('download') === '1')
            return sendJsonDownload(res, { exportedAt: isoNow(), logs: rows }, `GearBeacon-Logs-${new Date().toISOString().slice(0, 10)}.json`);
        return sendJson(res, 200, { logs: rows, count: rows.length });
    }
    if (req.method === 'POST' && url.pathname === '/api/notifications/retry-failed') {
        const result = db.prepare("UPDATE notification_queue SET status='pending',attempts=0,next_attempt_at=?,last_error=NULL,updated_at=? WHERE status='failed'").run(isoNow(), isoNow());
        processNotificationQueue().catch(() => { });
        return sendJson(res, 200, { ok: true, queued: Number(result.changes || 0) });
    }
    if (req.method === 'POST' && url.pathname === '/api/notifications/dismiss-failed') {
        const body = await readJsonBody(req);
        if (body?.all !== true && (!Number.isSafeInteger(body?.id) || body.id < 1))
            return sendJson(res, 400, { error: 'Choose a failed delivery job to dismiss.' });
        const rows = body.all === true
            ? db.prepare("SELECT id,event_id,channel FROM notification_queue WHERE status='failed'").all()
            : db.prepare("SELECT id,event_id,channel FROM notification_queue WHERE id=? AND status='failed'").all(body.id);
        if (!body.all && !rows.length)
            return sendJson(res, 404, { error: 'That failed delivery job is no longer available.' });
        const update = db.prepare("UPDATE notification_queue SET status='cancelled',last_error='Dismissed by owner after delivery failure.',updated_at=? WHERE id=? AND status='failed'");
        let dismissed = 0;
        for (const row of rows) {
            if (!update.run(isoNow(), row.id).changes)
                continue;
            logNotification(row.event_id, row.channel, 'cancelled', 'Dismissed by owner after delivery failure.');
            dismissed++;
        }
        return sendJson(res, 200, { ok: true, dismissed });
    }
    if (req.method === 'POST' && url.pathname === '/api/update/prepare') {
        try {
            return sendJson(res, 200, updatePreparation());
        }
        catch (err) {
            writeAppLog('error', 'updates', 'Update preparation failed.', { error: String(err?.message || err) });
            return sendJson(res, 500, { error: publicErrorMessage(err, 500) });
        }
    }
    const requestedRegion = String(url.searchParams.get('region') || DEFAULT_REGION).toLowerCase();
    if (!ACTIVE_REGIONS.includes(requestedRegion))
        return sendJson(res, 400, { error: `Region must be one of: ${ACTIVE_REGIONS.join(', ')}.` });
    return await regionContext.run(requestedRegion, () => handleRegionApi(req, res, url));
}
function removeWatches(slugs, region = currentRegion()) {
    const removing = new Set(slugs);
    db.exec('BEGIN IMMEDIATE');
    try {
        const affected = watchCollections(region).filter((collection) => collection.slugs.some((slug) => removing.has(slug))).map((collection) => collection.id);
        const removeWatch = db.prepare('DELETE FROM watchlist WHERE region=? AND slug=?');
        for (const slug of removing) {
            removeWatch.run(region, slug);
            cancelWatchDeliveries(region, slug);
            db.prepare('DELETE FROM watch_condition_state WHERE region=? AND slug=?').run(region, slug);
        }
        reconcileWatchChanges(region, affected);
        db.exec('COMMIT');
    }
    catch (err) {
        try {
            db.exec('ROLLBACK');
        }
        catch { }
        throw err;
    }
    states[region].watchlist = states[region].watchlist.filter((slug) => !removing.has(slug));
}
async function handleRegionApi(req, res, url) {
    const alertMatch = url.pathname.match(/^\/api\/(watch|collections)\/([^/]+)\/alerts$/);
    if (alertMatch && req.method === 'GET') {
        const id = decodeURIComponent(alertMatch[2]);
        const product = alertMatch[1] === 'watch' && state.watchlist.includes(id) ? state.products[id] : null;
        const collection = alertMatch[1] === 'collections' ? watchCollections().find(value => value.id === id) : null;
        if (!product && !collection)
            return sendJson(res, 404, { error: 'Watch or collection not found in this store.' });
        return sendJson(res, 200, alertExplanation(product, collection));
    }
    if (url.pathname === '/api/views' && req.method === 'GET')
        return sendJson(res, 200, { views: savedViewsForRegion() });
    const viewMatch = url.pathname.match(/^\/api\/views\/([a-zA-Z0-9-]{1,80})$/);
    if ((url.pathname === '/api/views' && req.method === 'POST') || (viewMatch && ['PUT', 'DELETE'].includes(req.method))) {
        const input = await readJsonBody(req, 32 * 1024);
        try {
            return sendJson(res, 200, changeOwnerView(input, viewMatch?.[1], req.method === 'DELETE'));
        }
        catch (err) {
            const expected = [400, 404, 409].includes(err.statusCode);
            return sendJson(res, expected ? err.statusCode : 500, { error: expected ? err.message : 'Unable to save the view. Try again or check Operations.' });
        }
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
        return sendJson(res, 200, apiStatus());
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
        const status = apiStatus();
        return sendJson(res, status.health.ok ? 200 : 503, { ok: status.health.ok, health: status.health, monitor: { lastSuccessAt: status.lastSuccessAt, lastError: status.lastError, consecutiveFailures: status.consecutiveFailures, catalogHealth: status.catalogHealth } });
    }
    if (req.method === 'GET' && url.pathname === '/api/data/info') {
        return sendJson(res, 200, dataInfo());
    }
    if (req.method === 'GET' && url.pathname === '/api/data/export') {
        const stamp = new Date().toISOString().slice(0, 10);
        return sendJsonDownload(res, exportSnapshot(), `GearBeacon-Backup-${stamp}.gearbeacon.json`);
    }
    if (req.method === 'POST' && url.pathname === '/api/data/export/encrypted') {
        const body = await readJsonBody(req);
        let encrypted;
        try {
            encrypted = encryptSnapshot(exportSnapshot(), body?.passphrase);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const stamp = new Date().toISOString().slice(0, 10);
        return sendJsonDownload(res, encrypted, `GearBeacon-Backup-${stamp}.encrypted.gearbeacon.json`);
    }
    if (req.method === 'POST' && url.pathname === '/api/data/preview') {
        const body = await readJsonBody(req, 256 * 1024 * 1024);
        try {
            const snapshot = decryptSnapshot(body?.backup || body, body?.passphrase);
            return sendJson(res, 200, previewSnapshot(snapshot));
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/data/import') {
        const body = await readJsonBody(req, 256 * 1024 * 1024);
        try {
            const snapshot = decryptSnapshot(body?.backup || body, body?.passphrase);
            return sendJson(res, 200, importSnapshot(snapshot));
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'POST' && url.pathname === '/api/data/backup') {
        flushState();
        const backup = createDatabaseBackup('manual');
        return sendJson(res, 200, { ok: true, backup, summary: backupSummary() });
    }
    if (req.method === 'GET' && url.pathname === '/api/update/check') {
        return sendJson(res, 200, await checkForUpdates());
    }
    if (req.method === 'GET' && url.pathname === '/api/notifications/preview') {
        const slug = String(url.searchParams.get('slug') || '').trim();
        const eventType = String(url.searchParams.get('eventType') || 'restock').trim();
        let event;
        try {
            event = previewNotificationEvent(slug, eventType);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const product = event.slug ? state.products[event.slug] : null;
        const decision = product ? notificationDecision(event) : { allowed: true, reason: 'preview', rule: { ...DEFAULT_WATCH_RULE } };
        const email = renderEmail(event, emailRenderOptions({ allowRemoteImages: !EMAIL_EMBED_IMAGES, logoSource: '/assets/icon.png' }));
        return sendJson(res, 200, { event, decision, delivery: deliveryPlan(event, decision.rule), copy: notificationCopy(event), email: { subject: email.subject, text: email.text }, configuredChannels: CHANNEL_NAMES.filter(channelConfigured) });
    }
    if (req.method === 'GET' && url.pathname === '/api/notifications/email-preview') {
        const slug = String(url.searchParams.get('slug') || '').trim();
        const eventType = String(url.searchParams.get('eventType') || 'restock').trim();
        const theme = String(url.searchParams.get('theme') || EMAIL_THEME).trim().toLowerCase();
        if (!['auto', 'light', 'dark'].includes(theme))
            return sendJson(res, 400, { error: 'Email preview theme must be auto, light, or dark.' });
        let event;
        try {
            event = previewNotificationEvent(slug, eventType);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        let previewConfig;
        try {
            const current = storedAppConfig();
            previewConfig = normalizeAppConfig({
                ...current,
                emailDetailLevel: url.searchParams.get('detailLevel') ?? current.emailDetailLevel,
                emailTheme: theme,
                emailSubjectPrefix: url.searchParams.has('subjectPrefix') ? url.searchParams.get('subjectPrefix') : current.emailSubjectPrefix,
                emailDigestMaxItems: url.searchParams.get('digestMaxItems') ?? current.emailDigestMaxItems,
                emailExplainReason: url.searchParams.has('explainReason') ? url.searchParams.get('explainReason') === '1' : current.emailExplainReason,
                emailPriceCalculations: url.searchParams.has('priceCalculations') ? url.searchParams.get('priceCalculations') === '1' : current.emailPriceCalculations,
            }, current);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const email = renderEmail(event, emailRenderOptions({
            theme: previewConfig.emailTheme,
            detailLevel: previewConfig.emailDetailLevel,
            subjectPrefix: previewConfig.emailSubjectPrefix,
            digestMaxItems: previewConfig.emailDigestMaxItems,
            explainReason: previewConfig.emailExplainReason,
            priceCalculations: previewConfig.emailPriceCalculations,
            allowRemoteImages: true,
            logoSource: '/assets/icon.png',
        }));
        return sendEmailPreviewHtml(res, email.html);
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/products/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/products/'.length));
        const days = Number(url.searchParams.get('days') || 30);
        if (![7, 30, 90].includes(days))
            return sendJson(res, 400, { error: 'Choose a 7, 30, or 90 day insight window.' });
        const details = productDetailsForApi(slug, days);
        return details ? sendJson(res, 200, details) : sendJson(res, 404, { error: 'Product not found.' });
    }
    if (req.method === 'GET' && url.pathname === '/api/products') {
        const search = String(url.searchParams.get('search') || '').toLowerCase().trim();
        const watchOnly = url.searchParams.get('watchOnly') === '1';
        let products = Object.values(state.products).map(productForApi);
        if (url.searchParams.get('includeVariants') !== '1')
            products = products.filter((p) => !p.variantId || p.watched);
        if (watchOnly)
            products = products.filter((p) => p.watched);
        if (search)
            products = products.filter((p) => `${p.name} ${p.slug} ${p.category}`.toLowerCase().includes(search));
        products.sort((a, b) => Number(b.watched) - Number(a.watched) || a.name.localeCompare(b.name));
        return sendJson(res, 200, { products, count: products.length, ...watchWorkspace() });
    }
    if (url.pathname === '/api/collections' && req.method === 'GET')
        return sendJson(res, 200, { ...watchWorkspace(), capabilities: { memberEditing: true, purchasePlanning: true, watchWorkflow: true, budgetAlerts: true, alertDelivery: true } });
    if (url.pathname === '/api/collections' && req.method === 'POST') {
        const body = await readJsonBody(req);
        let name, slugs, budget;
        try {
            name = collectionName(body?.name);
            slugs = collectionMembers(body?.slugs ?? []);
            budget = collectionMoney(body?.budget === undefined ? null : body.budget, 'Budget');
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        if (watchCollections().length >= 50)
            return sendJson(res, 400, { error: 'A region can contain at most 50 collections.' });
        if (db.prepare('SELECT id FROM watch_collections WHERE region=? AND name=? COLLATE NOCASE').get(currentRegion(), name))
            return sendJson(res, 409, { error: 'A collection with that name already exists.' });
        const id = crypto.randomUUID();
        db.exec('BEGIN IMMEDIATE');
        try {
            db.prepare('INSERT INTO watch_collections(region,id,name,created_at,budget) VALUES(?,?,?,?,?)').run(currentRegion(), id, name, isoNow(), budget);
            saveCollectionMembers(id, slugs);
            db.exec('COMMIT');
        }
        catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
        return sendJson(res, 200, { ok: true, id, ...watchWorkspace() });
    }
    const collectionItemMatch = url.pathname.match(/^\/api\/collections\/([^/]+)\/items\/([^/]+)$/);
    if (collectionItemMatch && ['POST', 'PUT', 'DELETE'].includes(req.method)) {
        const id = decodeURIComponent(collectionItemMatch[1]);
        const slug = decodeURIComponent(collectionItemMatch[2]);
        const region = currentRegion();
        const previous = collectionItemRows(id, region).find((item) => item.slug === slug);
        if (req.method === 'POST') {
            if (previous)
                return sendJson(res, 409, { error: 'This item is already in the collection. Its current purchase record was kept.' });
            if (!state.watchlist.includes(slug) || !db.prepare('SELECT id FROM watch_collections WHERE region=? AND id=?').get(region, id))
                return sendJson(res, 404, { error: 'The watch or collection no longer exists.' });
            if (collectionItemRows(id).length >= 1000)
                return sendJson(res, 400, { error: 'A collection can contain at most 1000 items.' });
            let item;
            try {
                item = normalizeCollectionItem(await readJsonBody(req));
            }
            catch (err) {
                return sendJson(res, 400, { error: err.message });
            }
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare('INSERT INTO watch_collection_members(region,collection_id,slug,quantity,purchased_quantity,paid_total) VALUES(?,?,?,?,?,?)').run(region, id, slug, item.quantity, item.purchasedQuantity, item.paidTotal);
                reconcileWatchChanges(region, [id]);
                cancelSuppressedItemAlerts(region);
                db.exec('COMMIT');
            }
            catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
            return sendJson(res, 200, { ok: true, ...watchWorkspace(), product: productForApi(state.products[slug]) });
        }
        if (!previous)
            return sendJson(res, 404, { error: 'Item not found in this collection.' });
        if (req.method === 'DELETE') {
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare('DELETE FROM watch_collection_members WHERE region=? AND collection_id=? AND slug=?').run(region, id, slug);
                reconcileWatchChanges(region, [id]);
                db.exec('COMMIT');
            }
            catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        }
        else {
            const body = await readJsonBody(req);
            let item, rule;
            try {
                item = normalizeCollectionItem(body, previous);
                if (body.targetPrice !== undefined)
                    rule = normalizeWatchRule({ targetPrice: body.targetPrice, ...(body.targetPrice === null ? { availableUnderTarget: false } : {}) }, watchRule(slug));
            }
            catch (err) {
                return sendJson(res, 400, { error: err.message });
            }
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare('UPDATE watch_collection_members SET quantity=?,purchased_quantity=?,paid_total=? WHERE region=? AND collection_id=? AND slug=?').run(item.quantity, item.purchasedQuantity, item.paidTotal, region, id, slug);
                if (rule)
                    saveWatchRule(slug, rule, region);
                if (item.quantity !== previous.quantity || item.purchasedQuantity !== previous.purchasedQuantity)
                    reconcileWatchChanges(region, [id]);
                db.exec('COMMIT');
            }
            catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        }
        return sendJson(res, 200, { ok: true, ...watchWorkspace(), product: productForApi(state.products[slug]), ...(req.method === 'DELETE' ? { removedItem: previous } : {}) });
    }
    if (url.pathname.startsWith('/api/collections/') && ['PUT', 'DELETE'].includes(req.method)) {
        const id = decodeURIComponent(url.pathname.slice('/api/collections/'.length));
        if (!db.prepare('SELECT id FROM watch_collections WHERE region=? AND id=?').get(currentRegion(), id))
            return sendJson(res, 404, { error: 'Collection not found in this region.' });
        if (req.method === 'DELETE') {
            db.exec('BEGIN IMMEDIATE');
            try {
                cancelCollectionAlerts(id);
                db.prepare('DELETE FROM watch_collections WHERE region=? AND id=?').run(currentRegion(), id);
                autoBuy.invalidateIneligible(currentRegion());
                db.exec('COMMIT');
            }
            catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        }
        else {
            const body = await readJsonBody(req);
            let name, slugs, budget, delivery;
            const existing = db.prepare('SELECT name,notify_ready,budget,alerts_only,archived,budget_required,delivery_json FROM watch_collections WHERE region=? AND id=?').get(currentRegion(), id);
            try {
                delivery = normalizeAlertDelivery(body, normalizeAlertDelivery(safeJsonParse(existing.delivery_json, {})));
                name = collectionName(body?.name ?? existing.name);
                budget = collectionMoney(body?.budget === undefined ? existing.budget : body.budget, 'Budget');
                if (body?.archived !== undefined && typeof body.archived !== 'boolean')
                    throw new Error('Collection archive setting must be true or false.');
                if (body?.alertsOnly !== undefined && typeof body.alertsOnly !== 'boolean')
                    throw new Error('Collection alert mode must be true or false.');
                if (body?.budgetRequired !== undefined && typeof body.budgetRequired !== 'boolean')
                    throw new Error('Collection budget condition must be true or false.');
                if (body?.slugs !== undefined && body?.addSlugs !== undefined)
                    throw new Error('Choose either replacement watches or watches to add.');
                if (body?.slugs !== undefined || body?.addSlugs !== undefined)
                    slugs = collectionMembers(body.slugs ?? body.addSlugs);
                if (body?.addSlugs !== undefined)
                    collectionMembers([...new Set([...collectionItemRows(id).map(item => item.slug), ...slugs])]);
            }
            catch (err) {
                return sendJson(res, 400, { error: err.message });
            }
            if (body?.notifyReady !== undefined && typeof body.notifyReady !== 'boolean')
                return sendJson(res, 400, { error: 'Collection notification setting must be true or false.' });
            if (db.prepare('SELECT id FROM watch_collections WHERE region=? AND name=? COLLATE NOCASE AND id<>?').get(currentRegion(), name, id))
                return sendJson(res, 409, { error: 'A collection with that name already exists.' });
            db.exec('BEGIN IMMEDIATE');
            try {
                db.prepare('UPDATE watch_collections SET name=?,budget=?,alerts_only=?,budget_required=? WHERE region=? AND id=?').run(name, budget, body?.alertsOnly === undefined ? existing.alerts_only : body.alertsOnly ? 1 : 0, body?.budgetRequired === undefined ? existing.budget_required : body.budgetRequired ? 1 : 0, currentRegion(), id);
                db.prepare('UPDATE watch_collections SET delivery_json=? WHERE region=? AND id=?').run(JSON.stringify(delivery), currentRegion(), id);
                reconcileAlertDelivery(currentRegion(), id, true);
                if (budget !== existing.budget || (body?.budgetRequired !== undefined && body.budgetRequired !== Boolean(existing.budget_required)))
                    reconcileWatchChanges(currentRegion(), [id]);
                if (slugs !== undefined)
                    saveCollectionMembers(id, slugs, body.addSlugs !== undefined);
                if (body?.notifyReady !== undefined && body.notifyReady !== Boolean(existing.notify_ready)) {
                    db.prepare('UPDATE watch_collections SET notify_ready=? WHERE region=? AND id=?').run(body.notifyReady ? 1 : 0, currentRegion(), id);
                    reconcileWatchChanges(currentRegion(), [id]);
                }
                if (body?.archived !== undefined && body.archived !== Boolean(existing.archived)) {
                    db.prepare('UPDATE watch_collections SET archived=? WHERE region=? AND id=?').run(body.archived ? 1 : 0, currentRegion(), id);
                    reconcileWatchChanges(currentRegion(), [id]);
                }
                cancelSuppressedItemAlerts();
                db.exec('COMMIT');
            }
            catch (err) {
                db.exec('ROLLBACK');
                throw err;
            }
        }
        return sendJson(res, 200, { ok: true, ...watchWorkspace() });
    }
    if (req.method === 'PUT' && url.pathname.startsWith('/api/watch/') && url.pathname.endsWith('/collections')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/watch/'.length, -'/collections'.length));
        if (!state.watchlist.includes(slug))
            return sendJson(res, 404, { error: 'Product is not on the watchlist.' });
        const body = await readJsonBody(req);
        try {
            setWatchCollections(slug, body?.collections);
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        return sendJson(res, 200, { ok: true, product: productForApi(state.products[slug]), ...watchWorkspace() });
    }
    if (req.method === 'POST' && url.pathname !== '/api/watch/import/preview' && url.pathname.startsWith('/api/watch/') && url.pathname.endsWith('/preview')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/watch/'.length, -'/preview'.length));
        const product = Object.hasOwn(state.products, slug) ? state.products[slug] : null;
        if (!product)
            return sendJson(res, 404, { error: 'Product not found.' });
        const body = await readJsonBody(req);
        let rule;
        try {
            rule = normalizeWatchRule(body?.rule || {}, watchRule(slug));
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const event = { ...createEvent('restock', { ...product, inStock: false, status: 'SoldOut' }, { ...product, inStock: true, status: 'Available' }, true), conditionEntered: true };
        const decision = notificationDecision(event, notificationPreferences(), rule);
        const description = rule.purchasedAt ? 'Purchased: alerts are stopped until you mark this watch as still wanted.' : rule.availableUnderTarget
            ? `Alert when ${product.name} becomes available at or below ${rule.targetPrice} ${REGIONS[currentRegion()].currency}, or its price reaches that target while available.`
            : `Watch ${product.name} using the selected event settings${rule.targetPrice !== null ? ` and a price-change target of ${rule.targetPrice} ${REGIONS[currentRegion()].currency}` : ''}.`;
        return sendJson(res, 200, { description, decision, delivery: deliveryPlan(event, rule), copy: notificationCopy(event), configuredChannels: deliveryChannels(normalizeAlertDelivery(rule)), alertDelivery: normalizeAlertDelivery(rule), allActivity: notificationPreferences().allActivity });
    }
    if (req.method === 'GET' && url.pathname === '/api/watchlist') {
        const items = state.watchlist.map((slug) => productForApi(state.products[slug]) || {
            slug,
            name: slug,
            category: 'Unknown',
            status: 'Unknown',
            inStock: false,
            comingSoon: false,
            price: null,
            url: `${REGIONS[currentRegion()].origin}/${REGIONS[currentRegion()].path}/products/${slug}`,
            region: currentRegion(),
            watched: true,
        });
        return sendJson(res, 200, { products: items, count: items.length });
    }
    if (req.method === 'POST' && url.pathname === '/api/watch/import/preview') {
        const body = await readJsonBody(req, 256 * 1024);
        return sendJson(res, 200, previewWatchImport(body?.content, body?.fileName));
    }
    if (req.method === 'POST' && url.pathname === '/api/watch/import') {
        const body = await readJsonBody(req, 256 * 1024);
        if (!Array.isArray(body?.slugs))
            return sendJson(res, 400, { error: 'slugs must be an array.' });
        if (body.slugs.length > 1000)
            return sendJson(res, 400, { error: 'A watchlist import can add at most 1,000 products.' });
        const slugs = [...new Set(body.slugs.map((value) => String(value || '').trim()).filter(Boolean))];
        if (!slugs.length)
            return sendJson(res, 400, { error: 'Select at least one matched product to import.' });
        const hasProduct = (slug) => Object.hasOwn(state.products, slug);
        const notFound = slugs.filter((slug) => !hasProduct(slug));
        const alreadyWatched = slugs.filter((slug) => hasProduct(slug) && state.watchlist.includes(slug));
        const additions = slugs.filter((slug) => hasProduct(slug) && !state.watchlist.includes(slug));
        if (additions.length) {
            const insert = db.prepare('INSERT INTO watchlist(region,slug,created_at) VALUES(?,?,?) ON CONFLICT(region,slug) DO NOTHING');
            const createdAt = isoNow();
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const slug of additions)
                    insert.run(currentRegion(), slug, createdAt);
                db.exec('COMMIT');
            }
            catch (err) {
                try {
                    db.exec('ROLLBACK');
                }
                catch { }
                throw err;
            }
            state.watchlist.push(...additions);
            writeAppLog('info', 'watchlist', `Imported ${additions.length} product${additions.length === 1 ? '' : 's'} into the ${REGIONS[currentRegion()].label} watchlist.`, { slugs: additions });
        }
        return sendJson(res, 200, {
            ok: true,
            region: currentRegion(),
            added: additions.length,
            alreadyWatched,
            notFound,
            products: additions.map((slug) => productForApi(state.products[slug])),
            watchlist: state.watchlist,
        });
    }
    if (req.method === 'POST' && url.pathname === '/api/watch/add') {
        const body = await readJsonBody(req);
        const region = currentRegion();
        const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
        if (!Object.hasOwn(state.products, slug))
            return sendJson(res, 404, { error: 'Product not found in this region.' });
        let id = body.collectionId, name = null, quantity = 1, existing = null;
        try {
            if (id !== undefined && id !== null && typeof id !== 'string')
                throw new Error('Choose a valid collection.');
            if (body.collectionName !== undefined) {
                if (id)
                    throw new Error('Choose an existing collection or a new name.');
                name = collectionName(body.collectionName);
            }
            if (body.quantity !== undefined && !id && !name)
                throw new Error('Quantities belong to a collection.');
            quantity = normalizeCollectionItem({ quantity: body.quantity }).quantity;
            if (id) {
                existing = db.prepare('SELECT id,archived FROM watch_collections WHERE region=? AND id=?').get(region, id);
                if (!existing)
                    return sendJson(res, 404, { error: 'Collection not found in this region.' });
                if (existing.archived)
                    return sendJson(res, 409, { error: 'Restore this collection before adding products.' });
            }
            if (name) {
                if (watchCollections().length >= 50)
                    throw new Error('A region can contain at most 50 collections.');
                if (db.prepare('SELECT id FROM watch_collections WHERE region=? AND name=? COLLATE NOCASE').get(region, name))
                    return sendJson(res, 409, { error: 'A collection with that name already exists. Choose it from the destination list.' });
                id = crypto.randomUUID();
            }
            const members = id && !name ? collectionItemRows(id) : [];
            if (members.length >= 1000 && !members.some(item => item.slug === slug))
                throw new Error('A collection can contain at most 1000 items.');
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const alreadyWatched = state.watchlist.includes(slug);
        const alreadyMember = Boolean(id && collectionItemRows(id).some(item => item.slug === slug));
        db.exec('BEGIN IMMEDIATE');
        try {
            db.prepare('INSERT INTO watchlist(region,slug,created_at) VALUES(?,?,?) ON CONFLICT(region,slug) DO NOTHING').run(region, slug, isoNow());
            if (name)
                db.prepare('INSERT INTO watch_collections(region,id,name,created_at) VALUES(?,?,?,?)').run(region, id, name, isoNow());
            if (id && !alreadyMember) {
                db.prepare('INSERT INTO watch_collection_members(region,collection_id,slug,quantity) VALUES(?,?,?,?)').run(region, id, slug, quantity);
                reconcileWatchChanges(region, [id]);
                cancelSuppressedItemAlerts(region);
            }
            db.exec('COMMIT');
        }
        catch (err) {
            db.exec('ROLLBACK');
            throw err;
        }
        if (!alreadyWatched)
            state.watchlist.push(slug);
        return sendJson(res, 200, { ok: true, alreadyWatched, alreadyMember, collectionId: id || null, product: productForApi(state.products[slug]), ...watchWorkspace() });
    }
    if (req.method === 'POST' && url.pathname === '/api/watch') {
        const body = await readJsonBody(req);
        const region = currentRegion();
        const slug = String(body?.slug || '').trim();
        if (!slug)
            return sendJson(res, 400, { error: 'slug is required' });
        if (!Object.hasOwn(state.products, slug))
            return sendJson(res, 404, { error: 'Product not found in this region.' });
        let rule;
        try {
            rule = body?.rule ? normalizeWatchRule(body.rule, watchRule(slug)) : null;
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
        const alreadyWatched = state.watchlist.includes(slug);
        if (!alreadyWatched || rule) {
            db.exec('BEGIN IMMEDIATE');
            try {
                if (!alreadyWatched)
                    db.prepare('INSERT INTO watchlist(region,slug,created_at) VALUES(?,?,?) ON CONFLICT(region,slug) DO NOTHING').run(region, slug, isoNow());
                if (rule)
                    saveWatchRule(slug, rule, region);
                db.exec('COMMIT');
            }
            catch (err) {
                try {
                    db.exec('ROLLBACK');
                }
                catch { }
                throw err;
            }
        }
        if (!alreadyWatched)
            state.watchlist.push(slug);
        return sendJson(res, 200, { ok: true, product: productForApi(state.products[slug]), watchlist: state.watchlist });
    }
    if (req.method === 'POST' && url.pathname === '/api/watch/bulk') {
        const body = await readJsonBody(req);
        const slugs = [...new Set((Array.isArray(body?.slugs) ? body.slugs : []).map(String).filter((slug) => state.watchlist.includes(slug)))].slice(0, 1000);
        const action = String(body?.action || '');
        if (!slugs.length)
            return sendJson(res, 400, { error: 'Select at least one watched product.' });
        if (!['pause', 'resume', 'remove', 'purchased', 'wanted'].includes(action))
            return sendJson(res, 400, { error: 'Choose pause, resume, remove, purchased, or wanted.' });
        let pausedUntil = null;
        let ruleChange;
        if (action === 'pause') {
            const minutes = Number(body?.minutes || 0);
            pausedUntil = minutes > 0 ? new Date(Date.now() + Math.min(minutes, 525600) * 60000).toISOString() : 'indefinite';
            ruleChange = { pausedUntil };
        }
        else if (action === 'resume') {
            ruleChange = { enabled: true, pausedUntil: null };
        }
        else if (action === 'purchased' || action === 'wanted') {
            ruleChange = { purchasedAt: action === 'purchased' ? isoNow() : null };
        }
        if (action === 'remove') {
            removeWatches(slugs);
        }
        else {
            db.exec('BEGIN IMMEDIATE');
            try {
                for (const slug of slugs)
                    saveWatchRule(slug, ruleChange);
                db.exec('COMMIT');
            }
            catch (err) {
                try {
                    db.exec('ROLLBACK');
                }
                catch { }
                throw err;
            }
        }
        return sendJson(res, 200, { ok: true, action, affected: slugs.length, pausedUntil, products: slugs.map((slug) => productForApi(state.products[slug])).filter(Boolean) });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/watch/') && url.pathname.endsWith('/rules')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/watch/'.length, -'/rules'.length));
        if (!state.watchlist.includes(slug))
            return sendJson(res, 404, { error: 'Product is not on the watchlist.' });
        return sendJson(res, 200, { slug, rule: watchRule(slug), globalPreferences: notificationPreferences() });
    }
    if (req.method === 'PUT' && url.pathname.startsWith('/api/watch/') && url.pathname.endsWith('/rules')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/watch/'.length, -'/rules'.length));
        if (!state.watchlist.includes(slug))
            return sendJson(res, 404, { error: 'Product is not on the watchlist.' });
        const body = await readJsonBody(req);
        try {
            db.exec('SAVEPOINT save_watch_settings');
            let rule;
            try {
                rule = saveWatchRule(slug, body?.rule || body || {});
                if (body?.collections !== undefined)
                    setWatchCollections(slug, body.collections);
                db.exec('RELEASE save_watch_settings');
            }
            catch (err) {
                db.exec('ROLLBACK TO save_watch_settings');
                db.exec('RELEASE save_watch_settings');
                throw err;
            }
            return sendJson(res, 200, { ok: true, slug, rule, ...(body?.collections !== undefined ? { product: productForApi(state.products[slug]), ...watchWorkspace() } : {}) });
        }
        catch (err) {
            return sendJson(res, 400, { error: err.message });
        }
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/watch/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/watch/'.length));
        removeWatches([slug]);
        return sendJson(res, 200, { ok: true, watchlist: state.watchlist });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
        const limit = Math.min(250, Math.max(1, Number(url.searchParams.get('limit') || 100)));
        const recentEvents = state.events.slice(-limit).reverse();
        const eventIds = recentEvents.map((event) => event.id).filter(Boolean);
        const queueByEvent = new Map();
        const logsByEvent = new Map();
        if (eventIds.length) {
            const placeholders = eventIds.map(() => '?').join(',');
            for (const row of db.prepare(`SELECT event_id,channel,status,attempts,max_attempts,next_attempt_at,last_error,updated_at FROM notification_queue WHERE event_id IN (${placeholders})`).all(...eventIds)) {
                if (!queueByEvent.has(row.event_id))
                    queueByEvent.set(row.event_id, []);
                queueByEvent.get(row.event_id).push(row);
            }
            for (const row of db.prepare(`SELECT event_id,channel,status,detail,created_at FROM notification_log WHERE event_id IN (${placeholders}) ORDER BY id DESC`).all(...eventIds)) {
                if (!logsByEvent.has(row.event_id))
                    logsByEvent.set(row.event_id, []);
                logsByEvent.get(row.event_id).push(row);
            }
        }
        const events = recentEvents.map((event) => {
            const decision = notificationDecision(event);
            return { ...event, notificationDecision: decision, serverAlert: eventServerAlertSummary(event, decision, queueByEvent.get(event.id) || [], logsByEvent.get(event.id) || []) };
        });
        return sendJson(res, 200, { events, count: events.length });
    }
    if (req.method === 'POST' && url.pathname === '/api/check') {
        const result = await checkStore('manual');
        if (!result.skipped)
            scheduleMonitor();
        if (result.retryAfterAt) {
            res.setHeader('Retry-After', Math.max(1, Math.ceil((Date.parse(result.retryAfterAt) - Date.now()) / 1000)));
            return sendJson(res, 429, result);
        }
        return sendJson(res, result.ok === false ? 502 : 200, result);
    }
    if (req.method === 'GET' && url.pathname === '/api/notifications/preferences') {
        return sendJson(res, 200, { preferences: notificationPreferences() });
    }
    if (req.method === 'PUT' && url.pathname === '/api/notifications/preferences') {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, preferences: updateNotificationPreferences(body?.preferences || body || {}) });
    }
    if (req.method === 'POST' && url.pathname === '/api/notifications/test') {
        const body = await readJsonBody(req);
        const channel = body?.channel ? String(body.channel).toLowerCase() : null;
        if (channel && !CHANNEL_NAMES.includes(channel))
            return sendJson(res, 400, { error: `Channel must be one of: ${CHANNEL_NAMES.join(', ')}.` });
        const result = await sendTestNotification(channel);
        if (!result.configuredChannels || (channel && !channelConfigured(channel)))
            return sendJson(res, 409, { error: channel ? `${channel} is disabled or incomplete.` : 'No server-side notification channel is configured.', ...result });
        return sendJson(res, result.ok ? 200 : 502, result.ok ? result : { error: 'All configured notification channels failed.', ...result });
    }
    if (req.method === 'GET' && url.pathname === '/api/notifications/log') {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
        const rows = db.prepare('SELECT id,event_id,channel,status,detail,created_at FROM notification_log ORDER BY id DESC LIMIT ?').all(limit);
        return sendJson(res, 200, { notifications: rows, count: rows.length });
    }
    if (MOCK_MODE && req.method === 'POST' && url.pathname.startsWith('/api/mock/toggle/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/mock/toggle/'.length));
        const existing = mockCatalog().find((p) => p.slug === slug);
        if (!existing)
            return sendJson(res, 404, { error: 'mock product not found' });
        mockOverrides[slug] = { ...(mockOverrides[slug] || {}), status: existing.inStock ? 'SoldOut' : 'Available', present: true };
        return sendJson(res, 200, { ok: true, slug, status: mockOverrides[slug].status });
    }
    if (MOCK_MODE && req.method === 'POST' && url.pathname.startsWith('/api/mock/product/')) {
        const slug = decodeURIComponent(url.pathname.slice('/api/mock/product/'.length));
        const source = MOCK_PRODUCTS.find((product) => product.slug === slug);
        if (!source)
            return sendJson(res, 404, { error: 'mock product not found' });
        const body = await readJsonBody(req);
        const status = body?.status === undefined ? (mockOverrides[slug]?.status || source.status) : String(body.status);
        if (!['Available', 'SoldOut', 'ComingSoon'].includes(status))
            return sendJson(res, 400, { error: 'Mock status must be Available, SoldOut, or ComingSoon.' });
        const price = body?.price === undefined ? (mockOverrides[slug]?.price ?? source.price) : String(body.price);
        if (body?.variants !== undefined && (!Array.isArray(body.variants) || body.variants.length > 100))
            return sendJson(res, 400, { error: 'Provide at most 100 mock variants.' });
        if (body?.restockEtaAt !== undefined && body.restockEtaAt !== null && (typeof body.restockEtaAt !== 'string' || Number.isNaN(new Date(body.restockEtaAt).valueOf())))
            return sendJson(res, 400, { error: 'Mock restock date must be a valid date or null.' });
        mockOverrides[slug] = { status, price, present: body?.present !== false, restockEtaAt: body?.restockEtaAt === undefined ? mockOverrides[slug]?.restockEtaAt || null : body.restockEtaAt, ...(body?.variants !== undefined ? { variants: body.variants } : {}) };
        return sendJson(res, 200, { ok: true, slug, ...mockOverrides[slug] });
    }
    if (MOCK_MODE && req.method === 'POST' && url.pathname === '/api/mock/fault') {
        const body = await readJsonBody(req);
        if (body?.reset === true)
            mockFaults = { rateLimitOnceSeconds: 0, partialOmitSlugs: [], catalogSize: defaultMockCatalogSize };
        if (body?.rateLimitOnceSeconds !== undefined) {
            const seconds = Number(body.rateLimitOnceSeconds);
            if (!Number.isFinite(seconds) || seconds < 0 || seconds > 86400)
                return sendJson(res, 400, { error: 'Mock rate-limit delay must be between 0 and 86400 seconds.' });
            mockFaults.rateLimitOnceSeconds = Math.round(seconds);
        }
        if (body?.partialOmitSlugs !== undefined) {
            if (!Array.isArray(body.partialOmitSlugs) || body.partialOmitSlugs.length > 1000)
                return sendJson(res, 400, { error: 'Mock partial omissions must be an array of at most 1,000 slugs.' });
            mockFaults.partialOmitSlugs = [...new Set(body.partialOmitSlugs.map((slug) => String(slug).trim()).filter(Boolean))];
        }
        if (body?.catalogSize !== undefined) {
            const size = Number(body.catalogSize);
            if (!Number.isInteger(size) || size < 6 || size > 1000)
                return sendJson(res, 400, { error: 'Mock catalog size must be an integer from 6 to 1,000.' });
            mockFaults.catalogSize = size;
        }
        return sendJson(res, 200, { ok: true, faults: { ...mockFaults } });
    }
    return sendJson(res, 404, { error: 'Not found' });
}
const server = http.createServer(async (req, res) => {
    try {
        const requestHost = validatedRequestHost(req);
        res.gearbeaconHeaders = securityHeaders(req);
        if (!requestHost)
            return sendJson(res, 421, { error: 'Request host is not allowed.' });
        const origin = allowedRequestOrigin(req, requestHost);
        res.gearbeaconHeaders = securityHeaders(req, origin.allowed ? origin.origin : null);
        if (!origin.allowed)
            return sendJson(res, 403, { error: 'Request origin is not allowed.' });
        const requestTarget = String(req.url || '/');
        if (!requestTarget.startsWith('/') || requestTarget.startsWith('//'))
            return sendJson(res, 400, { error: 'Request target is invalid.' });
        const url = new URL(requestTarget, `http://${requestHost}`);
        if (url.pathname === '/healthz')
            return sendJson(res, 200, { ok: true, name: 'GearBeacon', version: APP_VERSION, packageVersion: RUNNING_BUILD.version });
        if (url.pathname === '/readyz') {
            const ready = ACTIVE_REGIONS.every(region => monitoring.health(monitors[region], staleAfterSeconds()).ok);
            return sendJson(res, ready ? 200 : 503, { ok: ready, version: APP_VERSION });
        }
        if (url.pathname.startsWith('/api/')) {
            try {
                decodeURIComponent(url.pathname);
            }
            catch (err) {
                if (err instanceof URIError)
                    return sendJson(res, 400, { error: 'Request URL contains invalid encoding.' });
                throw err;
            }
            return await handleApi(req, res, url);
        }
        if (!['GET', 'HEAD'].includes(req.method || 'GET'))
            return sendText(res, 405, 'Method not allowed');
        const file = staticFileFor(url.pathname);
        if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
            return sendText(res, 404, 'Not found');
        }
        const body = fs.readFileSync(file);
        res.writeHead(200, { ...commonResponseHeaders(res), 'Content-Type': contentType(file), 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
        res.end(body);
    }
    catch (err) {
        console.error('[http]', err);
        const status = Number(err?.statusCode) || 500;
        writeAppLog('error', 'http', 'Unhandled request failure.', { method: req.method, path: req.url, error: String(err?.message || err) });
        if (!res.headersSent)
            sendJson(res, status, { error: publicErrorMessage(err, status) });
        else
            res.end();
    }
});
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.timeout = 120_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 64;
server.maxRequestsPerSocket = 100;
async function start() {
    if (!isLoopbackHost(BIND_HOST) && ACCESS_MODE === 'local') {
        throw new Error('Refusing to expose an unauthenticated local-mode server on a non-loopback address. Use authenticated private mode for remote access.');
    }
    if (ACCESS_MODE === 'proxy' && !isLoopbackHost(BIND_HOST)) {
        throw new Error('Refusing proxy mode on a non-loopback bind. Keep GearBeacon reachable only through a same-host HTTPS reverse proxy.');
    }
    initializeOwnerAuthentication();
    console.log('');
    console.log(`  GearBeacon v${APP_VERSION}`);
    console.log('  Know the second it\'s back.');
    console.log('');
    console.log(`  Regions:     ${ACTIVE_REGIONS.map((region) => REGIONS[region].label).join(', ')}`);
    console.log(`  Poll:        ${POLL_SECONDS}s`);
    console.log(`  Access:      ${ACCESS_MODE}${authenticationRequired() ? ' · owner authentication' : ' · loopback only'}`);
    console.log(`  Bind:        ${BIND_HOST}:${PORT}`);
    console.log(`  Mock mode:   ${MOCK_MODE ? 'ON' : 'off'}`);
    console.log(`  ntfy:        ${NTFY_TOPIC ? 'configured' : 'off'}`);
    console.log(`  Discord:     ${DISCORD_WEBHOOK_URL ? 'configured' : 'off'}`);
    console.log(`  Webhook:     ${GENERIC_WEBHOOK_URL ? 'configured' : 'off'}`);
    console.log(`  Gotify:      ${GOTIFY_BASE_URL && GOTIFY_TOKEN ? 'configured' : 'off'}`);
    console.log(`  Email:       ${smtpConfigured() ? 'configured' : 'off'}`);
    console.log(`  Data:        ${USER_DATA_DIR}`);
    console.log(`  Database:    ${path.basename(DB_FILE)} · schema v${schemaVersion()}`);
    console.log('');
    if (setupRequired()) {
        console.log('');
        console.log('  OWNER SETUP REQUIRED');
        console.log(`  Setup token: ${setupToken}`);
        console.log('  Enter this token in the dashboard once, then create your owner password.');
    }
    console.log('');
    server.listen(PORT, BIND_HOST, () => {
        console.log(`  Dashboard:   http://localhost:${PORT}`);
        if (!isLoopbackHost(BIND_HOST))
            console.log(`  Private URL: http://YOUR-SERVER-IP:${PORT} (use HTTPS through a reverse proxy outside a trusted LAN/VPN)`);
        console.log('');
    });
    await Promise.all(ACTIVE_REGIONS.map((region) => regionContext.run(region, async () => {
        await checkStore('startup');
        scheduleMonitor();
    })));
    scheduleBackups();
    scheduleNotificationWorker();
    scheduleUpdateCheck();
    writeAppLog('info', 'app', `GearBeacon v${APP_VERSION} started.`, { regions: ACTIVE_REGIONS, accessMode: ACCESS_MODE, platform: `${process.platform}/${process.arch}` });
}
function shutdown(signal) {
    if (updateCheckTimer)
        clearTimeout(updateCheckTimer);
    for (const timer of monitorTimers.values())
        clearTimeout(timer);
    if (backupTimer)
        clearTimeout(backupTimer);
    if (notificationWorkerTimer)
        clearInterval(notificationWorkerTimer);
    try {
        for (const region of ACTIVE_REGIONS)
            flushState(region);
    }
    catch (err) {
        console.error('[data] final save failed:', err?.message || err);
    }
    try {
        db.exec('PRAGMA wal_checkpoint(FULL)');
    }
    catch { }
    server.close(() => {
        try {
            db.close();
        }
        catch { }
        process.exit(0);
    });
    setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
start().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
