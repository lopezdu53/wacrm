// ============================================================
// Social inbox — storage layer shared by every network.
//
// A provider (meta.ts, youtube.ts, tiktok.ts) turns whatever its API
// or webhook delivers into `SocialEvent`s; `ingestSocialEvent` files
// each one under the right thread, idempotently (webhooks retry and
// polls re-read the same comments).
//
// Schema: supabase/migrations/059_social_inbox.sql.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export const SOCIAL_PLATFORMS = [
  'facebook',
  'instagram',
  'youtube',
  'tiktok',
] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export const SOCIAL_KINDS = ['dm', 'comment'] as const;
export type SocialKind = (typeof SOCIAL_KINDS)[number];

export type SocialDirection = 'inbound' | 'outbound';

export interface SocialAccountRow {
  id: string;
  account_id: string;
  platform: SocialPlatform;
  external_id: string;
  name: string | null;
  username: string | null;
  avatar_url: string | null;
  access_token: string;
  refresh_token: string | null;
  token_expires_at: string | null;
  metadata: Record<string, unknown>;
  status: 'connected' | 'error';
  last_error: string | null;
  last_synced_at: string | null;
  created_at: string;
}

export interface SocialThreadRow {
  id: string;
  account_id: string;
  social_account_id: string;
  platform: SocialPlatform;
  kind: SocialKind;
  external_id: string;
  participant_id: string | null;
  participant_name: string | null;
  participant_username: string | null;
  participant_avatar: string | null;
  post_id: string | null;
  post_title: string | null;
  post_url: string | null;
  last_message_text: string | null;
  last_message_at: string;
  last_direction: SocialDirection | null;
  unread_count: number;
  status: 'open' | 'done';
  created_at: string;
}

export interface SocialMessageRow {
  id: string;
  thread_id: string;
  external_id: string | null;
  direction: SocialDirection;
  author_id: string | null;
  author_name: string | null;
  body: string | null;
  media_url: string | null;
  media_type: string | null;
  status: 'received' | 'sent' | 'failed';
  error: string | null;
  sent_by: string | null;
  created_at: string;
}

export interface SocialThreadDetails {
  participantId?: string | null;
  participantName?: string | null;
  participantUsername?: string | null;
  participantAvatar?: string | null;
  postId?: string | null;
  postTitle?: string | null;
  postUrl?: string | null;
}

/** One message or comment, already normalised by its provider. */
export interface SocialEvent extends SocialThreadDetails {
  kind: SocialKind;
  /** dm: the other person / conversation. comment: the top-level comment. */
  threadExternalId: string;
  messageExternalId: string | null;
  direction: SocialDirection;
  authorId?: string | null;
  authorName?: string | null;
  text?: string | null;
  mediaUrl?: string | null;
  mediaType?: string | null;
  /** ISO timestamp; defaults to now. */
  createdAt?: string | null;
}

export interface IngestOptions {
  /** Don't count as unread (history backfill on the first sync). */
  silent?: boolean;
  /**
   * Called only when the thread is new, to look up what the event
   * itself doesn't carry (a DM sender's name, the post a comment is
   * on). Failures are ignored — the thread is created regardless.
   */
  enrich?: () => Promise<SocialThreadDetails>;
  /** Agent who wrote an outbound message from wacrm. */
  sentBy?: string | null;
}

const UNIQUE_VIOLATION = '23505';

/** Keep only the keys that actually carry a value. */
function present<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

function detailColumns(d: SocialThreadDetails) {
  return present({
    participant_id: d.participantId,
    participant_name: d.participantName,
    participant_username: d.participantUsername,
    participant_avatar: d.participantAvatar,
    post_id: d.postId,
    post_title: d.postTitle,
    post_url: d.postUrl,
  });
}

/** Text shown in the thread list for a message without words. */
export function previewText(ev: Pick<SocialEvent, 'text' | 'mediaType'>): string {
  const text = (ev.text ?? '').trim();
  if (text) return text.slice(0, 280);
  return ev.mediaType ? `[${ev.mediaType}]` : '';
}

