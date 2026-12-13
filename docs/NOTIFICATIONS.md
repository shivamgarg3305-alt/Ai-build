# Notifications (F8, R6)

The foundation for telling the owner what is worth knowing, and nothing more. **In the app, and (R6) by the browser while EVIE is open in it, when the owner allowed it.** No push service, no e-mail, no text messages, nothing leaves the server. Web Push needs a browser vendor's push service and server keys, which would be an external integration; it is not activated.

Code:

- `apps/api/src/notifications/service.ts`: signals, prioritisation, quiet hours, preferences, duplicates, state
- `apps/api/src/routes/v1/notifications.ts`: the API
- `apps/web/src/components/NotificationsCard.tsx`: Settings → Notifications
- Migration `0016_integrations_notifications.sql`
- R6: `proactive.ts`, `reminders.ts`, `scheduler.ts`, `background.ts`, `time.ts` (same folder), `apps/api/src/integrations/scheduled-health.ts`, `apps/api/src/routes/v1/reminders.ts`, `apps/web/src/lib/browser-notifications.ts`, `apps/web/src/components/BrowserNotifier.tsx` and `RemindersPanel.tsx`, migrations `0033_proactive.sql`, `0034_owner_reminders.sql` and `0035_owner_reminder_erasure.sql` (a guarded table rebuild: on an existing database, `npm run security:schema-migrate`), journal migration `0006_reminder.sql`

Tests:

- `apps/api/test/f8-notifications.test.ts`
- `apps/web/src/components/f8-ui.test.tsx`
- the F8 browser test
- R6: `apps/api/test/r6-proactive.test.ts`, `apps/api/test/r6-reminders.test.ts`, `apps/api/test/r6-reminder-erasure.test.ts`, `apps/api/test/r6-session-background.test.ts`, `apps/api/test/r4-archive.test.ts` (reminders in the round trip), `apps/web/src/components/r6-proactive.test.tsx`, `apps/web/src/components/r6-browser-reminders.test.tsx`, `apps/web/src/r6-sw-notifications.test.ts`, and the browser test `apps/web/e2e/workflow-reminders.spec.ts`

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
| `GET` / `PUT /notifications/preferences` | preferences (R6: `proactive`, and `browser` for browser notifications) |
| `GET /notifications/proactive` | R6: how checks run, the last run, the channels, scheduled source checks |
| `GET /reminders?status=`, `POST /reminders`, `GET` / `PATCH /reminders/:id`, `POST /reminders/:id/complete`, `/cancel` | R6: owner reminders |
| `DELETE /reminders/:id` | R6: erase a reminder for good (password within 10 minutes; journaled) |

## Proactive (R6)

Code: `apps/api/src/notifications/proactive.ts` (rules and the occurrence ledger), `scheduler.ts` (the in-process timer), `background.ts` (one tick: scheduled source checks, then the proactive run), migration `0033_proactive.sql`. Tests: `apps/api/test/r6-proactive.test.ts`, `r6-reminders.test.ts`.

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
| Scheduled source checks (`healthChecks`) | off | See "Scheduled source checks" below |
| Owner reminders | always (the owner wrote them) | See "Owner reminders" below |

- **Explanations:** each notification says why it exists (its reason) and what it is based on (the recorded date and time zone). Goal and task notifications carry **only a reference and dates**: the record's name is read live from the encrypted record when the owner opens notifications ("About the goal …"), so no record content is stored in the plaintext notification history (tested).
- **Time zone:** the reminders' own time zone setting, else the quiet-hours time zone, else UTC. A day ends at local midnight (tested with Pacific/Kiritimati).
- **Delivery:** through the existing rules: quiet hours hold anything not urgent, a category turned off keeps it in history only, read/snooze/dismiss and history unchanged.

**Exactly once.** Every occurrence has a key (rule, record id, date), claimed in `proactive_events` before its notification is raised. Overlapping runs, restarts and later runs never repeat it. A claim left by a crashed run (older than 10 minutes) or a failed one is retried once on the next run; a notified or stale occurrence is final (database trigger). Runs for the owner never overlap inside the process.

**When checks run:**

- **On request:** whenever the owner opens notifications, a catch-up check runs first.
- **In the server process (Node):** a timer every `PROACTIVE_INTERVAL_MINUTES` (default 5; 0 turns it off), and once shortly after start. It runs only while EVIE's server runs; it is not a push service and nothing runs anywhere else.
- **Missed schedules:** a reminder late within its own day is sent with "Sent at …, later than its time (…): EVIE was not running or checking then." A dated task whose day passed without a reminder is recorded as missed (`stale`) and not sent late. A review reminder is only for its day (the monthly one for the 1st). Owner reminders: see below.

### Owner reminders

Code: `apps/api/src/notifications/reminders.ts`, `apps/api/src/routes/v1/reminders.ts`, migration `0034_owner_reminders.sql`; Tasks → Reminders (`RemindersPanel.tsx`).

