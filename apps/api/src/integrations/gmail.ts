// R7: the Gmail adapter (PREPARATION ONLY: not registered, not connected, no credential exists).
//
// This maps the Gmail API (v1) onto EVIE's connector contract (providers.ts): the same `check` and `fetch` signatures,
// the same ProviderRecord output, and the same two failure types, so the import pipeline in service.ts (screening,
// keyed identity, supersede/unchanged detection, atomic permission re-check, health recording, audit) applies to Gmail
// unchanged. It is deliberately NOT in INTEGRATION_CATALOGUE: registering it needs migration work (the provider and
// record-kind CHECK constraints), OAuth routes and encrypted token storage, and the credential design awaits the
// owner's approval (docs/GMAIL.md). Until then nothing can construct it outside tests.
//
// Read-only by construction:
//   - every request is a GET to one of three fixed paths (profile, message list, one message's metadata); there is no
//     code for send, modify, trash, delete, labels, drafts, filters or settings;
//   - messages are read with format=metadata and three headers (Subject, From, Date): no body, no attachments;
//   - the proposed OAuth scope is gmail.metadata, which Google itself limits to headers and labels.
//
// Network: none of its own. All I/O goes through the injected GmailTransport; the only transport in the repository is
// the synthetic one in the tests. A real transport (fetch to gmail.googleapis.com) is part of the approval step.
import type { Database } from '../db/types';
import { ProviderCredentialError, ProviderUnavailableError, type CredentialState, type IntegrationProvider, type ProviderRecord } from './providers';

export const GMAIL_API_ORIGIN = 'https://gmail.googleapis.com';
/** Proposed, least-privilege scope (owner approval required; docs/GMAIL.md). */
export const GMAIL_PROPOSED_OAUTH_SCOPE = 'https://www.googleapis.com/auth/gmail.metadata';
/** The catalogue entry Gmail would get once approved (not registered). */
export const GMAIL_DEFINITION = {
  id: 'gmail',
  label: 'Gmail',
  description: 'Email headers (subject, sender, date) from your Gmail account. Read-only; no message bodies or attachments.',
  scopes: [{ id: 'messages', label: 'Email messages (headers only)', recordKind: 'email', grantable: ['read', 'analyse'] }],
} as const;

const PROFILE_PATH = '/gmail/v1/users/me/profile';
const LIST_PATH = '/gmail/v1/users/me/messages';
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEADERS = ['Subject', 'From', 'Date'] as const;

export interface GmailRequest {
  method: 'GET';
  path: string;
  query: ReadonlyArray<readonly [string, string]>;
  accessToken: string;
}
export interface GmailResponse {
  status: number;
  body: unknown;
}
/** Performs one HTTP request. Throws GmailTransportError for a timeout or a network failure. */
export type GmailTransport = (request: GmailRequest) => Promise<GmailResponse>;
export class GmailTransportError extends Error {
  constructor(readonly code: 'timeout' | 'unreachable') {
    super(`gmail transport ${code}`);
  }
}

/**
 * Resolves the opaque credential reference to a short-lived access token, refreshing it when needed. PROPOSED: the
 * implementation is the credential store awaiting approval (docs/GMAIL.md). `expired` means re-consent is needed
 * (refresh refused as expired); `invalid` means the grant was revoked or is unusable.
 */
export interface GmailCredentialSource {
  accessToken(ref: string, now: Date): Promise<{ state: 'ok'; token: string } | { state: 'expired' | 'invalid' }>;
}

export interface GmailAdapterOptions {
  transport: GmailTransport;
  credentials: GmailCredentialSource;
  /** Messages per list page (Gmail allows up to 500). */
  pageSize?: number;
  /** Most messages considered per import; matches the import pipeline's own cap. */
  maxRecords?: number;
  /** Most list pages per import, a guard against a provider that never stops paging. */
  maxPages?: number;
  /** Only messages received in the last N days. */
  lookbackDays?: number;
}

/** Maps a Gmail error response to EVIE's two failure types (credential vs availability). */
export function gmailFailure(status: number, body: unknown): ProviderCredentialError | ProviderUnavailableError {
  const err = (body as { error?: { status?: unknown; errors?: Array<{ reason?: unknown }> } } | null)?.error;
  const reasons = [err?.status, ...(Array.isArray(err?.errors) ? err!.errors.map((e) => e?.reason) : [])].filter((r): r is string => typeof r === 'string');
  if (status === 401) return new ProviderCredentialError('expired');
  if (status === 429 || (status === 403 && reasons.some((r) => /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED/.test(r)))) return new ProviderUnavailableError('rate_limited');
  if (status === 403) return new ProviderCredentialError('invalid');
  if (status >= 500 && status <= 599) return new ProviderUnavailableError('server_error');
  return new ProviderUnavailableError('unexpected');
}

export class GmailAdapter implements Pick<IntegrationProvider, 'check' | 'fetch'> {
  private readonly pageSize: number;
  private readonly maxRecords: number;
  private readonly maxPages: number;
  private readonly lookbackDays: number;

