# GearBeacon changelog

The `0.1.x` series records GearBeacon's private pre-1.0 development milestones. The first release promoted to `main` is v1.0.0.

## v1.4.5 — Reliable startup after large restores

- Includes all v1.4.3 and v1.4.4 development changes since v1.4.2.
- Startup fills missing Activity fields in one database operation. It preserves existing values and skips entries without recoverable details so large histories no longer trigger repeated writes.
- The browser pagination test resets both Store histories so scheduled mock checks cannot change the expected page count.

## v1.4.4 — Container updates (development)

- Includes all v1.4.3 development changes below since the last stable release, v1.4.2.
- Docker builds now update the Alpine BusyBox, shell and SSL client packages. The build contract checks that all three stay on the upgrade list.

## v1.4.3 — Purchase safeguards, reliable recovery and monitoring (development)

- Removing a watch, marking it purchased or making a selected plan ineligible now pauses its purchase instruction in the same transaction. Reversing the edit requires fresh authorization.
- Long backup intervals use a persistent deadline. Mock primary backups rotate separately. Older files without a matching backup record are preserved.
- Restore checks the backup structure before writing, retains Activity and product history beyond 100,000 entries, clears obsolete observations and delivery jobs, and refreshes schedules and browser settings.
- Incomplete Store responses preserve confirmed inventory. Health indicators distinguish partial checks, and automatic and manual polls respect the longest Store wait.
- Fixed missed available-at-target alerts after a rapid price change. Pausing or removing a watch cancels unsent individual messages. Daily digests inside quiet hours move to the end of the quiet window.
- Regional navigation clears selections and scopes browser alerts to the selected Store. Container installations show the Docker update command.
- The platform workflow runs the full server test suite. New monitoring, delivery scheduling and recovery modules have strict TypeScript checks.

## v1.4.2 — Reliable actions, monitoring, delivery, and deployment

Prepared November 3, 2026. Includes every change since v1.4.1. See the [complete release notes](RELEASE_NOTES.md).

- Standardized displayed versions, changelog headings, update messages, and GitHub release titles on the lowercase `v` prefix.
- Keep Set up auto-buy directly above the other Watchlist card actions in a shared bottom action area, including compact and mobile layouts.
- Fixed Linux/macOS service installation and updates under restrictive umasks so nested web assets remain readable by the service account while application data stays private. Native installers now preserve package build identity, and the Windows service launcher reports the application's exit code.
- Validate imported product records before creating a safety backup or changing state. Support bundles now redact IPv6 addresses and address fields as well as IPv4 addresses.
- Bound SMTP connection and TLS negotiation time so a stalled server cannot block delivery processing. A message accepted by the SMTP server remains successful if the subsequent QUIT exchange fails.
- Confirm restock dates independently when a date first appears or changes during sellout confirmation. Stock insights count actual restock events without counting restock-date events, and health freshness follows the saved or updated polling interval.
- Updated Playwright to 1.64.1, axe-core to 4.14.0, and pinned CI, packaging, and security actions. Container builds now also install Alpine security updates for musl, musl-utils, and zlib alongside OpenSSL.
- Watched items now create a distinct restock-date Activity event when the Store changes from no date to a date on two complete checks, including a date published with a sellout. New restock-date alerts are enabled by default, with global and per-watch controls; server channels, browser notifications, grouped messages, and email include the announced date. Date changes and removals update the confirmed product after two checks without announcing another newly published date.

## v1.4.1 — Delivery recovery and safer state changes