- **The owner's words and dates only.** Text (1 to 500 characters), a date, a local time and an IANA time zone (default: the owner's reminder time zone; the form fills in the browser's, visibly). EVIE never writes, suggests or moves a reminder: every one comes from the owner's session through this API.
- **Refused:** an impossible date (`2027-02-30`), an unknown time zone, empty or over-long text, and a time that has **already passed in that zone** (the current minute is accepted). So a late notification always means EVIE did not check at the time, never a reminder set in the past.
- **Edit, complete, cancel, with history.** Every change is a new version holding the full state (`owner_reminder_versions`, append-only, text encrypted like every other personal field, registered for the backfill, verification and purge). The current row moves only one version at a time and only with the matching version recorded first (database trigger); completed and cancelled are final; nothing is deleted. Each change names the version the owner saw: a change made meanwhile on another device is refused (409), never overwritten. An edit that changes nothing makes no version. Audited with ids, versions and which fields changed, never the text.
- **Delivery:** once per date, time and time zone (a ledger, `reminder_deliveries`, like `proactive_events`): rescheduling makes a new occurrence; completing or cancelling before the time means it is never sent. Through `notify()`: quiet hours hold it, the life category's preference applies, history is kept. The notification says "Reminder for 10:00" and when it was set for; **its text is not stored in the notification**: it is read live from the encrypted history when notifications are listed (tested: the text is in no notification, ledger key or audit entry).
- **Time zones and daylight saving:** a reminder is due when the local clock in its own zone reaches its date and time. A time skipped when the clocks go forward is sent at the moment of the skip; a time that happens twice when they go back is sent the first time only (tested for London and New York).
- **Late and missed:** lateness is measured in real minutes from the reminder's moment. More than 15 minutes late, the notification says so ("Sent at …, 3 hours after its time: EVIE did not check then (its server was not running, or a check failed)"). More than **7 days** late when EVIE next checks, it is recorded as **missed** and not sent; Tasks → Reminders shows "Missed".
- **Erase for good** (`DELETE /reminders/:id`, Tasks → Reminders → "Erase for good"; migration 0035, journal migration 0006): needs the password within the last 10 minutes and is journaled like every other deletion (kind `reminder`: intent, the erasure, committed; refused while the journal is unavailable). One audited batch: the reminder becomes a **tombstone** (id, version, date, time, zone, erasure time; status `deleted`) and **every version's text and encrypted copy are cleared**. Kept, as for every other erasure, only the non-content structure: ids, version numbers, change kinds and times, the schedule fields, the delivery ledger rows (ids and dates) and notifications already sent (which never held the text; their "about" line now shows nothing). The database refuses to put text back, to revive a deleted reminder, or to clear a live reminder's history. A deleted reminder is never listed, changed, sent, or exported (tested: its text is then in no table and not in the journal). Interrupted after the intent: the reminder is untouched and the retry completes it; a restore from an older backup re-applies the erasure from the journal (tested); a second erasure finds nothing.
- **Archive:** every live reminder, with every version, state, zone, time and its current delivery, is in the whole-archive export (`reminders`, ARCHIVE.md); erased ones never are. An import validates each one (contiguous versions, the right change kinds, nothing after completion or cancellation, current state equal to the last version, real dates and zones, no duplicated id), replays it through the same database rules with the text sealed under the new host's keys, records a reminder already sent on the old host as such (`previous_host`) so it is not sent twice, refuses a host that already has reminders, and skips any reminder the new host's own deletion journal records as erased. An archive file exported **before** an erasure still holds the text: EVIE cannot change a file it has already handed out.

### Browser notifications

Code: `apps/web/src/lib/browser-notifications.ts`, `BrowserNotifier.tsx` (mounted in the app shell, owner only), Settings → Notifications → Browser notifications; the service worker's `notificationclick` handler (`apps/web/pwa/sw.js`).

- **Two separate choices:** "Show in the browser" (saved with the notification preferences, server side, for every browser the owner uses; the web app stores nothing in the browser) and **this browser's permission**, which EVIE asks for **only when the owner presses "Allow in this browser"**: never on load, never on a timer (tested in the unit tests and in the real browser).
- **Explained states:** not supported by this browser; needs a secure (https) address; not allowed yet; allowed; **blocked** ("EVIE cannot ask again: allow notifications for this site in the browser's settings"); and a question closed without an answer ("Nothing changed"). In every state the in-app inbox remains the record.
- **What is shown:** while EVIE is **open** in the browser (a tab or the installed app), it looks for new notifications once a minute (`GET /notifications?view=inbox`, which also runs the catch-up check) and shows each **new**, unread notification visible in the inbox, once. The first check after opening only remembers what is already there. Quiet hours, preferences, snooze and dismiss apply exactly as in the app. The browser gets the **title and short line only**: dates and kinds, never a reminder's text, a goal's or a task's name, so a locked screen shows nothing personal. A tap focuses EVIE (or opens Settings). Shown through the service worker when one is registered (the only way on Android Chrome), otherwise directly; a tag per notification merges duplicates from two open tabs.
- **Not push.** When EVIE is closed, nothing reaches the device: the service worker has **no push listener** (tested). Browsers may check less often while EVIE's tab is in the background (not measured).
- **Session:** each check is marked as a **background** request (`X-EVIE-Background: 1`): it is authenticated exactly like any other request but does not count as activity, so it never moves the session's idle clock. An open tab alone therefore never keeps a session alive: after 7 days without the owner doing anything the session ends as usual, the next check gets a 401, the checks stop, and EVIE asks for a normal sign-in. The absolute limit (30 days) and re-authentication are unchanged (tested in the API, the web unit tests and the real browser).
- **Verified:** in Chromium (full build, headless, Playwright): with the permission granted, a reminder falling due while EVIE is open is handed to the browser through the service worker and read back with `getNotifications()`, exactly once, with no personal text; without permission nothing is asked on load and a refused request is explained. **Not verified:** that an operating system displays it (headless), other browsers (Firefox, Safari), real phones, background-tab timing. Playwright's default headless shell reports the permission as `denied` even when granted, so that test runs in full Chromium.

