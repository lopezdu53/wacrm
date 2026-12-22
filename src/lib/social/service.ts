// ============================================================
// Social inbox — orchestration: tokens, connecting accounts,
// replying and polling. Routes (dashboard, API v1, webhooks) call
// into here; the per-network details live in meta/youtube/tiktok.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { decrypt, encrypt } from '@/lib/whatsapp/encryption';
import {
  SocialApiError,
  discoverMetaPages,
  enrichMetaThread,
  parseMetaWebhook,
  sendMetaReply,
  subscribePage,
  type MetaPage,
} from './meta';
import {
  fetchMyChannel,
  fetchYouTubeEvents,
  refreshYouTubeToken,
  sendYouTubeReply,
  type OAuthTokens,
} from './youtube';
import {
  fetchTikTokCommentEvents,
  fetchTikTokProfile,
  parseTikTokWebhook,
  refreshTikTokToken,
  sendTikTokReply,
} from './tiktok';
import {
  ingestSocialEvent,
  loadThread,
  previewText,
  type SocialAccountRow,
  type SocialPlatform,
} from './store';

/** A user-facing failure (bad input, network refused the reply…). */
export class SocialError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'SocialError';
  }
}

// ---- accounts ------------------------------------------------

interface UpsertAccount {
  accountId: string;
  platform: SocialPlatform;
  externalId: string;
  name: string | null;
  username?: string | null;
  avatarUrl?: string | null;
  accessToken: string;
  refreshToken?: string | null;
  tokenExpiresAt?: string | null;
  metadata?: Record<string, unknown>;
}

async function upsertAccount(db: SupabaseClient, a: UpsertAccount) {
  const { data: existing } = await db
    .from('social_accounts')
    .select('id, account_id, refresh_token')
    .eq('platform', a.platform)
    .eq('external_id', a.externalId)
    .maybeSingle();
  if (existing && existing.account_id !== a.accountId) {
    throw new SocialError('Esa cuenta ya está conectada en otro espacio de trabajo.', 409);
  }
  const row = {
    account_id: a.accountId,
    platform: a.platform,
    external_id: a.externalId,
    name: a.name,
    username: a.username ?? null,
    avatar_url: a.avatarUrl ?? null,
    access_token: encrypt(a.accessToken),
    // Google only re-sends the refresh token on a fresh consent.
    refresh_token: a.refreshToken
      ? encrypt(a.refreshToken)
      : (existing?.refresh_token ?? null),
    token_expires_at: a.tokenExpiresAt ?? null,
    metadata: a.metadata ?? {},
    status: 'connected',
    last_error: null,
    updated_at: new Date().toISOString(),
  };
  const { error } = existing
    ? await db.from('social_accounts').update(row).eq('id', existing.id)
    : await db.from('social_accounts').insert(row);
  if (error) throw new Error(error.message);
}

/**
 * Connect the chosen Facebook pages (and the Instagram account linked
 * to each). Returns what was connected, for the confirmation toast.
 */
export async function connectMetaPages(
  db: SupabaseClient,
  accountId: string,
  userToken: string,
  pageIds: string[],
): Promise<string[]> {
  const pages = (await discoverMetaPages(userToken)).filter((p) =>
    pageIds.includes(p.id),
  );
  if (pages.length === 0) throw new SocialError('No se encontró ninguna de esas páginas.');
  const connected: string[] = [];
  for (const page of pages) {
    await subscribePage(page.id, page.accessToken);
    await upsertAccount(db, {
      accountId,
      platform: 'facebook',
      externalId: page.id,
      name: page.name,
      avatarUrl: page.avatarUrl,
      accessToken: page.accessToken,
    });
    connected.push(`Facebook: ${page.name}`);
    if (page.instagram) {
      await upsertAccount(db, {
        accountId,
        platform: 'instagram',
        externalId: page.instagram.id,
        name: page.instagram.name ?? page.instagram.username ?? page.name,
        username: page.instagram.username,
        avatarUrl: page.instagram.avatarUrl,
        accessToken: page.accessToken,
        metadata: { page_id: page.id },
      });
      connected.push(`Instagram: @${page.instagram.username ?? page.instagram.id}`);
    }
  }
  return connected;
}

export type { MetaPage };