export async function ingestSocialEvent(
  db: SupabaseClient,
  account: Pick<SocialAccountRow, 'id' | 'account_id' | 'platform'>,
  ev: SocialEvent,
  options: IngestOptions = {},
): Promise<{ threadId: string; inserted: boolean }> {
  const createdAt = ev.createdAt ?? new Date().toISOString();

  // ---- thread: find or create --------------------------------
  const findThread = () =>
    db
      .from('social_threads')
      .select('*')
      .eq('social_account_id', account.id)
      .eq('kind', ev.kind)
      .eq('external_id', ev.threadExternalId)
      .maybeSingle();

  let { data: thread } = await findThread();
  if (!thread) {
    let details: SocialThreadDetails = ev;
    if (options.enrich) {
      try {
        details = { ...ev, ...present(await options.enrich()) };
      } catch (err) {
        console.warn('[social] enrich failed:', (err as Error).message);
      }
    }
    // On a comment thread the "participant" is whoever wrote the
    // top-level comment; when the first thing we see is a customer
    // reply, fall back to its author.
    const fallbackAuthor =
      ev.direction === 'inbound'
        ? { participantId: ev.authorId, participantName: ev.authorName }
        : {};
    const { data: created, error } = await db
      .from('social_threads')
      .insert({
        account_id: account.account_id,
        social_account_id: account.id,
        platform: account.platform,
        kind: ev.kind,
        external_id: ev.threadExternalId,
        ...detailColumns({ ...fallbackAuthor, ...present(details) }),
        last_message_at: createdAt,
      })
      .select('*')
      .single();
    if (error && error.code !== UNIQUE_VIOLATION) throw new Error(error.message);
    thread = created ?? (await findThread()).data;
    if (!thread) throw new Error('social thread could not be created');
  }
  const row = thread as SocialThreadRow;

  // ---- message: insert once ----------------------------------
  if (ev.messageExternalId) {
    const { data: existing } = await db
      .from('social_messages')
      .select('id')
      .eq('thread_id', row.id)
      .eq('external_id', ev.messageExternalId)
      .maybeSingle();
    if (existing) return { threadId: row.id, inserted: false };
  }
  const { error: msgError } = await db.from('social_messages').insert({
    account_id: account.account_id,
    thread_id: row.id,
    external_id: ev.messageExternalId,
    direction: ev.direction,
    author_id: ev.authorId ?? null,
    author_name: ev.authorName ?? null,
    body: ev.text ?? null,
    media_url: ev.mediaUrl ?? null,
    media_type: ev.mediaType ?? null,
    status: ev.direction === 'inbound' ? 'received' : 'sent',
    sent_by: options.sentBy ?? null,
    created_at: createdAt,
  });
  if (msgError) {
    if (msgError.code === UNIQUE_VIOLATION) {
      return { threadId: row.id, inserted: false };
    }
    throw new Error(msgError.message);
  }

  // ---- thread summary ----------------------------------------
  const patch: Record<string, unknown> = {};
  const isNewest =
    row.last_direction === null ||
    new Date(createdAt).getTime() >= new Date(row.last_message_at).getTime();
  if (isNewest) {
    patch.last_message_text = previewText(ev);
    patch.last_message_at = createdAt;
    patch.last_direction = ev.direction;
  }
  if (ev.direction === 'outbound') {
    // Answered (here or in the network's own app) → nothing pending.
    if (isNewest) patch.unread_count = 0;
  } else if (!options.silent) {
    patch.unread_count = row.unread_count + 1;
    patch.status = 'open';
  }
  // Fill in details we did not have when the thread was created.
  const details = detailColumns(ev);
  for (const [k, v] of Object.entries(details)) {
    if (!(row as unknown as Record<string, unknown>)[k]) patch[k] = v;
  }
  if (Object.keys(patch).length > 0) {
    await db.from('social_threads').update(patch).eq('id', row.id);
  }
  return { threadId: row.id, inserted: true };
}

// ---- reads ---------------------------------------------------

