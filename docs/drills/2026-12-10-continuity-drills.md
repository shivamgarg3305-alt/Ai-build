# Continuity drills, 2026-12-10

Recorded by `npm run continuity:drills -w @assistant/api` at 2026-12-10T08:05:15.415Z, on commit `d736076`. **Synthetic data only**; temporary installations on one machine; stand-in AI providers. No real data, host, provider or account was used.

**Result: all drills passed.**

| Drill | Result | Tests | Time |
| --- | --- | --- | --- |
| New host from the backup sets alone (everything else lost) | PASSED | 1 | 0.7 s |
| New host from the archive export alone | PASSED | 3 | 3.0 s |
| The archive read without EVIE (Node built-ins only) | PASSED | 1 | 1.1 s |
| AI provider swapped, then removed, with the archive intact | PASSED | 1 | 0.7 s |

## Tests run

- passed: `test/f10-backup-restore.test.ts`: F10.11 restore R4 drill: the whole host is lost; a NEW host is restored from the backup sets alone with the offline recovery key
- passed: `test/r4-archive.test.ts`: R4: a full restore onto a new host from the export alone export -> import on a new host (plaintext) -> export: every live record identical
- passed: `test/r4-archive.test.ts`: R4: a full restore onto a new host from the export alone export -> import on a new host (encrypted, committed) -> export: every live record identical
- passed: `test/r4-archive.test.ts`: R4: a full restore onto a new host from the export alone refuses a host that already holds data, and changes nothing when refused or interrupted
- passed: `test/r4-archive.test.ts`: R4: the archive is independent of EVIE (docs/ARCHIVE.md) a standalone script using only Node built-ins opens, verifies and writes it; a wrong passphrase or tampering fails
- passed: `test/r4-drills.test.ts`: R4 drill: swapping the AI provider leaves the archive intact provider A, then provider B on the same archive, then no provider at all: nothing is lost or changed

What these drills do not prove: a restore onto a different hosting provider (no host is chosen: gate H), a swap to a real different AI provider (gate G-AI), or behaviour on Cloudflare Workers and D1 (unsupported for backup and restore).