export async function connectYouTube(
  db: SupabaseClient,
  accountId: string,
  tokens: OAuthTokens,
) {
  const channel = await fetchMyChannel(tokens.accessToken);
  if (!channel) throw new SocialError('Esa cuenta de Google no tiene un canal de YouTube.');
  await upsertAccount(db, {
    accountId,
    platform: 'youtube',
    externalId: channel.id,
    name: channel.title,
    username: channel.handle,
    avatarUrl: channel.avatarUrl,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    tokenExpiresAt: tokens.expiresAt,
  });
  return channel.title;
}

export async function connectTikTok(
  db: SupabaseClient,
  accountId: string,
  tokens: OAuthTokens & { businessId: string | null },
) {
  if (!tokens.businessId) throw new SocialError('TikTok no devolvió el id de la cuenta.');
  const profile = await fetchTikTokProfile(tokens.accessToken, tokens.businessId).catch(
    () => ({ username: null, name: 'TikTok', avatarUrl: null }),
  );
  await upsertAccount(db, {
    accountId,
    platform: 'tiktok',
    externalId: tokens.businessId,
    name: profile.name,
    username: profile.username,
    avatarUrl: profile.avatarUrl,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    tokenExpiresAt: tokens.expiresAt,
  });
  return profile.name;
}

/** A usable access token, refreshed first when it is about to expire. */
async function accessTokenFor(db: SupabaseClient, a: SocialAccountRow): Promise<string> {
  const expires = a.token_expires_at ? Date.parse(a.token_expires_at) : null;
  const fresh = expires === null || expires - Date.now() > 120_000;
  if (fresh || !a.refresh_token) return decrypt(a.access_token);
  if (a.platform !== 'youtube' && a.platform !== 'tiktok') return decrypt(a.access_token);

  const refresh = decrypt(a.refresh_token);
  const t =
    a.platform === 'youtube'
      ? await refreshYouTubeToken(refresh)
      : await refreshTikTokToken(refresh);
  await db
    .from('social_accounts')
    .update({
      access_token: encrypt(t.accessToken),
      ...(t.refreshToken ? { refresh_token: encrypt(t.refreshToken) } : {}),
      token_expires_at: t.expiresAt,
    })
    .eq('id', a.id);
  return t.accessToken;
}

async function recordOutcome(db: SupabaseClient, a: SocialAccountRow, err: unknown) {
  if (!err) {
    if (a.status !== 'connected' || a.last_error) {
      await db
        .from('social_accounts')
        .update({ status: 'connected', last_error: null })
        .eq('id', a.id);
    }
    return;
  }
  const authFailed = err instanceof SocialApiError && err.authFailed;
  await db
    .from('social_accounts')
    .update({
      status: authFailed ? 'error' : a.status,
      last_error: (err as Error).message.slice(0, 500),
    })
    .eq('id', a.id);
}

// ---- replying ------------------------------------------------

export async function replyToThread(
  db: SupabaseClient,
  args: { accountId: string; threadId: string; text: string; sentBy?: string | null },
) {
  const text = args.text.trim();
  if (!text) throw new SocialError('Escribe la respuesta.');
  const thread = await loadThread(db, args.accountId, args.threadId);
  if (!thread) throw new SocialError('Conversación no encontrada.', 404);
  const { data } = await db
    .from('social_accounts')
    .select('*')
    .eq('id', thread.social_account_id)
    .maybeSingle();
  const account = data as SocialAccountRow | null;
  if (!account) throw new SocialError('La cuenta de esa red ya no está conectada.', 409);

  let externalId: string | null;
  try {
    const token = await accessTokenFor(db, account);
    if (account.platform === 'facebook' || account.platform === 'instagram') {
      externalId = await sendMetaReply(account, token, thread, text);
    } else if (account.platform === 'youtube') {
      if (thread.kind !== 'comment') {
        throw new SocialError('YouTube no tiene mensajes directos.');
      }
      externalId = await sendYouTubeReply(token, thread.external_id, text);
    } else {
      externalId = await sendTikTokReply(token, account.external_id, thread, text);
    }
    await recordOutcome(db, account, null);
  } catch (err) {
    if (err instanceof SocialError) throw err;
    await recordOutcome(db, account, err);
    throw new SocialError(
      `${account.platform} rechazó la respuesta: ${(err as Error).message}`,
      502,
    );
  }

  const createdAt = new Date().toISOString();
  await ingestSocialEvent(
    db,
    account,
    {
      kind: thread.kind,
      threadExternalId: thread.external_id,
      messageExternalId: externalId,
      direction: 'outbound',
      authorId: account.external_id,
      authorName: account.name,
      text,
      createdAt,
    },
    { sentBy: args.sentBy ?? null },
  );
  // The network's echo may have landed first; make the summary right
  // either way.
  await db
    .from('social_threads')
    .update({
      unread_count: 0,
      last_message_text: previewText({ text }),
      last_message_at: createdAt,
      last_direction: 'outbound',
    })
    .eq('id', thread.id);
  return { thread_id: thread.id, external_id: externalId, sent_at: createdAt };
}

