# Goals: daily, monthly and lifelong, with reviews (Principle 16)

Goals are **life records** (LIFE.md, "Goals"). Principle 16 adds three horizons and owner-controlled periodic reviews, reusing everything goals already had: the state with its history (`active`, `paused`, `completed`, `abandoned`), owner-reported progress that needs evidence and a note, milestones, corrections and the evidence label on every version. Synthetic data only; no AI provider; nothing runs on its own (no background job, reminder or notification).

## Horizons

| Horizon | Target date | Meaning |
|---|---|---|
| `daily` | **Required**: the day, `YYYY-MM-DD` | A goal for that day. |
| `monthly` | **Required**: the month, `YYYY-MM` | A goal for that month. |
| `lifelong` | **None allowed** | A goal with no end period. |
| `short`, `medium`, `long` | Optional, as before | Unchanged. **Existing goals are never remapped**: nothing in their data says which day or month they belong to. |

The server enforces these rules on creation and on every correction. A correction can move a goal to another day or month, and every earlier version stays in its history.

## Reviews (Life → Goals → Reviews)

`GET /goals/review?kind=daily|monthly|lifelong&period=&tz=` builds a review from the recorded goals. It is read-only.

- **Covers:**
  - **Daily:** that day's daily goals.
  - **Monthly:** that month's monthly goals and the daily goals dated in it.
  - **Lifelong:** lifelong goals.
- **Groups, from recorded facts only:**
  - **Completed**, **Paused**, **Cancelled** (recorded as abandoned): from the goal's recorded state.
  - **Not completed in its period:** active, and its day or month has ended in the review's time zone. It means only that no completion was recorded by then.
  - **Ongoing:** everything else that is active.
- **Each goal shows** its last progress *as reported by the owner* ("progress not reported" otherwise; never estimated), and the progress and state changes recorded in the period (lifelong: all), each dated in the owner's time zone.
- **Time zone:** the `tz` given (the web page sends the browser's), else the quiet-hours time zone, else UTC. "Today" and every local date follow it, so a period ends at local midnight.

**Recording a review** (`POST /goals/reviews`, owner only):

- It stores the owner's optional observations, **encrypted** like every personal field, and a snapshot of which goal ids were in which group at that moment. Titles are read live; a goal deleted since shows as deleted.
- **Append-only:** a new review never replaces an earlier one, and the database refuses any change to a stored review except erasure.
- It is audited with counts only, never the observations.

Listing (`GET /goals/reviews`) shows every review, newest first. **Erasing** one review (`DELETE /goals/reviews/:id`) needs a password entered in the last 10 minutes, is recorded in the deletion journal (kind `goal_review`, journal migration 0005), and touches nothing else. Recorded reviews are included in the whole-archive export (`goalReviews`, ARCHIVE.md).

## Limits

- Reviews are opened by the owner. Optional review reminders and goal-date notifications (off by default) are in-app only (R6, NOTIFICATIONS.md "Proactive").
- No weekly or yearly horizons: not in the approved scope.
- A review reads at most 500 goals.
- Tested with synthetic goals only: `apps/api/test/p16-goals.test.ts`, `apps/web/src/components/p16-goal-review.test.tsx`.
