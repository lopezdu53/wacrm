// ============================================================
// Social inbox — YouTube comments.
//
// YouTube has no direct-message API (the feature no longer exists),
// so this network is comments only. There is no webhook for comments
// either: they are read by polling the YouTube Data API v3.
//
//   connect  Google OAuth (scope youtube.force-ssl), refresh token kept
//   read     commentThreads.list?allThreadsRelatedToChannelId=…
//   reply    comments.insert with parentId
//
// Quota (10,000 units/day by default): a sync costs 1–3 units, a
// reply 50.
// ============================================================

import { SocialApiError } from './meta';
import type { SocialEvent } from './store';

const API = 'https://www.googleapis.com/youtube/v3';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';

export function youtubeConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function youtubeAuthUrl(redirectUri: string, state: string): string {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID ?? '');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', YOUTUBE_SCOPE);
  // offline + consent → Google returns a refresh token every time.
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return url.toString();
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string;
}

async function tokenRequest(params: Record<string, string>): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID ?? '',
      client_secret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      ...params,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  } | null;
  if (!res.ok || !json?.access_token) {
    throw new SocialApiError(
      json?.error_description ?? json?.error ?? `Google respondió ${res.status}`,
      json?.error,
      json?.error === 'invalid_grant',
    );
  }
  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? null,
    expiresAt: new Date(Date.now() + (json.expires_in ?? 3600) * 1000).toISOString(),
  };
}

export const exchangeYouTubeCode = (code: string, redirectUri: string) =>
  tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });

export const refreshYouTubeToken = (refreshToken: string) =>
  tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });

async function yt<T>(
  path: string,
  token: string,
  params: Record<string, string | number>,
  body?: unknown,
): Promise<T> {
  const url = new URL(`${API}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = (await res.json().catch(() => null)) as
    | (T & { error?: { message?: string; code?: number } })
    | null;
  if (!res.ok || !json || json.error) {
    throw new SocialApiError(
      json?.error?.message ?? `YouTube respondió ${res.status}`,
      json?.error?.code ?? res.status,
      res.status === 401,
    );
  }
  return json;
}

export interface YouTubeChannel {
  id: string;
  title: string;
  handle: string | null;
  avatarUrl: string | null;
}

export async function fetchMyChannel(token: string): Promise<YouTubeChannel | null> {
  const res = await yt<{
    items?: Array<{
      id: string;
      snippet?: {
        title?: string;
        customUrl?: string;
        thumbnails?: { default?: { url?: string } };
      };
    }>;
  }>('/channels', token, { part: 'snippet', mine: 'true' });
  const c = res.items?.[0];
  if (!c) return null;
  return {
    id: c.id,
    title: c.snippet?.title ?? 'YouTube',
    handle: c.snippet?.customUrl ?? null,
    avatarUrl: c.snippet?.thumbnails?.default?.url ?? null,
  };
}

interface CommentSnippet {
  textOriginal?: string;
  textDisplay?: string;
  authorDisplayName?: string;
  authorProfileImageUrl?: string;
  authorChannelId?: { value?: string };
  publishedAt?: string;
  videoId?: string;
  parentId?: string;
}
interface Comment {
  id: string;
  snippet?: CommentSnippet;
}
export interface CommentThread {
  id: string;
  snippet?: { videoId?: string; topLevelComment?: Comment };
  replies?: { comments?: Comment[] };
}

function commentEvent(
  channelId: string,
  threadId: string,
  videoId: string | null,
  c: Comment,
  topLevel: boolean,
  videoTitles: Map<string, string>,
): SocialEvent {
  const s = c.snippet ?? {};
  const authorId = s.authorChannelId?.value ?? null;
  const outbound = authorId === channelId;
  return {
    kind: 'comment',
    threadExternalId: threadId,
    messageExternalId: c.id,
    direction: outbound ? 'outbound' : 'inbound',
    authorId,
    authorName: s.authorDisplayName ?? null,
    text: s.textOriginal ?? s.textDisplay ?? null,
    createdAt: s.publishedAt ?? null,
    postId: videoId,
    postTitle: videoId ? (videoTitles.get(videoId) ?? null) : null,
    postUrl: videoId
      ? `https://www.youtube.com/watch?v=${videoId}&lc=${threadId}`
      : null,
    ...(topLevel && !outbound
      ? {
          participantId: authorId,
          participantName: s.authorDisplayName ?? null,
          participantAvatar: s.authorProfileImageUrl ?? null,
        }
      : {}),
  };
}

