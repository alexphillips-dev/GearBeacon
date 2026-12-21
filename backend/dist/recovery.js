"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.validateBackupShape = validateBackupShape;
function record(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function timestamp(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value));
}
function validateBackupShape(snapshot, supported) {
    const portable = snapshot.format === 'GearBeaconBackup';
    const current = portable && snapshot.formatVersion === 10;
    if (portable && (!Number.isInteger(snapshot.formatVersion) || Number(snapshot.formatVersion) < 1)) {
        throw new Error('Invalid backup format version.');
    }
    if ((current || snapshot.settings !== undefined) && !record(snapshot.settings))
        throw new Error('Invalid backup settings.');
    if (current && (!record(snapshot.autoBuy) || !record(snapshot.regions)))
        throw new Error('Incomplete backup.');
    if (snapshot.regions !== undefined) {
        if (!record(snapshot.regions) || !Object.keys(snapshot.regions).length)
            throw new Error('Invalid backup regions.');
        const keys = Object.keys(snapshot.regions);
        if (keys.some(key => !supported.includes(key)))
            throw new Error('Unknown backup region.');
        if (current && (!Array.isArray(snapshot.activeRegions) || snapshot.activeRegions.length !== keys.length
            || new Set(snapshot.activeRegions).size !== keys.length || snapshot.activeRegions.some(key => !keys.includes(key)))) {
            throw new Error('Backup regions do not match the region list.');
        }
    }
    else if (snapshot.region !== undefined && !supported.includes(String(snapshot.region))) {
        throw new Error('Unknown backup region.');
    }
    const ids = new Set();
    const regions = record(snapshot.regions) ? Object.values(snapshot.regions) : [snapshot];
    for (const value of regions) {
        if (!record(value))
            throw new Error('Missing backup region data.');
        for (const key of ['watchlist', 'events', 'collections', 'conditionState', 'monitoringCoverage', 'inventoryHistory', 'productHistory']) {
            if ((current || value[key] !== undefined) && !Array.isArray(value[key]))
                throw new Error('Invalid backup list for ' + key + '.');
        }
        for (const key of ['products', 'watchCreatedAt', 'watchRules']) {
            if ((current || value[key] !== undefined) && !record(value[key]))
                throw new Error('Invalid backup data for ' + key + '.');
        }
        if (!Array.isArray(value.watchlist) && !record(value.products) && !Array.isArray(value.events))
            throw new Error('Empty backup region.');
        if (Array.isArray(value.watchlist) && (new Set(value.watchlist).size !== value.watchlist.length
            || value.watchlist.some(slug => typeof slug !== 'string' || !slug.trim())))
            throw new Error('Invalid watchlist in backup.');
        if (record(value.watchRules) && !Object.values(value.watchRules).every(record))
            throw new Error('Invalid backup watch rule.');
        if (record(value.watchCreatedAt) && !Object.values(value.watchCreatedAt).every(timestamp))
            throw new Error('Invalid watch creation time.');
        if (Array.isArray(value.events))
            for (const event of value.events) {
                if (!record(event) || typeof event.id !== 'string' || !event.id || ids.has(event.id)
                    || (current && !timestamp(event.detectedAt)))
                    throw new Error('Invalid or duplicate Activity event in backup.');
                ids.add(event.id);
            }
        if (Array.isArray(value.productHistory) && value.productHistory.some(row => !record(row) || typeof row.slug !== 'string' || !row.slug || !timestamp(row.observedAt)))
            throw new Error('Invalid product history in backup.');
        if (Array.isArray(value.conditionState) && value.conditionState.some(row => !record(row) || typeof row.slug !== 'string' || (row.matched !== 0 && row.matched !== 1 && typeof row.matched !== 'boolean')))
            throw new Error('Invalid watch condition in backup.');
        if (current && Array.isArray(value.collections) && value.collections.some(item => !record(item) || !Array.isArray(item.items)))
            throw new Error('Missing collection purchase plans.');
    }
}
