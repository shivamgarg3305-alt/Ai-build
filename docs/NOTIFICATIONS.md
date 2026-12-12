# Notifications (F8, R6)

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

- **Only for things worth knowing** that the owner did not just do themselves: a connection that stopped working or could not be reached, content that was quarantined, an action waiting for approval. An import the owner started, a permission they changed or a connection they made produces no notification.
- **No productivity pressure.** No streaks, scores, nudges, "you haven't…" messages, badges on the navigation, or engagement prompts. **Reminders (R6) exist only when the owner turns them on**, and only from what the owner recorded.
- **No client can create a notification.** There is no route for it; only server code raises signals.
- **No untrusted text in a notification.** Titles and bodies use provider labels and counts, never imported content (tested).

## Signals, categories and priorities

Server code raises a **signal** (what happened), never a priority. A fixed rule turns each signal into a category, a priority and a **reason** that explains the priority in plain words.

| Signal | Category | Priority | Reason (summary) |
|---|---|---|---|
| `connection.invalid` | integration | **high** | The service rejected EVIE's access, possibly withdrawn on its side; EVIE stopped using it. |
| `connection.expired` | integration | normal | The authorisation reached its end; nothing is at risk, imports pause. |
| `content.quarantined` | integration | normal | Imported content looked like instructions; kept as data, unused, for review. |
| `connection.unavailable` (R6) | integration | normal | A connected source could not be reached; nothing was changed. Only the change from reachable to unreachable is told. |
| `connection.recovered` (R6) | integration | low | It answered again. |
| `goal.due_soon` (R6) | life | normal | The owner asked to be told before a goal's recorded target date. |
| `goal.overdue` (R6) | life | normal | An active goal's recorded target date passed with no completion recorded (it may just not be recorded yet). |
| `task.due` (R6) | life | normal | A dated task or event in EVIE's task sandbox, on its day (at its time when set). |
| `review.daily`, `review.monthly` (R6) | life | low | A review reminder the owner set, sent only when no review is recorded for the period. |
| `approval.pending` (R6) | system | normal | An action is waiting for the owner's approval; EVIE does nothing until then. |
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

## Proactive (R6)

Code: `apps/api/src/notifications/proactive.ts` (rules and the occurrence ledger), `scheduler.ts` (the in-process timer), migration `0033_proactive.sql`. Tests: `apps/api/test/r6-proactive.test.ts`.

**What is told, from recorded dates and states only.** Nothing is inferred: no progress, no new dates, no new records, no "should".

| Rule (preference) | Default | From |
|---|---|---|
| Goal target dates (`goalDeadlines`, with lead days 0 to 30) | off | Active goals with a recorded `targetDate` (a month or year ends on its last day) |
| Goals past their target date (`overdueGoals`) | off | Active goals (not completed, paused or abandoned) whose target date has passed |
| Dated tasks and events (`taskReminders`) | off | EVIE's task sandbox items with a date (and time), on their day |
| Daily review (`dailyReview`, a time) | off | Only when no daily review is recorded for the day |
| Monthly review (`monthlyReview`, a time) | off | On the 1st, only when no review of the month just ended is recorded |
| Actions waiting for approval (`approvals`) | **on** | Action requests in `awaiting_approval` |
| Source unreachable or back (`sourceAvailability`) | **on** | Live connections' health changes (R7); a disconnected source is never checked |

- **Explanations:** each notification says why it exists (its reason) and what it is based on (the recorded date and time zone). Goal and task notifications carry **only a reference and dates**: the record's name is read live from the encrypted record when the owner opens notifications ("About the goal …"), so no record content is stored in the plaintext notification history (tested).
- **Time zone:** the reminders' own time zone setting, else the quiet-hours time zone, else UTC. A day ends at local midnight (tested with Pacific/Kiritimati).
- **Delivery:** through the existing rules: quiet hours hold anything not urgent, a category turned off keeps it in history only, read/snooze/dismiss and history unchanged.

**Exactly once.** Every occurrence has a key (rule, record id, date), claimed in `proactive_events` before its notification is raised. Overlapping runs, restarts and later runs never repeat it. A claim left by a crashed run (older than 10 minutes) or a failed one is retried once on the next run; a notified or stale occurrence is final (database trigger). Runs for the owner never overlap inside the process.

**When checks run:**

- **On request:** whenever the owner opens notifications, a catch-up check runs first.
- **In the server process (Node):** a timer every `PROACTIVE_INTERVAL_MINUTES` (default 5; 0 turns it off), and once shortly after start. It runs only while EVIE's server runs; it is not a push service and nothing runs anywhere else.
- **Missed schedules:** a reminder late within its own day is sent with "Sent at …, later than its time (…): EVIE was not running or checking then." A dated task whose day passed without a reminder is recorded as missed (`stale`) and not sent late. A review reminder is only for its day (the monthly one for the 1st).

**Delivery channels:**

| Channel | Status |
|---|---|
| In-app (Settings → Notifications) | **Working, tested** |
| Browser notifications while the app is open (Notification API) | **Not built** |
| Push to a closed browser (Web Push) | **Blocked:** needs a browser vendor's push service and server keys (an external integration, not authorised) |
| Android notifications | **Blocked:** needs the native Android app (F7/R8) or Web Push |
| Background scheduling | **In-process timer only** (Node), tested as a unit and through the catch-up path; not verified on a long-running deployment |

`GET /notifications/proactive` (owner only) reports the scheduler mode, the last run and these channel states.

## Limitations

- **In-app only.** The owner sees notifications in Settings. There is no device notification, and nothing arrives while the app is closed.
- **Reminders are opt-in** and come only from recorded dates: the owner's own sandbox tasks and events, goals and reviews. There are no free-standing reminders with their own text (that would be new personal data, not in scope).
- **Checks run only while the server runs.** Nothing is checked while it is stopped; missed reminders follow the rules above.
- **No retention limit.** History is kept indefinitely; the inbox reads at most the 500 newest.