/** Comment threads → events, top-level comment first, then replies by date. */
export function mapCommentThreads(
  channelId: string,
  threads: CommentThread[],
  videoTitles: Map<string, string> = new Map(),
): SocialEvent[] {
  const out: SocialEvent[] = [];
  for (const t of threads) {
    const top = t.snippet?.topLevelComment;
    if (!top) continue;
    const videoId = t.snippet?.videoId ?? top.snippet?.videoId ?? null;
    out.push(commentEvent(channelId, t.id, videoId, top, true, videoTitles));
    const replies = [...(t.replies?.comments ?? [])].sort((a, b) =>
      (a.snippet?.publishedAt ?? '').localeCompare(b.snippet?.publishedAt ?? ''),
    );
    for (const r of replies) {
      out.push(commentEvent(channelId, t.id, videoId, r, false, videoTitles));
    }
  }
  return out;
}

async function fetchVideoTitles(token: string, ids: string[]): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.length === 0) return titles;
  try {
    const res = await yt<{ items?: Array<{ id: string; snippet?: { title?: string } }> }>(
      '/videos',
      token,
      { part: 'snippet', id: ids.slice(0, 50).join(','), maxResults: 50 },
    );
    for (const v of res.items ?? []) {
      if (v.snippet?.title) titles.set(v.id, v.snippet.title);
    }
  } catch {
    // Titles are a nicety; comments still sync without them.
  }
  return titles;
}

/**
 * Latest comments across the whole channel, plus fresh replies on the
 * threads we are still talking in (`watchThreadIds`) — the channel
 * listing is ordered by top-level comment date, so a new reply on an
 * older thread would otherwise be missed.
 */
export async function fetchYouTubeEvents(
  token: string,
  channelId: string,
  watchThreadIds: string[] = [],
): Promise<SocialEvent[]> {
  const res = await yt<{ items?: CommentThread[] }>('/commentThreads', token, {
    part: 'snippet,replies',
    allThreadsRelatedToChannelId: channelId,
    order: 'time',
    maxResults: 50,
    textFormat: 'plainText',
  });
  const threads = res.items ?? [];
  const videoIds = [
    ...new Set(threads.map((t) => t.snippet?.videoId).filter((v): v is string => !!v)),
  ];
  const events = mapCommentThreads(
    channelId,
    threads,
    await fetchVideoTitles(token, videoIds),
  );

  const listed = new Set(threads.map((t) => t.id));
  for (const threadId of watchThreadIds.filter((id) => !listed.has(id)).slice(0, 15)) {
    try {
      const r = await yt<{ items?: Comment[] }>('/comments', token, {
        part: 'snippet',
        parentId: threadId,
        maxResults: 50,
        textFormat: 'plainText',
      });
      for (const c of (r.items ?? []).reverse()) {
        events.push(commentEvent(channelId, threadId, null, c, false, new Map()));
      }
    } catch {
      // A deleted thread 404s — skip it.
    }
  }
  return events;
}

/** Reply under a top-level comment; returns the new comment id. */
export async function sendYouTubeReply(
  token: string,
  threadExternalId: string,
  text: string,
): Promise<string | null> {
  const res = await yt<{ id?: string }>(
    '/comments',
    token,
    { part: 'snippet' },
    { snippet: { parentId: threadExternalId, textOriginal: text } },
  );
  return res.id ?? null;
}