/** Account as shown to clients — never the tokens. */
export function serializeAccount(a: SocialAccountRow) {
  return {
    id: a.id,
    platform: a.platform,
    name: a.name,
    username: a.username,
    avatar_url: a.avatar_url,
    status: a.status,
    last_error: a.last_error,
    last_synced_at: a.last_synced_at,
    created_at: a.created_at,
  };
}

export function serializeThread(
  t: SocialThreadRow,
  accounts: Map<string, SocialAccountRow>,
) {
  const acc = accounts.get(t.social_account_id);
  return {
    id: t.id,
    platform: t.platform,
    kind: t.kind,
    account: acc
      ? { id: acc.id, name: acc.name, username: acc.username }
      : { id: t.social_account_id, name: null, username: null },
    participant: {
      id: t.participant_id,
      name: t.participant_name,
      username: t.participant_username,
      avatar_url: t.participant_avatar,
    },
    post:
      t.kind === 'comment'
        ? { id: t.post_id, title: t.post_title, url: t.post_url }
        : null,
    last_message_text: t.last_message_text,
    last_message_at: t.last_message_at,
    last_direction: t.last_direction,
    unread_count: t.unread_count,
    status: t.status,
    created_at: t.created_at,
  };
}

export function serializeSocialMessage(m: SocialMessageRow) {
  return {
    id: m.id,
    thread_id: m.thread_id,
    direction: m.direction,
    author_name: m.author_name,
    text: m.body,
    media_url: m.media_url,
    media_type: m.media_type,
    status: m.status,
    error: m.error,
    created_at: m.created_at,
  };
}

export async function loadSocialAccounts(
  db: SupabaseClient,
  accountId: string,
): Promise<SocialAccountRow[]> {
  const { data, error } = await db
    .from('social_accounts')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data ?? []) as SocialAccountRow[];
}

export interface ThreadFilters {
  platform?: string | null;
  kind?: string | null;
  status?: string | null;
  unread?: boolean;
  /** ISO timestamp: only threads whose last message is older. */
  before?: string | null;
  limit?: number;
}

export async function listSocialThreads(
  db: SupabaseClient,
  accountId: string,
  f: ThreadFilters = {},
) {
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 100);
  let q = db
    .from('social_threads')
    .select('*')
    .eq('account_id', accountId)
    .order('last_message_at', { ascending: false })
    .limit(limit + 1);
  if (f.platform && (SOCIAL_PLATFORMS as readonly string[]).includes(f.platform)) {
    q = q.eq('platform', f.platform);
  }
  if (f.kind && (SOCIAL_KINDS as readonly string[]).includes(f.kind)) {
    q = q.eq('kind', f.kind);
  }
  if (f.status === 'open' || f.status === 'done') q = q.eq('status', f.status);
  if (f.unread) q = q.gt('unread_count', 0);
  if (f.before && !Number.isNaN(Date.parse(f.before))) {
    q = q.lt('last_message_at', new Date(f.before).toISOString());
  }
  const { data, error } = await q;
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as SocialThreadRow[];
  const page = rows.slice(0, limit);
  const accounts = new Map(
    (await loadSocialAccounts(db, accountId)).map((a) => [a.id, a]),
  );
  return {
    threads: page.map((t) => serializeThread(t, accounts)),
    nextBefore:
      rows.length > limit ? page[page.length - 1].last_message_at : null,
  };
}

export async function loadThread(
  db: SupabaseClient,
  accountId: string,
  threadId: string,
): Promise<SocialThreadRow | null> {
  const { data } = await db
    .from('social_threads')
    .select('*')
    .eq('account_id', accountId)
    .eq('id', threadId)
    .maybeSingle();
  return (data as SocialThreadRow | null) ?? null;
}

/** Messages of a thread, oldest first (the latest `limit`). */
export async function listThreadMessages(
  db: SupabaseClient,
  threadId: string,
  limit = 200,
) {
  const { data, error } = await db
    .from('social_messages')
    .select('*')
    .eq('thread_id', threadId)
    .order('created_at', { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 500));
  if (error) throw new Error(error.message);
  return ((data ?? []) as SocialMessageRow[])
    .reverse()
    .map(serializeSocialMessage);
}
