# Notifications (F8)

The foundation for telling the owner what is worth knowing, and nothing more. **In the app only:** no push service, no e-mail, no text messages, nothing leaves the server. Web Push needs a browser vendor's push service and server keys, which would be an external integration; it is not activated.

Code:

- `apps/api/src/notifications/service.ts`: signals, prioritisation, quiet hours, preferences, duplicates, state
- `apps/api/src/routes/v1/notifications.ts`: the API
- `apps/web/src/components/NotificationsCard.tsx`: Settings → Notifications
- Migration `0016_integrations_notifications.sql`

Tests:

- `apps/api/test/f8-notifications.test.ts`
- `apps/web/src/components/f8-ui.test.tsx`
- the F8 browser test

## Restraint first

- **Only for things worth knowing** that the owner did not just do themselves: a connection that stopped working, or content that was quarantined. An import the owner started, a permission they changed or a connection they made produces no notification.
- **No productivity pressure.** No reminders, streaks, nudges, "you haven't…" messages, badges on the navigation, or engagement prompts.
- **No client can create a notification.** There is no route for it; only server code raises signals.
- **No untrusted text in a notification.** Titles and bodies use provider labels and counts, never imported content (tested).

## Signals, categories and priorities

Server code raises a **signal** (what happened), never a priority. A fixed rule turns each signal into a category, a priority and a **reason** that explains the priority in plain words.

| Signal | Category | Priority | Reason (summary) |
|---|---|---|---|
| `connection.invalid` | integration | **high** | The service rejected EVIE's access, possibly withdrawn on its side; EVIE stopped using it. |
| `connection.expired` | integration | normal | The authorisation reached its end; nothing is at risk, imports pause. |
| `content.quarantined` | integration | normal | Imported content looked like instructions; kept as data, unused, for review. |
| `audit.integrity_failed` | security | **urgent** | The audit log failed its integrity check; sensitive actions are paused. Defined, but no code raises it in F8 (the health and security status pages report audit failures). |
| `system.notice` | system | low | Informational only. Defined for later use. |

- **Categories:** security, integration, memory, life, system.
- **Priorities:** low, normal, high, urgent.
- The inbox shows the most important first, then the newest.

## Delivery

| Situation | Delivery | Shown |
|---|---|---|
| Normal | `immediate` | at once |
| During quiet hours, not urgent | `quiet_hours` | when quiet hours end (stored as `deliverAt`) |
| During quiet hours, urgent | `immediate` | at once, noted "because it is urgent" |
| Category off, or below its minimum priority | `preference` | never in the inbox; kept in history with the reason |
| Security, high or urgent | always shown | preferences cannot hide it |

Each notification records how it was delivered and why (`deliveryNote`).

**Quiet hours** have a start, an end and an IANA time zone (for example `22:00` to `07:00`, `Europe/London`). Windows can cross midnight; the same start and end means none. They are computed in that time zone with `Intl`, so daylight-saving changes follow the zone. On the night a clock changes, the end can be up to an hour off.

## Duplicates

A repeat of the same signal for the same source (its **dedupe key**) within **24 hours** increases the count on the existing notification instead of adding another. The existing notification keeps its read, snoozed or dismissed state, so **a repeat never re-surfaces something the owner dismissed**. After 24 hours, a new notification starts. The insert is one conditional statement, so concurrent duplicates create one notification (tested).

## History and state

- **Everything is kept** in history: held, hidden, read and dismissed notifications included.
- **State:**
  - read and unread;
  - snoozed for 5 minutes to 7 days (hidden until then);
  - dismissed (hidden from the inbox, kept in history).
- **Source and provenance:** each notification carries the source type, the source reference (for example the connection id), the signal and its times.
- **Immutable:** what a notification says, its priority, reason, delivery and source never change, and history cannot be deleted (database triggers).
- **Audit:** preference changes are audited (`notification.preferences_changed`, without content). Reading, snoozing and dismissing are not security events and are not audited.

## Preferences

`GET` and `PUT /api/v1/notifications/preferences` (owner session, CSRF).

- The body is strict: unknown fields, invalid times and unknown time zones are refused.
- **Defaults:** no quiet hours; every category on from `low`.

## API

| Route | Purpose |
|---|---|
| `GET /notifications?view=inbox` | what to show now, and the unread count |
| `GET /notifications?view=history` | everything |
| `POST /notifications/:id/read`, `/unread`, `/dismiss` | state |
| `POST /notifications/:id/snooze` `{"minutes": 60}` | snooze (5 to 10,080 minutes) |
| `GET` / `PUT /notifications/preferences` | preferences |

## Limitations

- **In-app only.** The owner sees notifications in Settings. There is no device notification, and nothing arrives while the app is closed.
- **No reminders yet.** Reminders (LIFE.md) need the owner's authorisation first.
- **Few signals.** F8 raises integration signals only. Memory, life and security signals are categories ready for later stages.
- **No retention limit.** History is kept indefinitely; the inbox reads at most the 500 newest.
