# GearBeacon v1.4.3 — Purchase safeguards, reliable recovery and monitoring

- Removing a watch, marking it purchased or making a selected plan ineligible now pauses its purchase instruction in the same transaction. Reversing the edit requires fresh authorization.
- Long backup intervals use a persistent deadline. Mock primary backups rotate separately. Older files without a matching backup record are preserved.
- Restore checks the backup structure before writing, retains Activity and product history beyond 100,000 entries, clears obsolete observations and delivery jobs, and refreshes schedules and browser settings.
- Incomplete Store responses preserve confirmed inventory. Health indicators distinguish partial checks, and automatic and manual polls respect the longest Store wait.
- Fixed missed available-at-target alerts after a rapid price change. Pausing or removing a watch cancels unsent individual messages. Daily digests inside quiet hours move to the end of the quiet window.
- Regional navigation clears selections and scopes browser alerts to the selected Store. Container installations show the Docker update command.
- The platform workflow runs the full server test suite. New monitoring and recovery modules have strict TypeScript checks.

## Upgrading from v1.4.2

1. Prepare and verify a backup before replacing application files. Retain the compatible database and matching installation key for rollback.
2. Install the matching v1.4.3 server files or image. If you use the optional checkout companion, update it from the matching Source archive and keep its private vault with the original account.
3. Restart GearBeacon and hard-refresh the dashboard. Rerun the matching Windows installer if the Scheduled Task launcher needs updating.
4. SQLite schema v15 and portable export format v10 remain unchanged. Existing watches, rules, collections, history, settings, encrypted integrations, and owner access are retained.

Review any purchase instructions for watches or plans removed and restored before this upgrade. GearBeacon cannot infer earlier reversals from the current watchlist. Mock backups now use `mock-backups`. Older backup files remain in their original directory.

Source installations require Node.js 22.13 or newer. The optional auto-buy feature remains experimental and requires explicit owner authorization, a reusable saved payment method, and a separately running companion. Automated checkout validation uses isolated fixtures; real-account compatibility remains dependent on owner setup. This change does not initiate an update or purchase.

See [the changelog](CHANGELOG.md) for earlier versions and [.github/RELEASE_CHECKLIST.md](../.github/RELEASE_CHECKLIST.md) for candidate and stable publication requirements.

Review active purchase instructions before upgrading. If you previously removed and re-added a watch, pause any instruction you no longer want. Past changes cannot be reconstructed from the current watchlist. Existing mock backups remain in their original directory.

GearBeacon remains independent from Ubiquiti. UniFi and Ubiquiti are trademarks of Ubiquiti Inc.
