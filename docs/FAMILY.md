# Family legacy

EVIE's Main Plan phase "Family legacy" (planned as F10 in the consolidated roadmap; encryption took the F10 label, so this is the phase that follows it). Its approved scope, unchanged:

- Family accounts with granular grants.
- Private and shareable records.
- Posthumous instructions: an executor plus a time delay, which the owner can cancel.
- A family history explorer that cites its sources.
- No impersonation of the owner.

Acceptance (from the plan):
- access-matrix tests;
- posthumous release cannot fire early, and the owner can cancel it;
- generated stories cite their sources;
- the impersonation refusal is tested.

## Built: slice 1, per-record sharing classification

Every memory and every life record is **private** unless the owner marks it **shareable with family**.

- **It is a classification only.** No family access exists yet, so nothing is shown to anyone but the owner.
- **Database (migration `0026_family_sharing.sql`):**
  - `memories.sharing` and `life_entities.sharing`, each `'private'` or `'family'`;
  - every existing row becomes `'private'`;
  - a new record always starts private (`sharing_starts_private`);
  - an erased record is never shareable (`sharing_on_erased_record`); erasure sets it back to private in the same statement.
- **API:**
  - `PUT /memories/:id/sharing` and `PUT /life/entities/:id/sharing` with `{ "sharing": "family" | "private" }`;
  - marking a record shareable needs the password within the last 10 minutes (`reauth_required` otherwise); making it private again never does;
  - lists filter with `?sharing=family|private`;
  - responses carry `sharing`.
- **Audit:** `memory.marked_shareable` / `memory.marked_private` and `life.marked_shareable` / `life.marked_private`, without content.
- **Web:** "Mark shareable with family" and "Make private" on each memory and life record. The password is asked for when needed.
- **Encryption:** the classification is readable metadata, never content (ENCRYPTION.md section 8: R). It works unchanged on an encrypted, committed and purged database.
- **Tests:** `apps/api/test/family-sharing.test.ts` and the web memory page test.

## Owner decisions needed before the rest of the phase

1. **D-F1, who family members are and how they sign in.** EVIE is single-owner today (`owner_binding`, F2.4 owner isolation in every table and trigger). Options:
   - separate family accounts with their own credentials and trusted devices (needs a multi-principal model);
   - time-limited, read-only access links issued by the owner (simpler, weaker).
2. **D-F2, family access to encrypted data.** After commitment, every record exists only as ciphertext under the owner's keys. A family member can read a shared record only through one of:
   - the server decrypting on their behalf (server-held keys, as today);
   - re-encrypting shared records under a family key;
   - a separate shareable export.

   This determines how revocation and posthumous release work.
3. **D-F3, posthumous release.** Who the executor is, how death or incapacity is established (an inactivity period, executor attestation, or both), the waiting period, how the owner cancels, and what is released (only records marked shareable).
4. **D-F4, which record types can be shared.** Today: memories and life records. Open questions: conversations, imported records and decisions.
5. **D-F5, family history explorer.** A deterministic, source-citing view needs no AI. Generated storytelling needs the AI provider decision (gate G-AI, still open) and must never speak as the owner.

## Not built yet (remains in this phase)

- Family accounts or links and the access matrix (D-F1, D-F2).
- Posthumous instructions and their release (D-F3).
- The family history explorer (D-F5).
- The impersonation refusal for any family-facing answer.
