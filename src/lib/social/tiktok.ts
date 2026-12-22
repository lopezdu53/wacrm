// ============================================================
// Social inbox — TikTok (Business account).
//
// Uses the TikTok API for Business (business-api.tiktok.com):
//
//   DMs       Business Messaging API. Inbound by webhook
//             (POST /api/social/tiktok/webhook, events
//             im_receive_msg / im_send_msg); replies with
//             /business/message/send/.
//   comments  /business/video/list/ + /business/comment/list/ by
//             polling; replies with /business/comment/reply/create/.
//
// Both need a TikTok developer app approved for those scopes — the
// Business Messaging API is granted by TikTok per app and is not
// available for users in the EEA, Switzerland or the UK.
// ============================================================

import crypto from 'node:crypto';

import { SocialApiError } from './meta';
import type { OAuthTokens } from './youtube';
import type { SocialEvent } from './store';

const API = 'https://business-api.tiktok.com/open_api/v1.3';

export const TIKTOK_SCOPES = [
  'user.info.basic',
  'user.info.username',
  'user.info.profile',
  'user.account.type',
  'message.list.read',
  'message.list.send',
  'message.list.manage',
  'video.list',
  'comment.list',
  'comment.list.manage',
];

export function tiktokConfigured(): boolean {
  return Boolean(process.env.TIKTOK_APP_ID && process.env.TIKTOK_APP_SECRET);
}

export function tiktokAuthUrl(redirectUri: string, state: string): string {
  const url = new URL('https://www.tiktok.com/v2/auth/authorize');
  url.searchParams.set('client_key', process.env.TIKTOK_APP_ID ?? '');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', TIKTOK_SCOPES.join(','));
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  return url.toString();
}

interface Envelope<T> {
  code?: number;
  message?: string;
  data?: T;
}

