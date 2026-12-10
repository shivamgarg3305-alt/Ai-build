# Daily briefing (Main Plan F8)

The approved item: "a daily briefing that names disconnected services". Acceptance: "the briefing lists inaccessible sources". Built on the **local mock integrations only**, with synthetic data. No real service, AI provider, recording or network is involved: the tests fail if `fetch` is called.

## What it is

- **Two ways to open it:** `GET /briefing?date=YYYY-MM-DD&tz=Area/City` (owner session only), and the **Today** page.
- **The day:**
  - It is one local day: the given date, or today in the given time zone.
  - The time zone is the browser's on the Today page; otherwise the one stored with the notification preferences, or UTC.
  - Invalid dates (`2026-02-30`) and unknown time zones are refused (400).
- **Deterministic:** no AI, no summary, no generated sentence. Every item is a stored record, shown with its title as stored, its time, its source and when EVIE got it.

| Section | Items | Source line | Times |
| --- | --- | --- | --- |
| Imported | Mock calendar events and mock notes **on that local day** | "Imported from Mock calendar (synthetic), item cal-1001" | The instant and the local time; retrieval time |
| Task sandbox | EVIE's own synthetic calendar items (F9) dated that day | "EVIE task sandbox (event, synthetic)" | **As entered** (no time zone is stored, so none is invented) |
| Life record | A state whose effective time is that **day or instant** | "Life record (type)" | Recorded time |
| Memory | An active or disputed memory whose event is that day or instant | "Memory" | Recorded time |

**Also shown:**

- **Waiting:** the number of actions awaiting approval, and unread notifications.
- **Left out:** counts of excluded, quarantined and unreadable-date items. They are never shown, only counted.

## Sources: named, never hidden

Every catalogued source is listed. A source whose items are **not** in the briefing is named under "not in this briefing", with the reason:

- "Integrations are switched off (Settings → Security)."
- "Not connected." Disconnecting revokes every grant (INTEGRATIONS.md), so a disconnected source is never used.
- "EVIE is not allowed to analyse it (no "analyse" permission for this source)."

A source that is included but not current keeps its items, and every one of them carries a **caution**:

- an expired connection: "The connection has expired: this may be out of date.";
- a rejected one;
- nothing imported yet;
- not imported for more than 24 hours.

## Rules (the same as the integration analysis route)

- **Permissions:** an imported source contributes only with the integrations switch on **and** the owner's `analyse` grant on that scope, exactly as `GET /integrations/:provider/analysis`. A `read` grant alone is not enough.
- **Never shown:** excluded and quarantined records (quarantined text never appears in the response), and superseded or deleted records.
- **Duplicates:** an updated item appears once, at its new time. One external item is never shown twice.
- **Timestamps:**
  - Only a real calendar date (an all-day item) or a full ISO instant **with a time zone** is placed on a day. It is converted to the owner's zone, so an item can move across midnight correctly.
  - Anything else is **counted as unreadable, never guessed**: a time without a zone, an impossible date, free text.
  - A month, year or approximate date is never placed on a day.
- **Privacy:**
  - Reading the briefing writes nothing: no audit entry, no notification, no state.
  - It works on encrypted storage; titles are decrypted through the encrypted reader.
  - It is owner only; family sessions are refused.

## Tests

- `apps/api/test/f8-briefing.test.ts`:
  - missing data;
  - switch off, not connected, no `analyse`;
  - items with sources and times, time zones and midnight;
  - a changed item appearing once;
  - quarantined and excluded items counted only;
  - expired, stale and disconnected sources;
  - sandbox, life and memory items, approvals waiting;
  - bad parameters, owner only;
  - encrypted storage;
  - timestamp parsing;
  - every shown title equal to a stored title.
- `apps/web/src/pages/f8-briefing.test.tsx`.
- The Today page is in the browser layout and CSP checks.

## Limits

- **Local mock sources only.** Real calendars, email and messages need F8's real connectors (owner decisions and accounts).
- **Not pushed or scheduled.** There is no background job or push notification yet (README limitations), so the briefing is built when the owner opens it, not delivered each morning.
- **No AI summary,** by design and by gate G-AI. Any future generated summary would have to cite these same sources.