// ---- webhooks ------------------------------------------------

export async function handleMetaWebhook(db: SupabaseClient, body: unknown) {
  for (const { platform, accountExternalId, event } of parseMetaWebhook(body)) {
    try {
      const { data } = await db
        .from('social_accounts')
        .select('*')
        .eq('platform', platform)
        .eq('external_id', accountExternalId)
        .maybeSingle();
      const account = data as SocialAccountRow | null;
      if (!account) continue;
      await ingestSocialEvent(db, account, event, {
        enrich: () => enrichMetaThread(platform, decrypt(account.access_token), event),
      });
    } catch (err) {
      console.error('[social/meta] event failed:', (err as Error).message);
    }
  }
}

export async function handleTikTokWebhook(db: SupabaseClient, body: unknown) {
  const parsed = parseTikTokWebhook(body);
  if (!parsed) return;
  const { data } = await db
    .from('social_accounts')
    .select('*')
    .eq('platform', 'tiktok')
    .eq('external_id', parsed.businessId)
    .maybeSingle();
  if (data) await ingestSocialEvent(db, data as SocialAccountRow, parsed.event);
}

// ---- polling (YouTube and TikTok comments) --------------------

async function syncAccount(db: SupabaseClient, a: SocialAccountRow): Promise<number> {
  const token = await accessTokenFor(db, a);
  let events;
  if (a.platform === 'youtube') {
    const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
    const { data: watch } = await db
      .from('social_threads')
      .select('external_id')
      .eq('social_account_id', a.id)
      .eq('kind', 'comment')
      .eq('status', 'open')
      .gt('last_message_at', since)
      .order('last_message_at', { ascending: false })
      .limit(15);
    events = await fetchYouTubeEvents(
      token,
      a.external_id,
      (watch ?? []).map((w) => w.external_id as string),
    );
  } else {
    events = await fetchTikTokCommentEvents(token, a.external_id);
  }
  // The very first sync is history: file it without lighting up
  // every old comment as unread.
  const silent = a.last_synced_at === null;
  // Oldest first so thread summaries end on the newest message.
  events.sort((x, y) => (x.createdAt ?? '').localeCompare(y.createdAt ?? ''));
  let added = 0;
  for (const ev of events) {
    const r = await ingestSocialEvent(db, a, ev, { silent });
    if (r.inserted) added += 1;
  }
  return added;
}

/**
 * Poll the networks that have no webhook for comments. `minAgeMs`
 * skips accounts synced more recently than that, so the inbox can
 * call this on every refresh without burning API quota.
 */
export async function syncSocialAccounts(
  db: SupabaseClient,
  opts: { accountId?: string; minAgeMs?: number } = {},
) {
  let q = db.from('social_accounts').select('*').in('platform', ['youtube', 'tiktok']);
  if (opts.accountId) q = q.eq('account_id', opts.accountId);
  const { data } = await q;
  const results: Array<{ id: string; platform: string; added?: number; error?: string }> = [];
  for (const a of (data ?? []) as SocialAccountRow[]) {
    const last = a.last_synced_at ? Date.parse(a.last_synced_at) : 0;
    if (opts.minAgeMs && Date.now() - last < opts.minAgeMs) continue;
    // Stamp first: a slow or failing sync must not be retried by
    // every refresh that arrives meanwhile.
    await db
      .from('social_accounts')
      .update({ last_synced_at: new Date().toISOString() })
      .eq('id', a.id);
    try {
      const added = await syncAccount(db, a);
      await recordOutcome(db, a, null);
      results.push({ id: a.id, platform: a.platform, added });
    } catch (err) {
      await recordOutcome(db, a, err);
      results.push({ id: a.id, platform: a.platform, error: (err as Error).message });
    }
  }
  return results;
}