async function tt<T>(
  path: string,
  opts: {
    token?: string;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
  },
): Promise<T> {
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    url.searchParams.set(k, String(v));
  }
  const res = await fetch(url, {
    method: opts.body !== undefined ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      ...(opts.token ? { 'Access-Token': opts.token } : {}),
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as Envelope<T> | null;
  if (!res.ok || !json || json.code !== 0) {
    // 40105 = access token invalid / expired.
    throw new SocialApiError(
      json?.message ?? `TikTok respondió ${res.status}`,
      json?.code ?? res.status,
      json?.code === 40105 || res.status === 401,
    );
  }
  return (json.data ?? {}) as T;
}

interface TokenData {
  open_id?: string;
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

function toTokens(d: TokenData): OAuthTokens & { businessId: string | null } {
  return {
    businessId: d.open_id ?? null,
    accessToken: d.access_token,
    refreshToken: d.refresh_token ?? null,
    expiresAt: new Date(Date.now() + (d.expires_in ?? 86_400) * 1000).toISOString(),
  };
}

export async function exchangeTikTokCode(code: string, redirectUri: string) {
  return toTokens(
    await tt<TokenData>('/tt_user/oauth2/token/', {
      body: {
        client_id: process.env.TIKTOK_APP_ID,
        client_secret: process.env.TIKTOK_APP_SECRET,
        grant_type: 'authorization_code',
        auth_code: code,
        redirect_uri: redirectUri,
      },
    }),
  );
}

export async function refreshTikTokToken(refreshToken: string) {
  return toTokens(
    await tt<TokenData>('/tt_user/oauth2/refresh_token/', {
      body: {
        client_id: process.env.TIKTOK_APP_ID,
        client_secret: process.env.TIKTOK_APP_SECRET,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      },
    }),
  );
}

export async function fetchTikTokProfile(token: string, businessId: string) {
  const d = await tt<{ username?: string; display_name?: string; profile_image?: string }>(
    '/business/get/',
    {
      token,
      query: {
        business_id: businessId,
        fields: JSON.stringify(['username', 'display_name', 'profile_image']),
      },
    },
  );
  return {
    username: d.username ?? null,
    name: d.display_name ?? d.username ?? 'TikTok',
    avatarUrl: d.profile_image ?? null,
  };
}

/** Point TikTok's direct-message webhook at this deployment. */
export async function registerTikTokWebhook(callbackUrl: string) {
  await tt('/business/webhook/update/', {
    body: {
      app_id: process.env.TIKTOK_APP_ID,
      secret: process.env.TIKTOK_APP_SECRET,
      event_type: 'DIRECT_MESSAGE',
      callback_url: callbackUrl,
    },
  });
}

// ---- webhook -------------------------------------------------

/**
 * `Tiktok-Signature: t=<unix>,s=<hex>` where s = HMAC-SHA256 of
 * `<t>.<raw body>` with the app secret. Stale timestamps are refused
 * so a captured request cannot be replayed later.
 */
export function verifyTikTokSignature(
  rawBody: string,
  header: string | null,
  secret: string | undefined,
  nowMs = Date.now(),
): boolean {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const s = parts.s;
  if (!Number.isFinite(t) || !s) return false;
  if (Math.abs(nowMs / 1000 - t) > 300) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${t}.${rawBody}`)
    .digest('hex');
  const a = Buffer.from(s);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

interface DmContent {
  conversation_id?: string;
  message_id?: string;
  type?: string;
  text?: { body?: string };
  share_post?: { embed_url?: string };
  timestamp?: number;
  from?: string;
  to?: string;
  from_user?: { id?: string };
  to_user?: { id?: string };
}

/** A direct-message webhook → the account it belongs to and the event. */
export function parseTikTokWebhook(
  body: unknown,
): { businessId: string; event: SocialEvent } | null {
  const b = (body ?? {}) as { event?: string; user_openid?: string; content?: unknown };
  if (b.event !== 'im_receive_msg' && b.event !== 'im_send_msg') return null;
  const businessId = b.user_openid;
  if (!businessId) return null;

  let c: DmContent;
  try {
    c = (typeof b.content === 'string' ? JSON.parse(b.content) : b.content) ?? {};
  } catch {
    return null;
  }
  if (!c.conversation_id || !c.message_id) return null;

  const inbound = c.to_user?.id === businessId;
  const type = c.type ?? 'text';
  const text = type === 'text' ? (c.text?.body ?? null) : null;
  return {
    businessId,
    event: {
      kind: 'dm',
      threadExternalId: c.conversation_id,
      messageExternalId: c.message_id,
      direction: inbound ? 'inbound' : 'outbound',
      authorId: c.from_user?.id ?? null,
      authorName: c.from ?? null,
      text,
      mediaUrl: type === 'share_post' ? (c.share_post?.embed_url ?? null) : null,
      mediaType: type === 'text' ? null : type,
      createdAt: c.timestamp ? new Date(c.timestamp).toISOString() : null,
      participantId: (inbound ? c.from_user?.id : c.to_user?.id) ?? null,
      participantName: (inbound ? c.from : c.to) ?? null,
      participantUsername: (inbound ? c.from : c.to) ?? null,
    },
  };
}

// ---- comments (polling) --------------------------------------

interface TikTokVideo {
  item_id?: string;
  caption?: string;
  share_url?: string;
}

export interface TikTokComment {
  comment_id?: string;
  video_id?: string;
  user_id?: string;
  username?: string;
  display_name?: string;
  profile_image?: string;
  text?: string;
  create_time?: number | string;
  owner?: boolean;
  parent_comment_id?: string;
  reply_list?: TikTokComment[];
}

export function mapTikTokComments(
  comments: TikTokComment[],
  video: { id: string; title: string | null; url: string | null },
): SocialEvent[] {
  const out: SocialEvent[] = [];
  const push = (c: TikTokComment, parentId: string | null) => {
    if (!c.comment_id) return;
    const outbound = c.owner === true;
    const name = c.display_name ?? c.username ?? null;
    const secs = Number(c.create_time);
    out.push({
      kind: 'comment',
      threadExternalId: parentId ?? c.comment_id,
      messageExternalId: c.comment_id,
      direction: outbound ? 'outbound' : 'inbound',
      authorId: c.user_id ?? null,
      authorName: name,
      text: c.text ?? null,
      createdAt:
        Number.isFinite(secs) && secs > 0 ? new Date(secs * 1000).toISOString() : null,
      postId: video.id,
      postTitle: video.title,
      postUrl: video.url,
      ...(!parentId && !outbound
        ? {
            participantId: c.user_id ?? null,
            participantName: name,
            participantUsername: c.username ?? null,
            participantAvatar: c.profile_image ?? null,
          }
        : {}),
    });
  };
  for (const c of comments) {
    const parent =
      c.parent_comment_id && c.parent_comment_id !== '0' ? c.parent_comment_id : null;
    push(c, parent);
    for (const r of c.reply_list ?? []) push(r, c.comment_id ?? null);
  }
  return out;
}

/** Comments on the account's most recent videos. */
export async function fetchTikTokCommentEvents(
  token: string,
  businessId: string,
): Promise<SocialEvent[]> {
  const list = await tt<{ videos?: TikTokVideo[] }>('/business/video/list/', {
    token,
    query: {
      business_id: businessId,
      fields: JSON.stringify(['item_id', 'caption', 'share_url']),
      max_count: 10,
    },
  });
  const events: SocialEvent[] = [];
  for (const v of list.videos ?? []) {
    if (!v.item_id) continue;
    const res = await tt<{ comments?: TikTokComment[] }>('/business/comment/list/', {
      token,
      query: {
        business_id: businessId,
        video_id: v.item_id,
        include_replies: true,
        sort_field: 'create_time',
        sort_order: 'desc',
        max_count: 30,
      },
    });
    events.push(
      ...mapTikTokComments(res.comments ?? [], {
        id: v.item_id,
        title: v.caption?.slice(0, 200) ?? null,
        url: v.share_url ?? null,
      }),
    );
  }
  return events;
}

// ---- replying ------------------------------------------------

export async function sendTikTokReply(
  token: string,
  businessId: string,
  thread: { kind: 'dm' | 'comment'; external_id: string; post_id: string | null },
  text: string,
): Promise<string | null> {
  if (thread.kind === 'dm') {
    const d = await tt<{ message?: { message_id?: string } }>('/business/message/send/', {
      token,
      body: {
        business_id: businessId,
        recipient_type: 'CONVERSATION',
        recipient: thread.external_id,
        message_type: 'TEXT',
        text: { body: text },
      },
    });
    return d.message?.message_id ?? null;
  }
  const d = await tt<{ comment_id?: string }>('/business/comment/reply/create/', {
    token,
    body: {
      business_id: businessId,
      video_id: thread.post_id,
      comment_id: thread.external_id,
      text,
    },
  });
  return d.comment_id ?? null;
}
