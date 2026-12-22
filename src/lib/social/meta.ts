// ============================================================
// Social inbox — Meta (Facebook pages + Instagram).
//
// One Facebook page token serves both networks: Messenger and page
// comments directly, and the Instagram professional account linked
// to that page through the Messenger API for Instagram.
//
// Inbound arrives by webhook (POST /api/social/meta/webhook):
//   object "page"       messaging[]  → Messenger DMs
//                       changes feed → comments on page posts
//   object "instagram"  messaging[]  → Instagram DMs
//                       changes comments → comments on IG media
//
// Everything here is pure or a thin Graph call, so the webhook
// parsing is unit-tested without the network.
// ============================================================

import type {
  SocialAccountRow,
  SocialEvent,
  SocialThreadDetails,
  SocialThreadRow,
} from './store';

const GRAPH = 'https://graph.facebook.com/v22.0';

export class SocialApiError extends Error {
  constructor(
    message: string,
    readonly code?: number | string,
    /** The stored token no longer works — reconnect needed. */
    readonly authFailed = false,
  ) {
    super(message);
    this.name = 'SocialApiError';
  }
}

type Params = Record<string, string | number | undefined>;

export async function graph<T>(
  path: string,
  token: string,
  opts: { method?: 'GET' | 'POST'; params?: Params; body?: unknown } = {},
): Promise<T> {
  const url = new URL(`${GRAPH}${path}`);
  for (const [k, v] of Object.entries(opts.params ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as
    | (T & { error?: { message?: string; code?: number } })
    | null;
  if (!res.ok || !json || json.error) {
    const code = json?.error?.code;
    throw new SocialApiError(
      json?.error?.message ?? `Meta respondió ${res.status}`,
      code,
      code === 190,
    );
  }
  return json;
}

// ---- connecting ----------------------------------------------

export interface MetaPage {
  id: string;
  name: string;
  accessToken: string;
  avatarUrl: string | null;
  instagram: {
    id: string;
    username: string | null;
    name: string | null;
    avatarUrl: string | null;
  } | null;
}

interface RawPage {
  id: string;
  name: string;
  access_token?: string;
  picture?: { data?: { url?: string } };
  instagram_business_account?: {
    id: string;
    username?: string;
    name?: string;
    profile_picture_url?: string;
  };
}

/**
 * Swap a short-lived user token for a long-lived one when the app
 * credentials are configured; page tokens derived from a long-lived
 * user token do not expire. Without them (or for a system-user
 * token, which is already permanent) the token is used as given.
 */
export async function toLongLivedToken(userToken: string): Promise<string> {
  const appId = process.env.META_APP_ID;
  const appSecret = (process.env.META_APP_SECRET ?? '').split(',')[0]?.trim();
  if (!appId || !appSecret) return userToken;
  try {
    const url = new URL(`${GRAPH}/oauth/access_token`);
    url.searchParams.set('grant_type', 'fb_exchange_token');
    url.searchParams.set('client_id', appId);
    url.searchParams.set('client_secret', appSecret);
    url.searchParams.set('fb_exchange_token', userToken);
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    const json = (await res.json()) as { access_token?: string };
    return json.access_token || userToken;
  } catch {
    return userToken;
  }
}

/** Pages the token manages, with the Instagram account linked to each. */
export async function discoverMetaPages(userToken: string): Promise<MetaPage[]> {
  const token = await toLongLivedToken(userToken);
  const res = await graph<{ data?: RawPage[] }>('/me/accounts', token, {
    params: {
      fields:
        'id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}',
      limit: 100,
    },
  });
  return (res.data ?? [])
    .filter((p) => p.access_token)
    .map((p) => ({
      id: p.id,
      name: p.name,
      accessToken: p.access_token as string,
      avatarUrl: p.picture?.data?.url ?? null,
      instagram: p.instagram_business_account
        ? {
            id: p.instagram_business_account.id,
            username: p.instagram_business_account.username ?? null,
            name: p.instagram_business_account.name ?? null,
            avatarUrl: p.instagram_business_account.profile_picture_url ?? null,
          }
        : null,
    }));
}

/** Tell Meta to deliver this page's events to the app's webhook. */
export async function subscribePage(pageId: string, pageToken: string) {
  await graph(`/${pageId}/subscribed_apps`, pageToken, {
    method: 'POST',
    params: {
      subscribed_fields: 'messages,messaging_postbacks,message_echoes,feed',
    },
  });
}

// ---- webhook parsing -----------------------------------------

export interface ParsedMetaEvent {
  platform: 'facebook' | 'instagram';
  /** Page id (facebook) or Instagram account id. */
  accountExternalId: string;
  event: SocialEvent;
}

interface Messaging {
  sender?: { id?: string };
  recipient?: { id?: string };
  timestamp?: number;
  message?: {
    mid?: string;
    text?: string;
    is_echo?: boolean;
    is_deleted?: boolean;
    attachments?: Array<{ type?: string; payload?: { url?: string } }>;
  };
  postback?: { mid?: string; title?: string };
}

interface Change {
  field?: string;
  value?: Record<string, unknown>;
}

interface Entry {
  id?: string;
  time?: number;
  messaging?: Messaging[];
  changes?: Change[];
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null;

/** Meta sends seconds in some payloads and milliseconds in others. */
function toIso(ts: unknown): string | null {
  const n = typeof ts === 'string' ? Number(ts) : ts;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}

function parseMessaging(
  platform: 'facebook' | 'instagram',
  accountId: string,
  m: Messaging,
): SocialEvent | null {
  const sender = m.sender?.id;
  const recipient = m.recipient?.id;
  if (!sender || !recipient) return null;

  const msg = m.message;
  const mid = msg?.mid ?? m.postback?.mid ?? null;
  const text = msg?.text ?? m.postback?.title ?? null;
  const attachment = msg?.attachments?.[0];
  if (msg?.is_deleted) return null;
  // Delivery / read receipts and reactions carry no message.
  if (!msg && !m.postback) return null;
  if (!text && !attachment) return null;

  const outbound = Boolean(msg?.is_echo) || sender === accountId;
  return {
    kind: 'dm',
    threadExternalId: outbound ? recipient : sender,
    messageExternalId: mid,
    direction: outbound ? 'outbound' : 'inbound',
    authorId: sender,
    text,
    mediaUrl: attachment?.payload?.url ?? null,
    mediaType: attachment ? (attachment.type ?? 'file') : null,
    createdAt: toIso(m.timestamp),
    participantId: outbound ? recipient : sender,
  };
}

function parsePageComment(pageId: string, v: Record<string, unknown>): SocialEvent | null {
  if (v.item !== 'comment' || v.verb !== 'add') return null;
  const commentId = str(v.comment_id);
  const postId = str(v.post_id);
  if (!commentId) return null;
  const parentId = str(v.parent_id);
  const from = (v.from ?? {}) as { id?: string; name?: string };
  const fromId = str(from.id);
  const topLevel = !parentId || parentId === postId;
  const outbound = fromId === pageId;
  const post = (v.post ?? {}) as { permalink_url?: string };
  const media = str(v.photo) ?? str(v.video);
  return {
    kind: 'comment',
    threadExternalId: topLevel ? commentId : (parentId as string),
    messageExternalId: commentId,
    direction: outbound ? 'outbound' : 'inbound',
    authorId: fromId,
    authorName: str(from.name),
    text: str(v.message),
    mediaUrl: media,
    mediaType: media ? (v.video ? 'video' : 'image') : null,
    createdAt: toIso(v.created_time),
    postId,
    postUrl: str(post.permalink_url),
    ...(topLevel && !outbound
      ? { participantId: fromId, participantName: str(from.name) }
      : {}),
  };
}

function parseInstagramComment(
  igId: string,
  v: Record<string, unknown>,
  entryTime: unknown,
): SocialEvent | null {
  const commentId = str(v.id);
  if (!commentId) return null;
  const parentId = str(v.parent_id);
  const from = (v.from ?? {}) as { id?: string; username?: string };
  const fromId = str(from.id);
  const username = str(from.username);
  const outbound = fromId === igId;
  const media = (v.media ?? {}) as { id?: string };
  return {
    kind: 'comment',
    threadExternalId: parentId ?? commentId,
    messageExternalId: commentId,
    direction: outbound ? 'outbound' : 'inbound',
    authorId: fromId,
    authorName: username ? `@${username}` : null,
    text: str(v.text),
    createdAt: toIso(entryTime),
    postId: str(media.id),
    ...(!parentId && !outbound
      ? {
          participantId: fromId,
          participantName: username ? `@${username}` : null,
          participantUsername: username,
        }
      : {}),
  };
}

/** Flatten a Meta webhook body into the events we store. */
export function parseMetaWebhook(body: unknown): ParsedMetaEvent[] {
  const payload = (body ?? {}) as { object?: string; entry?: Entry[] };
  const object = (payload.object ?? '').toLowerCase();
  if (object !== 'page' && object !== 'instagram') return [];
  const platform = object === 'page' ? 'facebook' : 'instagram';

  const out: ParsedMetaEvent[] = [];
  for (const entry of payload.entry ?? []) {
    const accountId = str(entry.id);
    if (!accountId) continue;
    for (const m of entry.messaging ?? []) {
      const event = parseMessaging(platform, accountId, m);
      if (event) out.push({ platform, accountExternalId: accountId, event });
    }
    for (const change of entry.changes ?? []) {
      const v = change.value;
      if (!v) continue;
      let event: SocialEvent | null = null;
      if (platform === 'facebook' && change.field === 'feed') {
        event = parsePageComment(accountId, v);
      } else if (platform === 'instagram' && change.field === 'comments') {
        event = parseInstagramComment(accountId, v, entry.time);
      }
      if (event) out.push({ platform, accountExternalId: accountId, event });
    }
  }
  return out;
}

// ---- enrichment (new threads only) ---------------------------

/** Look up what the webhook doesn't carry: who wrote, or which post. */
export async function enrichMetaThread(
  platform: 'facebook' | 'instagram',
  token: string,
  ev: SocialEvent,
): Promise<SocialThreadDetails> {
  if (ev.kind === 'dm') {
    if (platform === 'facebook') {
      const p = await graph<{ name?: string; profile_pic?: string }>(
        `/${ev.threadExternalId}`,
        token,
        { params: { fields: 'name,profile_pic' } },
      );
      return { participantName: p.name, participantAvatar: p.profile_pic };
    }
    const p = await graph<{ name?: string; username?: string; profile_pic?: string }>(
      `/${ev.threadExternalId}`,
      token,
      { params: { fields: 'name,username,profile_pic' } },
    );
    return {
      participantName: p.name || (p.username ? `@${p.username}` : null),
      participantUsername: p.username,
      participantAvatar: p.profile_pic,
    };
  }
  if (!ev.postId) return {};
  if (platform === 'facebook') {
    const p = await graph<{ message?: string; permalink_url?: string }>(
      `/${ev.postId}`,
      token,
      { params: { fields: 'message,permalink_url' } },
    );
    return { postTitle: p.message?.slice(0, 200), postUrl: p.permalink_url };
  }
  const p = await graph<{ caption?: string; permalink?: string }>(
    `/${ev.postId}`,
    token,
    { params: { fields: 'caption,permalink' } },
  );
  return { postTitle: p.caption?.slice(0, 200), postUrl: p.permalink };
}

// ---- replying ------------------------------------------------

/** Send a reply; returns the id Meta gave the new message/comment. */
export async function sendMetaReply(
  account: Pick<SocialAccountRow, 'platform' | 'external_id' | 'metadata'>,
  token: string,
  thread: Pick<SocialThreadRow, 'kind' | 'external_id'>,
  text: string,
): Promise<string | null> {
  if (thread.kind === 'dm') {
    // Instagram DMs go out through the linked Facebook page.
    const pageId =
      account.platform === 'instagram'
        ? (str(account.metadata?.page_id) ?? 'me')
        : account.external_id;
    const res = await graph<{ message_id?: string }>(`/${pageId}/messages`, token, {
      method: 'POST',
      body: {
        recipient: { id: thread.external_id },
        messaging_type: 'RESPONSE',
        message: { text },
      },
    });
    return res.message_id ?? null;
  }
  const edge = account.platform === 'instagram' ? 'replies' : 'comments';
  const res = await graph<{ id?: string }>(`/${thread.external_id}/${edge}`, token, {
    method: 'POST',
    body: { message: text },
  });
  return res.id ?? null;
}