### Scheduled source checks

Code: `apps/api/src/integrations/scheduled-health.ts`, run by each background tick.

- **Off until the owner turns it on** (`healthChecks`). Needs the in-process scheduler (`GET /notifications/proactive` says whether it runs).
- **Which:** only **connected** connections (a disconnected, i.e. revoked, one is never contacted; an expired or rejected one waits for the owner to reconnect it), only while the integrations emergency switch is on, and only providers that declare a **credential-only** check (`scheduledCheck` in `providers.ts`): it asks whether the credential is still honoured, reads no records, messages or account details. The local mock providers declare it; the Gmail adapter (not registered) does not, because its check reads the account profile.
- **How often:** at most once an hour per connection after its last contact (check, import or failure); while one keeps failing, the gap doubles (2, 4 hours) up to 6; never a second check while the first has not answered.
- **Recorded exactly as a check the owner asked for:** reachable, unreachable (recorded as a failure with its code and audited, never as healthy), expired or rejected (the connection stops until reconnected). Unreachable and reachable again are told once each (`sourceAvailability`). Tested: no record is read or imported, the provider's fetch is never called.

### Scheduler reliability

Tested with controlled clocks and synthetic data (`r6-reminders.test.ts`):

- **Long-running:** three simulated days of 5-minute ticks through the real scheduler (fake timers), with a stop of 90 minutes and a restart: each reminder and each daily review reminder is sent once, at the first tick at or after its time, a quiet-hours reminder is held until 07:00, the reminder due while the server was stopped is sent by the restart's first tick and says it is late; no tick failed or timed out.
- **Restart and interruption:** a claim left by a crashed run is left alone for 10 minutes (another run may hold it) and then taken over and sent once, marked late; a failed write is recorded (`proactive_runs.error`) and retried at the next tick; concurrent ticks and the owner opening notifications send once; a tick that hangs is given up on after `maxRunMs` (by default twice the interval) so later ticks run, and a failing tick never stops the scheduler.
- **Boundaries:** reminders in Kiritimati (UTC+14) and New York reach their time at the right UTC instant; daylight-saving gaps and repeats as above; quiet hours start and end on the minute, across midnight, and (fixed in R6) end at the real instant on nights the clocks change (before, the end was computed by adding local minutes, an hour out on those nights).

**Delivery channels:**

| Channel | Status |
|---|---|
| In-app (Settings → Notifications) | **Working, tested** |
| Browser notifications while EVIE is open (Notification API, through the service worker) | **Working in Chromium (headless, tested)**; OS display, other browsers and real phones **not verified** |
| Push to a closed browser (Web Push) | **Blocked:** needs a browser vendor's push service and server keys (an external integration, not authorised) |
| Android notifications | **Blocked:** needs the native Android app (F7/R8) or Web Push |
| Background scheduling | **In-process timer** (Node): long runs, restarts, failures and hung ticks tested with controlled clocks; **not verified on a long-running deployment** |

`GET /notifications/proactive` (owner only) reports the scheduler mode, the last run, these channel states and whether scheduled source checks run.

## Limitations

- **Nothing arrives while EVIE is closed.** Browser notifications need EVIE open in the browser; Web Push and Android notifications are blocked.
- **Proactive rules are opt-in** and come only from recorded dates: the owner's own sandbox tasks and events, goals and reviews. Owner reminders carry the owner's own text and dates.
- **An archive exported before a reminder was erased still contains its text.** Importing it onto a host whose deletion journal records the erasure skips it; onto a fresh host with no such record, it would come back. Delete old archive files you no longer need.
- **Erasure keeps the non-content structure** (ids, versions, change times, the schedule fields, ledger rows and notifications already sent), as every other erasure in EVIE does.
- **Checks run only while the server runs.** Nothing is checked while it is stopped; missed reminders follow the rules above. Scheduled source checks need the in-process scheduler.
- **Browser delivery is verified in headless Chromium only.**
- **No retention limit.** History is kept indefinitely; the inbox reads at most the 500 newest.