  constructor(private readonly options: GmailAdapterOptions) {
    this.pageSize = Math.min(Math.max(options.pageSize ?? 100, 1), 500);
    this.maxRecords = Math.min(Math.max(options.maxRecords ?? 500, 1), 500);
    this.maxPages = Math.min(Math.max(options.maxPages ?? 10, 1), 50);
    this.lookbackDays = Math.min(Math.max(options.lookbackDays ?? 30, 1), 365);
  }

  private async token(ref: string, now: Date): Promise<string> {
    const t = await this.options.credentials.accessToken(ref, now);
    if (t.state !== 'ok') throw new ProviderCredentialError(t.state);
    return t.token;
  }

  private async get(token: string, path: string, query: Array<[string, string]>): Promise<GmailResponse> {
    try {
      return await this.options.transport({ method: 'GET', path, query, accessToken: token });
    } catch (error) {
      if (error instanceof GmailTransportError) throw new ProviderUnavailableError(error.code);
      throw new ProviderUnavailableError('unexpected');
    }
  }

  async check(_db: Database, ref: string, now: Date): Promise<CredentialState> {
    let token: string;
    try {
      token = await this.token(ref, now);
    } catch (error) {
      if (error instanceof ProviderCredentialError) return error.state;
      throw error;
    }
    const res = await this.get(token, PROFILE_PATH, []);
    if (res.status === 200) return 'ok';
    const failure = gmailFailure(res.status, res.body);
    if (failure instanceof ProviderCredentialError) return failure.state;
    throw failure;
  }

  async fetch(_db: Database, ref: string, scope: string, now: Date): Promise<ProviderRecord[]> {
    if (scope !== 'messages') return [];
    const token = await this.token(ref, now);
    // (No `q` search: Gmail refuses it under the gmail.metadata scope. The list is newest first; the look-back window
    // is applied below to Gmail's own receive time.)
    const cutoff = now.getTime() - this.lookbackDays * 86_400_000;
    const ids: string[] = [];
    const seen = new Set<string>();
    const tokensSeen = new Set<string>();
    let pageToken: string | null = null;
    for (let page = 0; page < this.maxPages && ids.length < this.maxRecords; page++) {
      const query: Array<[string, string]> = [['maxResults', String(this.pageSize)]];
      if (pageToken) query.push(['pageToken', pageToken]);
      const res = await this.get(token, LIST_PATH, query);
      if (res.status !== 200) throw gmailFailure(res.status, res.body);
      const body = res.body as { messages?: unknown; nextPageToken?: unknown } | null;
      if (body === null || typeof body !== 'object') throw new ProviderUnavailableError('unexpected');
      for (const m of Array.isArray(body.messages) ? body.messages : []) {
        const id = (m as { id?: unknown })?.id;
        // Ids are used in a URL path: anything but Gmail's id alphabet is dropped, never interpolated.
        if (typeof id !== 'string' || !MESSAGE_ID.test(id) || seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        if (ids.length >= this.maxRecords) break;
      }
      const next = typeof body.nextPageToken === 'string' && body.nextPageToken.length > 0 && body.nextPageToken.length <= 512 ? body.nextPageToken : null;
      if (!next || tokensSeen.has(next)) break; // last page, or a provider repeating itself
      tokensSeen.add(next);
      pageToken = next;
    }
    const records: ProviderRecord[] = [];
    for (const id of ids) {
      const res = await this.get(token, `${LIST_PATH}/${id}`, [['format', 'metadata'], ...HEADERS.map((h) => ['metadataHeaders', h] as [string, string])]);
      if (res.status === 404) continue; // deleted between listing and reading
      if (res.status !== 200) throw gmailFailure(res.status, res.body);
      const record = toRecord(id, res.body);
      // Outside the look-back window: dropped. A message with no usable receive time is kept (its date shows as unknown).
      if (record && (record.occurredAt === null || Date.parse(record.occurredAt) >= cutoff)) records.push(record);
    }
    return records;
  }
}

/** One Gmail message (format=metadata) as an EVIE record. Headers only; the import pipeline cleans and screens them. */
export function toRecord(id: string, body: unknown): ProviderRecord | null {
  if (body === null || typeof body !== 'object') return null;
  const msg = body as { id?: unknown; internalDate?: unknown; payload?: { headers?: unknown } };
  if (msg.id !== id) return null;
  const headers = Array.isArray(msg.payload?.headers) ? (msg.payload!.headers as Array<{ name?: unknown; value?: unknown }>) : [];
  const header = (name: string) => {
    const h = headers.find((x) => typeof x?.name === 'string' && x.name.toLowerCase() === name.toLowerCase());
    return typeof h?.value === 'string' ? h.value : '';
  };
  const ms = typeof msg.internalDate === 'string' && /^\d{1,15}$/.test(msg.internalDate) ? Number(msg.internalDate) : NaN;
  // internalDate is Gmail's own receive time (epoch ms); the Date header is sender-controlled and only shown.
  const occurredAt = Number.isFinite(ms) && ms > Date.parse('1990-01-01T00:00:00Z') && ms < Date.parse('2200-01-01T00:00:00Z') ? new Date(ms).toISOString() : null;
  const from = header('From');
  const date = header('Date');
  return {
    externalId: id,
    kind: 'email',
    title: header('Subject') || '(no subject)',
    body: [from ? `From: ${from}` : '', date ? `Date header: ${date}` : ''].filter(Boolean).join('\n'),
    occurredAt,
  };
}
