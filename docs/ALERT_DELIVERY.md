# Delivery channels, delayed alerts, and product freshness

Monitoring and external delivery continue on the GearBeacon server when the browser is closed.

## Restock-date alerts

When a watched item has no restock date and the Store later publishes one, GearBeacon records a separate **Restock date** Activity event after two matching complete checks. A partial or failed check does not confirm a date. The event shows the announced date and can use your configured server channels even while the browser is closed. GearBeacon does not send a new restock-date alert for an initial catalog baseline, a revised date, or a removed date.

Restock-date alerts are enabled by default under **Settings > Notifications > Alerts**. Turn the global choice off there, or open a watched product and set **Restock-date alerts** to Enabled, Disabled, or Use global setting. Purchased watches, pauses, collection-only suppression, and delivery schedules apply as they do to other item alerts.

## Choose channels for a watch

Open a watched product and find **Server delivery** under its alert rules. **Use defaults** sends qualifying alerts through every enabled, configured server channel. **Choose channels** lets you select ntfy, Discord, Gotify, Webhook, or Email. Save with **Save alert rules**; **Preview rule & notification** shows which selected channels are currently usable.

A selected channel must also be configured and enabled in Settings > Notifications. Selecting no channels deliberately disables external delivery for that watch. Browser popups are controlled separately by browser permissions and event preferences.

## Choose channels for a collection

Open the collection's **Alerts** view. Readiness, budget, and individual-item switches save automatically. Channel and expiry edits use their own **Save delivery options** button. Unsaved delivery edits remain available while background refreshes and the readiness switches update.

Collection delivery choices apply to collection-ready events. Member watches retain their own routes. Existing **Collection alerts only** behavior still suppresses individual member alerts, including All activity and immediate restocks. Routes do not bypass pauses, purchased state, archived collections, or the existing collection override rules.

Pausing or removing a watch cancels its unsent individual alerts, including failed jobs awaiting retry. Resuming the watch starts with future events. A separately enabled **All activity** route can still deliver. Marking an item purchased also stops queued All activity alerts for that watch. Restoring a region cancels its old inventory deliveries and leaves operational messages and other regions alone.

A digest scheduled during quiet hours waits until the first allowed local minute. This includes overnight windows and clock changes. Immediate restocks still bypass the schedule. Incomplete catalog checks leave confirmed values and pending observations unchanged.

Removing a channel cancels its pending and failed deliveries. Adding a channel affects future events; it does not resend earlier events. A send already in progress cannot be recalled.

## Recover or dismiss failed deliveries

Open **Settings > Operations > Delivery** from the attention banner to review failed jobs and their errors. **Retry failed** requeues all failed jobs. **Dismiss** clears one failed job without sending it; **Dismiss all failed** clears them all after confirmation. Dismissal removes the active warning but retains the failed attempt in Activity and the delivery log. It cannot recall a message already sent.

GearBeacon retries pending sends with bounded backoff. If those attempts are exhausted during a connection outage, a later successful, complete Store check requeues network-related failures from that outage for one more bounded retry cycle. Permanent errors such as rejected credentials require correcting the channel and using **Retry failed**. If Store checks remain unavailable, use manual retry after connectivity returns. Expiry and current channel settings are checked again before any retry is sent.

SMTP connection setup and TLS negotiation each have a 12-second deadline. After the server accepts the completed message with a successful DATA response, a failed QUIT exchange does not retry that accepted message. Failures before acceptance still follow the bounded delivery retry policy.

## Optional alert expiry

Set **Expire time-sensitive alerts after (minutes)** to a whole number from 1 to 10,080, or leave it blank for no expiry. The default is no expiry.

Expiry applies to restocks, restock dates, target-price and price-drop opportunities, and collection readiness. It is measured from the original detection time and includes time spent in quiet hours, digests, and retries. It does not expire ordinary sellout/status/new-product history or operational and test messages.

Before sending, GearBeacon applies the shorter of the queued alert's original expiry limit and its current limit. Increasing or clearing the limit does not extend a queued alert's existing deadline. A shorter limit also cancels already-expired pending or failed jobs when saved. Expired delivery is labeled **Expired** in Activity and retained as a cancelled job in Operations; **Retry failed** cannot revive it. The original stock event remains in Activity.

## Context on delayed messages

Messages at least one minute old include a **Delayed alert** label, their original detection time, and separately labeled current status. When recent complete evidence exists, that status is confirmed. Pending transitions, partial catalogs, outages, overdue checks, and startup gaps are described as unconfirmed or last known.

For an Any variant target alert triggered by a particular SKU, the current context refers to that triggering variant. A different in-stock sibling does not make the original SKU appear available. A collection-ready message includes its current readiness when that can be confirmed.

This context appears in supported server channels, including compact email and digests. Grouped text may show fewer items to keep messages bounded; webhooks retain their complete event payload. The original event snapshot and Activity evidence are unchanged. Delivery details in Operations record the context used for that attempt; support bundles redact that product context.

## Read freshness indicators

Watchlist, Browse, and product details distinguish:

- **Confirmed … ago:** a recent complete check supports the displayed value.
- **Change awaiting confirmation:** a stock, price, status, or listing change is pending. The last-known-good value stays visible.
- **Last known … · checks delayed:** monitoring evidence is stale or the browser cannot verify a current state.
- **Awaiting a complete check:** no usable current confirmation is available, such as after importing early history.

The freshness indicator's accessible title provides the absolute observation time when available. Its relative text updates without rebuilding the product card or discarding edits. Monitoring gaps never establish new confirmation evidence, and no freshness indicator promises checkout availability or stock quantity.

## Recovery and API compatibility

This change advances the database to schema **13** and recovery exports to format **9**. GearBeacon validates a safety backup before migration. Previous exports remain importable; missing delivery options default to all enabled/configured channels and no expiry. Restore a compatible pre-upgrade database and its matching key before downgrading.

Watch rule endpoints and collection updates accept:

```json
{
  "channels": ["ntfy", "email"],
  "maxAlertAgeMinutes": 30
}
```

Use `channels: null` for defaults, `channels: []` for no external delivery, and `maxAlertAgeMinutes: null` for no expiry. Watch updates wrap these fields in the existing `rule` object; collection updates use top-level fields. Unknown channels and invalid expiry values are rejected. Product details and collection responses expose `capabilities.alertDelivery` so newer browser controls can refuse an older server that cannot save these options.

Product responses include `freshness` with `state`, `checkedAt`, `expiresAt`, and `pendingKinds`. Delayed webhook events add `deliveryContext` alongside the immutable detection fields. No extra Store checks, credentials, or notification integrations are required.
