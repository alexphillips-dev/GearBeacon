# GearBeacon v1.4.5 — Purchase safeguards, reliable recovery and monitoring

This release includes both development updates, v1.4.3 and v1.4.4, and all other changes since v1.4.2. The SQLite schema stays at v15 and the portable backup format stays at v10.

## Before upgrading

Review **Operations > Purchases** if you previously removed and re-added a watch or reversed a purchase plan change. Pause any instruction you no longer want. GearBeacon cannot reconstruct past reversals or recall an order already submitted.

## Watches and purchasing

- Removing a watch or marking it purchased now pauses its purchase instruction immediately. This applies to individual and bulk actions.
- Archiving a selected collection, removing an item or reducing the remaining quantity below the authorized amount also pauses the instruction. Undoing an edit requires fresh authorization to resume purchasing.
- Queued and preparing attempts are cancelled when eligibility is lost. The optional experimental checkout companion still requires separate owner authorization.

## Backups and restore

- Long backup intervals up to 720 hours use a persistent deadline that survives restarts and unrelated settings changes. An overdue backup runs once.
- Mock primary backups now rotate in `mock-backups`. Earlier files stay in place. GearBeacon preserves files without a matching backup record and excludes them from automatic selection and rotation.
- Preview and restore reject incomplete regional data before replacing existing records. Large Activity and product histories retain entries beyond 100,000 rows. Restore reports the saved counts.
- Startup fills in missing Activity fields in one database operation. It preserves existing values and skips unnecessary writes when older entries lack names or product IDs.
- Restoring a region clears obsolete observations and queued inventory alerts. The dashboard refreshes settings, notification preferences and Activity, and the server reschedules polling.

## Monitoring and notifications

- Malformed or incomplete Store responses preserve confirmed stock and pending evidence. The dashboard, Operations and readiness checks distinguish degraded coverage from a complete catalog. Sustained failures trigger the configured operational warning.
- Manual and scheduled checks respect the longest Store retry deadline, including across restarts.
- Exact and Any variant watches recognize rapid price changes after an above-target restock, including a return to the original price, without duplicate alerts.
- Pausing or removing a watch cancels unsent individual alerts and prevents failed sends from reviving them. Independent All activity routes remain available.
- Digests inside quiet hours wait until the first allowed local minute, including across midnight and daylight-saving changes. Immediate restocks retain their override.

## Dashboard, deployment and testing

- Changing Stores through the picker, Activity, collections or notification links clears stale selections and drafts. Browser alert history is scoped to each Store.
- Update preparation shows the Docker helper for detected containers and distinguishes local and Compose commands when image metadata is unavailable.
- Docker builds upgrade Alpine BusyBox, its shell and the SSL client. The build contract checks for these packages.
- Platform CI runs the full server suite. New recovery, catalog validation and delivery scheduling modules use strict TypeScript checks. Expanded tests cover restart, restore, delayed alerts, regional navigation, multi-store pagination and purchase reversals.

## Upgrading from v1.4.2

1. Create and verify a backup. Retain the compatible database and matching installation key for rollback.
2. Install the matching v1.4.5 server files or image. If you use the checkout companion, update it from the matching Source archive and keep its vault with the original account.
3. Restart GearBeacon, hard-refresh your browser and confirm the next Store check and backup settings.

Source installations require Node.js 22.13 or newer. See the [changelog](https://github.com/alexphillips-dev/GearBeacon/blob/v1.4.5/docs/CHANGELOG.md) for earlier versions.

GearBeacon remains independent from Ubiquiti. UniFi and Ubiquiti are trademarks of Ubiquiti Inc.