Prepared September 25, 2026. Includes every change since v1.4.0. See the [complete release notes](https://github.com/alexphillips-dev/GearBeacon/blob/v1.4.1/docs/RELEASE_NOTES.md).

- Adding a watch with an alert rule now commits both together, and bulk pause, resume, purchased, and wanted actions commit all selected watches together. Failed writes roll back rules, collection purchase state, and delivery changes.
- Watch removals now commit the database and collection baselines before updating the live watchlist. Failed single or bulk removals leave every selected watch in place, including after a later Store check.
- Removed a redundant delayed whole-state save after watchlist changes. Watch and rule updates already commit before the API responds; the extra timer could crash the server if another SQLite writer held a lock.
- Store checks now commit product state, activity, delivery jobs, and observation evidence together before reporting success, so an abrupt stop cannot leave a recorded restock with stale stock data.
- Secondary recovery copies now carry an installation ID. Retention and abandoned-temp cleanup touch only copies made by that installation; older copies remain available when recorded in backup history, but must be removed manually when no longer needed.
- Reinstalling the Windows service now replaces its web assets without nesting a second `web` directory. Operations refreshes visible counts and warnings during background polling and on reconnection while preserving keyboard focus.
- Secondary backup retention now recognizes only GearBeacon backup filenames and leaves unrelated files in a shared destination alone. GearBeacon no longer changes the permissions of an existing secondary directory; plaintext copies receive owner-only file permissions on Unix. Windows checkout vaults now use private ACLs and account-scoped DPAPI protection for their key, with automatic migration of older raw keys on writable open. Source launchers no longer show a stale version, and malformed API paths return a client error.
- Kept the Store request deadline active through response-body parsing so a stalled catalog cannot stop the monitor loop. Backup restores now reject incompatible regions before changing purchase state and roll back all regions and settings together on failure. Primary SQLite backups become visible only after validation; failed copies are removed. Product alert settings and auto-buy arming now save their related watch changes atomically.
- Added failed notification controls in Operations > Delivery: retry, dismiss one, or dismiss all. The attention banner opens that section, and dismissal clears the active warning while retaining delivery history. After a failed Store check recovers, network-related terminal delivery failures from that outage are requeued for one bounded retry cycle; alert expiry and channel rules still apply.
- Kept automatic delivery recovery pending through partial Store catalogs and service restarts. A complete Store check resumes eligible failed jobs once and clears the persisted recovery window.
- Removed abandoned primary and secondary backup temporary files after a crash once they are at least a day old and their creating process has exited. Startup and periodic cleanup leave completed backups, recent files, and unrelated files untouched.
- Store the secondary backup owner ID before the first primary snapshot so its recovery copy remains discoverable after a restore. An interrupted notification response now qualifies for the bounded outage recovery retry.

## v1.4.0 — Optional purchasing, stronger security, and clearer Activity

Released September 21, 2026. Includes every change since v1.3.0. See the [1.4.0 release notes](https://github.com/alexphillips-dev/GearBeacon/releases/tag/v1.4.0).

- Updated CodeQL to 4.38.1, Docker Buildx setup to 4.4.1, Docker build/push to 7.4.0, and QEMU setup to 4.4.0 with full commit pins. Grouped CodeQL dependency updates, added companion dependency monitoring, and required all CodeQL actions in the security contract. Release promotion now preserves merge ancestry and fast-forwards dev to main before development resumes.
- Added explicit v1.3.0/schema-v13 upgrade coverage for validated migration backups, retained watches, and monitoring after the v1.4.0/schema-v15 upgrade.
- Kept the alert-delivery fixture's application port reserved until its mock webhook has a separate listener, preventing OS port reuse from routing startup probes to the wrong server.

- Stabilized CI accessibility checks by waiting for active CSS transitions before measuring contrast, made updater-fixture deadlines deterministic with coverage for delayed startup and retries, and allowed slower first-use Windows key protection during test-server startup while failing promptly if the process exits.
- Hardened general application security: removed the unauthenticated remote-bind escape hatch and stopped startup on invalid saved configuration; added configurable absolute session expiry and idle locking that excludes background polling, fresh owner verification for sensitive settings/data transfers, and optional authenticator codes with single-use recovery codes. Schema v15 signs existing browsers out once after a validated migration backup.
- Protected Windows installation keys with account-scoped DPAPI and verified private ACLs for source, portable, and service installs; retained owner-only Unix permissions and documented encrypted transfer/rollback requirements. Portable recovery excludes owner security policy, MFA material, and private network approvals.
- Restricted notification requests to configured origins with DNS address pinning, explicit private-host approval, metadata/link-local blocking, no redirects, and bounded responses. Update helpers now require signed repository/workflow/tag/commit provenance before installation; release workflows include verification bundles and Docker retains the verified image digest.

- Added compact teal NEW TO STORE badges to newly discovered Activity listings and NOW AVAILABLE badges to Coming soon → In stock events. New listings show their availability at detection, upcoming items show Still coming soon when unchanged, and launch transitions use Coming soon for instead of Back after. Cards remain separate, with the same labels in accessible descriptions and event details.
- Fixed a false sign-in failure caused by Stripe's transparent one-pixel verification helper. Account confirmation and visible security challenges now have separate setup results; expanded helpers and active challenges still stop checkout. Card-entry forms now explain that entered payment details cannot be saved for unattended auto-buy, with an explicit exit path when no reusable card is available. Diagnostics never read card-field values.
- Made companion setup output easier to scan with numbered steps and retries, failed checks and indented guidance first, aligned status labels, word wrapping, and separate save/verification/cancellation summaries. Supported terminals use color; redirected output and `NO_COLOR` remain plain text. Previous attempts remain in scrollback.
- Clarified address-profile setup with individual checkout checks, retry in the same browser, and an explicit SAVED confirmation after emptying the cart. Fixed validation errors falling through to a generic installation error. Added local `profiles` inspection and a `verify` browser comparison that preserves saved profiles and purchase rules. Settings now distinguishes pairing from a reported saved profile; the Auto-buy wiki includes setup, verification, and troubleshooting steps.
- Auto-buy setup instructions now expand by default only when no companion is paired, preserving manual toggles during refreshes. Pairing shows its mode and expiry label beside a compact field containing only the selectable code; both clear after pairing.
- Fixed auto-buy setup incorrectly blocking the Store's cart creation/update requests when their variables or response fragments contained purchase/payment names. Checkout guards now inspect the executed mutation fields; order submission still requires authorization.
- Added optional auto-buy: exact-variant purchase instructions with quantity, final-total cap including tax/shipping/surcharges, expiry, explicit owner authorization, pause controls, and one successful order per authorization.
- Added an optional Playwright checkout companion with sandboxed Chromium, one-time pairing, encrypted Store sessions and durable submission journals. Browser checkout validates the full cart, account session, saved address, selected masked card, shipping service, currency, and Store totals. Unknown order outcomes block further checkout and require reconciliation; challenges and unrecognized checkout details pause without bypasses.
- Added Watchlist setup/status UI, General > Auto-buy, Operations > Purchases, and scoped purchase accounting. Added schema-v14 migration and format-v10 exports; SQLite backups and JSON restores cannot reactivate old purchase instructions or companion tokens. Monitoring remains credential-free.
- Added backend and real-browser mock checkout tests, including authorization, duplicate claims, paused/stale rules, restart uncertainty, recovery, privacy, and responsive accessible setup. Real Ubiquiti authenticated checkout and unattended saved-payment compatibility still require owner setup and verification; no real order was placed during development.

## v1.3.0 — Live Activity, flexible alerts, and easier settings

Released September 14, 2026. Includes every development change since v1.2.0. See the [1.3.0 release notes](https://github.com/alexphillips-dev/GearBeacon/releases/tag/v1.3.0).

- Release validation now runs Activity context and update-channel tests across the CI platform matrix. Corrected the delayed-delivery restart fixture to capture startup deliveries and assert that a due job resumes with its original context.
- Source-package rehearsal now accepts the full installed prerelease version and verifies that disabled online checks do not claim a verified update result.
- Corrected imported-history duration assertions to account for elapsed request time at the rolling-window boundary, with deterministic boundary clipping on every run.
- Updater fixtures now invoke a literal runner script with separate path arguments instead of an inline shell command, and validate paths containing spaces, ampersands, and quotes.
- Prerelease package metadata now selects dev before considering the workflow's dispatch branch, preventing candidates built from main from following stable updates. Explicit build-channel overrides remain supported.
- Operations now rejects older overlapping responses and errors after a newer refresh starts, preventing stale warnings and shortcut destinations from replacing recovered data. Browser regression coverage deliberately delivers the older response last.

- Added a compact blue `update available · vX.Y.Z` button below the main header on every tab. It opens matching release notes in a new tab, or Settings > General > Application when no notes link is available, and preserves Activity reading position and keyboard focus when it appears.
- Update checks now run on server startup and daily, with shared results across browsers and retry/rate-limit handling. Main installations follow published stable releases; dev installations compare the running commit with dev, including newer commits with the same version. Source, packaged, and container builds retain channel/commit identity. Downloads and installation remain owner-initiated. See [update checks and channels](UPDATES.md).

- Added consistent vertical spacing between the Store choices, field rows, and access options in Settings > General > Stores & access, including fields that stack on mobile, so labels no longer crowd the controls above them.

- Replaced the card and alert-rule “Why?” controls with compact question-mark buttons, descriptive accessible labels, and tooltips. Fixed the shared alert explanation dialog's cramped edges and horizontal scrollbar with padded content, a contained sticky header, and wrapping long names; empty result messages no longer leave a blank bar below the explanation.

- Added current availability and check freshness, current watch/collection membership, exact variant identity, and event-price comparisons against the current target to individual Activity cards and details. A 30-day observed-low indicator requires sufficient retained history for that Store and exact item, ending at the event. Original event snapshots remain unchanged.
- Activity delivery badges now name suppression reasons and successful channels. Added Today/Yesterday/date separators and totals for all matching events across pages, using the configured timezone for headings and calendar-date filters. Every event remains an individual 64-pixel card, with automatic arrivals and reading/focus preservation. See the [Activity guide](ACTIVITY.md).

- Split each Settings category into compact section tabs, including separate notification, recovery, security, privacy, and Operations pages. Each category remembers its last section in this browser; switching sections preserves unsaved inputs. Added scoped keyboard navigation, mobile wrapping, and links that reveal the relevant settings section. See the [Settings navigation guide](SETTINGS.md).

- Activity restock rows now show “In stock” in green to match the restock icon, including a darker light-theme shade that keeps the text readable on hover.
- Activity sellout rows now show the “Sold out” status in the same red as the sellout icon, with readable shades in both themes.
- Activity price decreases now use a blue icon and savings amount/percentage, with theme-specific shades for dark and light mode. Price increases retain their amber accent; arrows and before/after values continue to show the direction.

- Added per-watch and per-collection server delivery channels with Use defaults, explicit channel choices, disabled/unconfigured channel explanations, effective rule previews, and cancellation of pending/failed jobs when a channel is removed. Collection-only overrides and browser-popup preferences retain their existing behavior.
- Added optional expiry for restock, target-price, price-drop, and collection-ready alerts, enforced before delivery and retries. Queued jobs retain their original expiry ceiling; shorter current settings apply immediately. Expired alerts remain in Activity with an Expired outcome and cannot be revived through Retry failed.
- Delayed alerts (at least one minute old) now show the original detection time plus separately labeled current confirmed or last-known status. Exact-variant evidence stays scoped to the triggering variant. ntfy, Discord, Gotify, webhooks, email, and grouped/digest messages include this context; original events remain unchanged. Grouped text stays bounded and diagnostics redact product context.
- Added product freshness indicators to Watchlist cards/compact lists, Browse cards, and product details. Complete confirmed checks, pending changes, stale checks, and unknown coverage are distinguished without replacing cards or unsaved rule forms during refreshes.
- Added backup-protected schema-v13 migration and format-v9 recovery exports preserving channel selections and expiry. Existing watches, collections, and older imports retain default channels and no expiry. Added deterministic delivery/freshness/recovery tests and desktop/mobile/light/dark/keyboard browser coverage. See [delivery and freshness guidance](ALERT_DELIVERY.md).

- Added a compact README badge row beneath the banner for the latest release, main-branch CI status, Apache 2.0 license, supported desktop platforms, Docker image hosting, and Wiki documentation.
- Added an opt-in **Only notify when this collection is within budget** condition under the existing collection Alerts button. Readiness combines recorded spending, remaining quantities, and confirmed qualifying variant prices; unknown costs and pending prices block qualification. Cards, details, and alert explanations show the blocker. Rule/budget edits establish a baseline and cancel obsolete pending deliveries; existing item-alert overrides remain intact.
- Added backup-protected schema-v12 migration and format-v8 recovery exports for the budget condition. Existing collections and older recovery files default it off; quantities, payments, alert settings, and readiness state survive upgrades and recovery.
- Made background refreshes reuse unchanged product, collection, and Activity rows, retain dropdown options, coalesce overlapping refresh requests, and reject stale responses after edits or region changes. Unsaved notification preferences remain intact. Hidden tabs defer catalog rendering and retain the lightweight browser-alert check when permission is enabled; server monitoring and notification delivery continue independently.
- Activity automatically checks for new cards every second while visible. New cards appear above the page being read, preserving the visible card and keyboard focus when scrolled; staying at the top follows arrivals immediately. Older pages remain available beneath a separate Latest activity section. Bounded arrival batches avoid dropping large bursts, delivery outcomes refresh automatically, and reconnects or expired reading boundaries recover automatically. Existing 20/50/100 pagination, filters, and 64-pixel rows remain supported; no click is required to reveal new activity.
- Added deterministic budget, migration/recovery, snapshot, refresh-race, hidden-tab, draft/focus, and 500-watch browser coverage, with mobile/light/dark accessibility checks. Updated the Wiki for configuration and compatibility.

- Simplified Watchlist controls to one primary row for search, status, collection, and sorting. View options groups category, layout, collection grouping, and saved views; Manage groups collection management, imports, and bulk selection. Browse saved views now sit under View options beside sorting. All view selectors share the existing dropdown styling, with responsive panels, visible active-filter context, keyboard dismissal, and focus restoration.
- Added named Watchlist and Browse views, stored per regional Store on the installation and included in recovery exports/backups. Save, rename, replace filters, or delete views across devices, with revision conflict protection. Added Cards/Compact list layout with product images, prices, status, memberships, and actions.
- Added effective alert summaries and accessible Why? explanations for items and collections. They explain inherited event settings, target conditions, pauses, purchased state, collection-only overrides, enabled channels, scheduling, and cooldowns. Actual pending/processing/failed jobs are shown separately from hypothetical delivery timing. Collection changes refresh member summaries immediately.
- Hardened owner-initiated updates: persist the Docker version in project `.env`, verify the running image, check local startup health and the expected application version, retain native build metadata, and report recovery instructions after failed restarts. Native helpers support custom ports; all helpers retain mandatory backup confirmation. Rollback requires a compatible pre-update database and matching key. No schema or export-format change.
- Added deterministic view/recovery/alert tests, mobile/light/dark/keyboard browser coverage, and isolated Windows, Linux/macOS and Docker updater success/failure fixtures. Updated the Wiki for usage, API details, and recovery limitations.

- Shortened the README into an overview and setup guide, with complete platform, feature, configuration, API, security, recovery, and release documentation in the navigable GitHub Wiki. Updated deployment and offline quick-start links and clarified source archive layouts, saved-setting precedence, Windows task management, and Docker update pinning.
- Organized the repository root into `docs/` for release history and getting-started guidance, `launchers/` for source startup scripts, and `.github/` for contribution and security policies. Updated launch paths, documentation, CI, and release packaging; standalone downloads retain their top-level getting-started file.
- Removed local agent instructions from Git tracking and expanded ignore rules for editor files, local environment/Compose overrides, credentials, SQLite state, backups, exports, logs, and generated release artifacts.
- Made real-host installation, upgrade, rollback, manual accessibility, and soak testing optional release recommendations. Automated CI, security, packaging, checksum, SBOM, attestation, and protected-branch requirements remain mandatory.

## v1.2.0 — Stock insights and collection readiness

See the [published 1.2.0 release notes](https://github.com/alexphillips-dev/GearBeacon/releases/tag/v1.2.0) for changes since 1.0.0.

- Corrected the release manifest and standalone validation to use schema v11, added schema/curated-note consistency checks, and included purchase-plan and Watchlist-workflow tests in the Windows/macOS/Linux CI matrix. GitHub release publication now uses the curated release notes.
- Fixed browser persistence checks racing page reloads by waiting for a new document before inspecting restored navigation and filters.
- Removed dynamic browser-test code construction from collection persistence and Activity pagination assertions flagged by CodeQL; browser-returned identifiers are compared outside the browser expression.
- Redesigned Browse with illustrated category navigation, a desktop filter sidebar, larger product previews, clearly separated cards, blue action accents, and a compact mobile filter panel. Availability, Watching/Not watched, and name/price/availability sorting combine with search and are remembered in this browser; Reset clears them together.
- Browse now searches exact variant SKUs, marks parent cards watched when an exact variant is watched, and displays variant counts with the lowest recorded variant price when every current variant has a known price. Unknown variant prices display "Prices vary" and sort after known prices; retired variants are excluded from the price range. Added category keyboard navigation, focus preservation, responsive reflow, and light/dark accessibility coverage.
- Added an actionable Watchlist overview for Ready to buy, At target price, and Collections ready. Counts use confirmed regional availability, same-variant target matching, and remaining quantities across active projects; each count opens its matching results and the browser remembers that filter.
- Added a Browse/product destination picker with exact variants, Watchlist or collection destinations, inline collection creation, and desired quantities. Add saves watch and membership together, reuses existing watches, and keeps an existing membership's quantities, payments, and alert rules.
- Added archiving and restoration through collection editing and Manage collections, with Active/Archived/All filters. Archived projects retain purchase records and saved settings, stop collection deliveries, release collection-only overrides, and stay out of active readiness summaries. Restoring establishes a fresh alert baseline; global watch purchase actions preserve archived spending.
- Added persistent-in-page Undo after collection item removal, including quantity and actual spending recovery. Undo never overwrites a newer membership and remains available after closing/reopening the manager until dismissed or the page is refreshed.
- Added transactional schema-v11 migration with a validated safety backup and format-v7 recovery exports preserving archive state. Existing collections start active; previous purchase plans and older recovery formats remain supported.
- Added collection purchase plans with desired quantities, partial purchases, recorded actual spending, optional budgets, remaining-cost estimates, over/under-budget status, and purchased-unit progress. Recorded payments remain fixed when catalog prices change; unknown payments or prices produce an explicitly incomplete subtotal.
- Added Edit item, Record purchase, Store, and Remove actions to collection detail rows. Quantity and spending records apply to the project; target-price edits apply to the shared watch. Membership saves preserve retained items' purchase records, and removing a member keeps its watch and other memberships.
- Added opt-in Collection alerts only mode. Enabled collections suppress their members' individual notifications, including All activity and immediate restocks, without modifying saved rules. Overlapping overrides are named in the UI; removing the last active override restores future item alerts. Queued or failed individual alerts are cancelled, and delivery checks suppression again before sending.
- Added backup-protected schema-v10 migration and format-v6 recovery for purchase plans, budgets, and alert modes. Existing members start at quantity one and preserve purchased state with unknown actual costs; older backups remain supported. The updated page verifies server purchase-planning support before saving.
- Collection details now show an always-visible item list with retryable thumbnails, names, variant/SKU details, prices, and readiness status. Alert settings open in their own view from the card, manager, or bottom of collection details and editing; returning preserves unsaved collection edits and keyboard focus.
- Made collection notifications discoverable through Alerts actions on collection cards and in Manage collections. The dialog puts its automatically saved toggle first and explains readiness conditions, delivery settings, and how collection alerts run alongside individual item alerts.
- Watchlist membership badges now read "Collection: name" so assigned items clearly identify each collection they belong to.
- Deleting a collection now closes the dialog and returns focus to the Watchlist instead of showing Manage collections again, including when the last collection is deleted.
- Added an optional Group items in collections Watchlist view. In All collections, assigned watches appear inside their collection cards without duplicate individual cards; View items reveals a collection's members. The browser remembers the preference, grouped searches find matching collection names or members, and removing the last membership restores the individual card. Monitoring, alert rules, and total watch counts are unchanged; hidden members are excluded from visible-watch bulk selection.
- Replaced wide collection readiness panels with product-sized cards in the Watchlist grid. Collections preview up to four assigned products, show an additional-item count and combined catalog price, and keep View items, Alerts, and Edit actions on the card. Open the image or name for collection details. Totals combine recorded spending and remaining-unit catalog costs, use the collection's store currency, and disclose unknown costs instead of presenting a partial subtotal as complete.
- Fixed false collection-save success when an updated page connects to an older GearBeacon process. The editor now checks that the server supports membership edits and verifies the returned items before confirming success; failed saves retain selections and explain when a server restart is needed.
- Redesigned Manage collections as a focused dialog beside Import watchlist, with a guided empty state, collection counts, and View watches/Edit actions. Create and edit collections with a searchable watch picker, thumbnails, and variant details; add selected watches to existing or new collections from the bulk toolbar. Saves update the name and membership together, cancellation keeps existing data, and deletion explains that watches, rules, and history remain.
- Added an Activity page-size selector with 20 entries by default and options for 50 or 100. The browser remembers the selected size; additional entries appear on subsequent pages, and changing the size or filters returns to page 1.
- Added availability timelines positioned by actual observation times, recorded restock dates, observed available durations, and explicit unknown periods for outages, restarts, overdue checks, partial catalogs, and pending confirmation. Insights begin with complete observations after upgrading; older change records remain available without inventing historical coverage.
- Added 7-, 30-, and 90-day lowest observed catalog prices, lowest prices while available, and current-price comparisons with watch targets. Comparisons remain within one exact variant, region, and currency; Any variant products with multiple SKUs require a variant selection for price insights.
- Added Watchlist collection readiness summaries showing qualifying, waiting, unknown, and purchased items. Optional collection alerts fire on confirmed transitions to readiness, retain their state across restarts, and use the durable notification queue, configured channels, quiet hours, grouping, digests, and retries.
- Kept collection notifications explicitly opt-in, separate from individual watch pauses and All activity. Enabling alerts or changing conditions establishes a baseline; empty and fully purchased collections never alert. Disabling, deleting, or changing a collection's membership or purchase/target conditions cancels its pending or failed deliveries.
- Added collection Activity filtering, compact event rows, email rendering, and links back to the corresponding Watchlist collection. Added accessible observation details, keyboard focus preservation, and mobile/light/dark coverage for the new controls.
- Added transactional schema-v9 migration with a validated safety backup and format-v5 recovery exports containing compact inventory intervals, monitoring coverage, collection settings, and readiness state. Older exports remain supported. Insight retention follows product-history settings with a 100,000-interval limit per region for each new history table.
- Added deterministic coverage, price-window, collection-transition, restart, privacy, recovery, and migration tests plus browser workflow and accessibility checks. Support diagnostics continue to redact product and collection data.

## v1.1.0 — Precision monitoring and smart watchlists

- Added exact variant watches with stable regional identities, actual SKUs, variant images and Store links, independent stock/price history, and separate persisted confirmation evidence. Existing product watches retain their Any variant scope.
- Preserved explicit variant selections when importing Store URLs and matched exact variant SKUs. Unknown explicit variants are rejected without silently selecting the parent product.
- Added an opt-in available-at-target condition that combines stock and price, alerts on qualifying restocks or confirmed price changes, and persists its matching state to prevent duplicate alerts after price confirmation or restart. Any variant conditions can match a specific variant while another remains available.
- Added server-evaluated rule and notification previews with regional currency, configured channels, and an explicit explanation of the All activity updates override.
- Added regional watchlist collections with create, rename, delete, membership editing, persistent filters, and selection of visible watches for bulk pause/resume. Multiple collections reference one watch without duplicating its delivery jobs.
- Added Purchased and Still wanted actions that retain watches, rules, and history while stopping future alerts and cancelling pending or failed jobs for purchased watches.
- Added backup-protected schema-v8 migration and format-v4 recovery exports carrying collections, purchased watches, exact variants, and condition state. Earlier backup formats remain importable; downgrading requires restoring a pre-upgrade backup.
- Prevented partial or structurally invalid variant catalogs from advancing confirmation evidence, improved image-button accessible names, and retained responsive and keyboard operation for the new controls.
- Redacted product identities, variant metadata, collection data, and pending product observations from support bundles while retaining operational counts and health evidence.
- Added deterministic variant, rule, collection, restart, and recovery regression coverage, browser coverage for the complete owner flow, and exact-variant validation in the four-region live catalog canary.

## v1.0.1 — Security hardening

- Added strict Host and forwarded-host validation before routing, including loopback-only local-mode enforcement and exact reverse-proxy authority checks to resist DNS rebinding.
- Added regression coverage for hostile Host and forwarded-host values, Origin reflection, API cache control, and automatic legacy password-hash migration.
- Upgraded new owner-password hashes to a stronger versioned scrypt profile and transparently rehashes valid legacy `scrypt-v1` credentials after sign-in.
- Bounded HTTP header, request, keep-alive, header-count, and per-socket request resources while retaining explicit `no-store` API responses.
- Changed Windows and macOS service installation from privileged execution to dedicated low-privilege identities, kept Linux application files root-owned, and expanded systemd sandboxing.
- Made the Compose runtime read-only and capability-free with no-new-privileges, a PID limit, and a constrained temporary filesystem while keeping `/data` writable.
- Added an executable security contract for service identities, container isolation, HTTP/KDF settings, Dependabot targeting, and full-SHA GitHub Action pinning.
- Targeted automated dependency updates at `dev` and expanded repository-level secret-scanning and Actions restrictions.

## v1.0.0 — First stable self-hosted release

- Promoted GearBeacon's complete pre-1.0 development line into its first stable release for Windows, macOS, Linux, servers, NAS hosts, and Docker.
- Ships a private, single-owner web dashboard with responsive mobile-browser support and no required GearBeacon cloud account, subscription, analytics, or telemetry.
- Monitors the US, Canada, Europe, and UK UniFi Stores with locale-aware price parsing, catalog validation, last-known-good preservation, confirmed destructive transitions, immediate restock detection, and explicit unlisted status.
- Includes regional watchlists and imports, product rules, searchable evidence-backed activity and price history, durable notifications, grouping, retries, quiet hours, and daily digests.
- Protects owner access and integration secrets with authenticated sessions, CSRF and origin checks, loopback-bound reverse-proxy trust, verified owner-only Unix key permissions, encrypted local credentials, and privacy-redacted support bundles.
- Includes upgrade-safe SQLite migrations, validated primary and secondary backups, encrypted exports, non-destructive restore tests, diagnostics, exact-tip release enforcement, checksums, SBOMs, and build provenance.
- Meets the project's tested keyboard, focus, reduced-motion, dark/light theme, 200% zoom, compact activity, image-loading, and 390-pixel responsive-layout contracts.

## v0.1.10 — Release readiness, accessibility, and trust

- Moved Operations from the primary navigation into the final Settings subtab while preserving saved navigation and legacy `#operations` links.
- Added a responsive, keyboard-accessible To top arrow that fades in after scrolling, restores focus to the page start, and respects reduced-motion preferences.
- Added an opt-in All activity updates notification preference that alerts on every new Activity feed entry, including unwatched products, while remaining disabled by default and clearly overriding individual event filters.
- Locked TypeScript, axe-core, postject, Node build versions, GitHub Actions, security scanners, Docker build actions, and the multi-platform runtime image to reviewable versions or immutable identities.
- Added manually dispatched candidate packages that use the same reusable Windows, macOS, Linux, and source packaging path as tagged releases without creating a public release.
- Added archive extraction and real executable startup rehearsals for every standalone package plus extracted-source validation before an artifact can be published.
- Added SPDX JSON software bills of materials and GitHub artifact attestations for downloadable packages, with registry SBOM and maximum provenance for multi-platform container images.
- Added fail-closed release policy checks for version, manifest, changelog, source branch, and successful CI and security runs at the exact tag commit.
- Restricted prerelease tags to `dev` commits and stable tags to protected `main` commits, while keeping a release draft until all packages, images, and attestations succeed.
- Added cross-platform tests proving update helpers refuse to run without an explicit validated-backup confirmation.
- Added a weekly and manually dispatchable read-only live catalog canary for the US, Canada, Europe, and UK with temporary storage, structural checks, and no watchlist or notification configuration.
- Updated Canada, Europe, and UK monitoring and product links to their direct regional Store hosts after the canary exposed redirect loops on the shared host.
- Added automated axe WCAG scans for owner setup and primary workflows, keyboard navigation for main tabs, improved dialog focus containment, explicit tab/panel semantics, status announcements, accessible filter names, and corrected small-text contrast.
- Added deterministic checks for reduced motion, keyboard focus, dialog behavior, responsive reflow, product images, and both color themes to the real Chrome suite.
- Added Dependabot coverage for npm tooling, GitHub Actions, and Docker plus security reporting, contribution, issue, pull-request, and real-install release-checklist guidance.

## v0.1.9 — Daily-use polish and fault testing

- Preserved the selected main tab, Settings subsection, Browse filters, Watchlist filters, and Activity filters across browser refreshes using local browser storage only.
- Added clear reset actions to every filtered view and specific no-match explanations for Browse, Watchlist, and retained Activity results.
- Added explicit browser-offline, reconnecting, and connection-restored feedback while preserving the last successfully loaded dashboard state.
- Added one-click copy actions for product SKUs and UniFi Store links, plus visually distinct success and failure feedback for dashboard actions.
- Added deterministic mock-only fault controls and an automated reliability suite covering HTTP 429 `Retry-After`, repeated partial catalogs, oscillating observations, pending-confirmation restarts, and queued-notification restarts.
- Added automated recovery failure coverage for unavailable secondary storage, corrupt primary and encrypted backups, and missing or incorrect local encryption keys.
- Added scale coverage for 500-product catalogs and more than 10,000 retained Activity rows, including pagination and the disclosed 10,000-row export cap.

## v0.1.8 — Reliability, history, and recovery

- Added persisted two-observation confirmation for sellouts, price changes, status changes, and delistings while preserving a one-observation fast path for restocks from complete, valid catalogs.
- Preserved last-known-good product values while a change is pending, exposed pending evidence in Operations, and made unlisted products explicit after two complete catalogs omit them.
- Added persisted monitor-check evidence, upstream `Retry-After` handling, and randomized retry timing to reduce false alerts and avoid synchronized request bursts.
- Rebuilt Stock activity as a durable, searchable history with region, change-type, date, product/SKU, and notification-outcome filters, configurable retention, pagination, and CSV or JSON export.
- Added an activity evidence drawer showing the confirmation policy, observation count, first-observed and confirmed times, notification outcome, and direct links to the product and UniFi Store.
- Added optional secondary recovery copies to a separate absolute directory or mounted share, with validated SQLite or passphrase-encrypted export formats, automatic retention, and same-filesystem warnings.
- Added non-destructive restore tests for primary and secondary backups and kept primary backups successful when an unavailable secondary destination fails.
- Added one-click installation diagnostics for database integrity, directory access, encryption-key readability, restore readiness, free space, delivery health, store connectivity, and access security.
- Added a privacy-redacted support bundle, a persistent owner-attention banner for operational issues and reconnects, and richer recovery status throughout Operations and Data settings.
- Added schema-v7 migration and verified fresh installs plus automatic, backup-protected upgrades from v0.1.5, v0.1.6, and v0.1.7.
- Added release-candidate publication support so prerelease tags create GitHub prereleases without replacing the stable `latest` container tag.

## v0.1.7 — Watch intelligence and alert control

- Added a Watchlist-page importer for pasted UniFi Store links, product SKUs/slugs, and TXT, CSV, or JSON files, with regional catalog matching, duplicate and already-watched detection, review-before-add selection, and non-destructive bulk import.
- Enriched the Stock activity feed with exact before/after transitions, price movement, prior-state duration, region context, exact detection times, and server-alert outcomes while preserving the compact 64-pixel row height across desktop and mobile.
- Fixed the product-detail backdrop changing to an opaque gray or light button background when hovered.
- Fixed the main navigation tabs lifting into and being clipped by their scroll container on hover.
- Rebuilt SMTP notifications as responsive, event-specific HTML emails with equivalent plain-text parts, inline branding, secure optional product-image embedding, unique message IDs, and graceful image fallbacks.
- Added dedicated restock, target-price, price-drop, sellout, status-change, new-product, digest, operational, and test-email presentations with captured detection-time details and price calculations.
- Added email appearance settings for density, theme, subject prefix, explanations, price calculations, embedded images, and digest limits, plus same-renderer desktop/mobile previews and email-only test delivery.
- Added private dashboard product deep links from email and immutable alert snapshots so queued messages retain product imagery, trigger reason, targets, prices, status, timezone, and original links.
- Added product detail drawers with a larger image, price and availability, SKU, store link, first-seen and last-change times, price history, and recent changes.
- Added change-only product observations in SQLite with configurable retention, automatic pruning, and encrypted export/import support.
- Added per-product alert rules for restocks, sellouts, price/status changes, price drops, target prices, immediate restocks, and temporary or indefinite pauses.
- Added watchlist search, availability/category filters, six sorting modes, rule summaries, recent-change indicators, selection, and bulk pause/resume/remove actions.
- Added debounced Browse search, paged card rendering, loading skeletons, image fallbacks and retry, and render caching so ten-second refreshes do not rebuild unchanged cards.
- Added timezone-aware quiet hours, daily digests, event cooldowns, immediate-restock override, and an in-browser delivery preview.
- Added optional operational alerts for repeated monitor failures, terminal notification failures, scheduled backup failures, and low disk space.
- Reorganized backup/history controls into Data and delivery scheduling into Notifications, and added a Healthy/Degraded/Action Required Operations summary with linked remediation.
- Added real headless-browser coverage for private setup/login/logout, dark/light themes, product images, Browse filters and loading, watch/rule/bulk flows, settings tabs, backup preview/import, Operations, sessions, and responsive layout.
- Added a schema-v6 migration with automatic pre-update backup, exact-host image scoring, generic public 500 errors, a smaller Node 24 Alpine runtime image without package-manager tooling, and improved native standalone startup diagnostics.

## v0.1.6 — Easier setup and self-hosting

- Added a five-step browser first-run wizard for owner security, regions, access mode, notifications, backups, live tests, and a final security summary.
- Added validated browser configuration for monitoring, access, backup retention, and every supported server notification channel.
- Added AES-256-GCM encryption for stored notification credentials using a generated restricted-permission key outside SQLite.
- Added individually enabled/testable ntfy, Discord, Gotify, generic webhook, and SMTP channels.
- Added a durable SQLite notification queue with attempt limits, exponential backoff, manual retry, failure reporting, and optional grouping.
- Added HMAC-SHA256 generic webhook signatures and strict SMTP STARTTLS/certificate controls.
- Added an Operations dashboard with per-region health, check timing, counts, notification outcomes, backup integrity/history, storage, security warnings, logs, and build provenance.
- Added owner-controlled update preparation with a validated backup, release notes, platform commands, explicit confirmation, checksum validation, and rollback guidance.
- Added Node single-executable packages for Windows x64, macOS x64/ARM64, and Linux x64/ARM64 with service installers and data-preserving uninstallers.
- Added prebuilt amd64/arm64 Compose images while retaining source builds and loopback-only host publication.
- Expanded CI across Windows, macOS, Linux, Compose, amd64/arm64 containers, standalone binaries, database upgrades, reverse-proxy security behavior, all notification mocks, STARTTLS, CodeQL, and Trivy.

## v0.1.5 — Private self-hosting and web-only operation

- Made GearBeacon an explicitly private, single-owner, self-hosted web application for Windows, macOS, Linux, servers, NAS systems, and Docker.
- Removed the separate client application, its dependencies, push registration API, push-token persistence, and related CI/release paths.
- Added safe `local`, authenticated `private`, and authenticated `proxy` access modes.
- Changed direct-launch defaults to loopback and added fail-closed refusal for unauthenticated non-loopback binding.
- Added one-time owner setup, password-file/environment provisioning, and controlled password recovery.
- Added scrypt password hashing, timing-safe comparison, sign-in throttling, hashed session tokens, CSRF validation, secure cookie attributes, session inspection/revocation, and password rotation.
- Replaced wildcard CORS with same-origin enforcement, optional explicit origins, a restrictive Content Security Policy, and standard browser security headers.
- Added simultaneous monitoring for configured `us`, `ca`, `eu`, and `uk` regions with isolated watchlists, histories, health, and retry state.
- Added self-hosted ntfy URL/token support, Gotify, SMTP email, and authenticated generic JSON webhooks while retaining Discord and browser alerts.
- Added SQLite integrity checks, validated scheduled backups, configurable retention, AES-256-GCM encrypted exports, and restore previews.
- Added an in-dashboard outbound-connection report and explicit no-telemetry/no-public-cloud status.
- Changed Docker Compose to loopback-only host publishing, hardened the image to run as an unprivileged user, and added multi-platform GHCR release publication.
- Added private-server launchers and expanded Windows, macOS, Linux, Docker, VPN, and reverse-proxy deployment guidance.

## v0.1.4 — Production alerts & release infrastructure

- Connected **Check for updates** to `alexphillips-dev/GearBeacon` GitHub Releases with bundled-manifest fallback.
- Added GitHub Actions CI for `dev`, `main`, and pull requests.
- Added tag-driven GitHub Release packaging with ZIP + SHA-256 artifacts.
- Added persisted notification preferences for restock, sold-out, price-change, status-change, and new-product alerts.
- Added SQLite `notification_log` and schema migration **v3**.
- Added notification settings UI to the browser dashboard.
- Added new-product discovery events after a catalog baseline exists.
- Added catalog-size health guard, partial-response degraded health, stale-monitor detection, and exponential retry/backoff.
- Added `/healthz`, `/readyz`, and `/api/health` health endpoints.
- Added Dockerfile, Docker Compose, persistent cloud volume, and deployment guidance for a centralized always-on monitor.
- Preserved v0.1.3 external SQLite data, automatic pre-update backups, migrations, import/export, and watchlist safety.

## v0.1.3 — Upgrade-safe persistence

- Replaced application-folder JSON persistence with SQLite.
- Moved runtime user data to the operating system's per-user application-data folder.
- Added transactional database migrations and automatic pre-update safety backups.
- Added Export / Import, version information, and the original update-check foundation.

## v0.1.2

- Unified neutral dark/light theme across GearBeacon.
- Added theme switching on the web dashboard.

## v0.1.1

- Added category tabs, image-first UniFi Store-style Browse cards, and Ubiquiti-hosted product preview image extraction.
