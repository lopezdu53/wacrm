import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { mapTikTokComments, parseTikTokWebhook, verifyTikTokSignature } from './tiktok';
import { mapCommentThreads } from './youtube';

describe('YouTube mapCommentThreads', () => {
  const CHANNEL = 'UCme';
  const events = mapCommentThreads(
    CHANNEL,
    [
      {
        id: 't1',
        snippet: {
          videoId: 'vid1',
          topLevelComment: {
            id: 't1',
            snippet: {
              textOriginal: '¿Cuánto cuesta la máquina?',
              authorDisplayName: 'Carlos',
              authorChannelId: { value: 'UCother' },
              publishedAt: '2026-12-20T10:00:00Z',
            },
          },
        },
        replies: {
          comments: [
            {
              id: 't1.b',
              snippet: {
                textOriginal: 'Gracias',
                authorDisplayName: 'Carlos',
                authorChannelId: { value: 'UCother' },
                publishedAt: '2026-12-20T12:00:00Z',
              },
            },
            {
              id: 't1.a',
              snippet: {
                textOriginal: 'Te escribimos al privado',
                authorDisplayName: 'Mi canal',
                authorChannelId: { value: CHANNEL },
                publishedAt: '2026-12-20T11:00:00Z',
              },
            },
          ],
        },
      },
    ],
    new Map([['vid1', 'Envasadora automática']]),
  );

  it('opens the thread on the top-level comment with the video attached', () => {
    expect(events[0]).toMatchObject({
      kind: 'comment',
      threadExternalId: 't1',
      messageExternalId: 't1',
      direction: 'inbound',
      participantName: 'Carlos',
      postTitle: 'Envasadora automática',
      postUrl: 'https://www.youtube.com/watch?v=vid1&lc=t1',
    });
  });

  it('orders replies by date and marks the channel own replies outbound', () => {
    expect(events.map((e) => e.messageExternalId)).toEqual(['t1', 't1.a', 't1.b']);
    expect(events[1].direction).toBe('outbound');
    expect(events[2].direction).toBe('inbound');
    expect(events.every((e) => e.threadExternalId === 't1')).toBe(true);
  });
});

describe('TikTok', () => {
  const BIZ = 'biz-1';
  const dm = (event: string, content: Record<string, unknown>) => ({
    event,
    user_openid: BIZ,
    content: JSON.stringify(content),
  });

  it('parses an incoming direct message', () => {
    const parsed = parseTikTokWebhook(
      dm('im_receive_msg', {
        conversation_id: 'conv1',
        message_id: 'msg1',
        type: 'text',
        text: { body: 'Hola' },
        timestamp: 1766400000000,
        from: 'cliente',
        to: 'mimarca',
        from_user: { id: 'u1' },
        to_user: { id: BIZ },
      }),
    );
    expect(parsed?.businessId).toBe(BIZ);
    expect(parsed?.event).toMatchObject({
      kind: 'dm',
      threadExternalId: 'conv1',
      messageExternalId: 'msg1',
      direction: 'inbound',
      text: 'Hola',
      participantName: 'cliente',
    });
  });

  it('parses a message sent from the TikTok app as outbound', () => {
    const parsed = parseTikTokWebhook(
      dm('im_send_msg', {
        conversation_id: 'conv1',
        message_id: 'msg2',
        type: 'image',
        image: { media_id: 'x' },
        timestamp: 1766400001000,
        from: 'mimarca',
        to: 'cliente',
        from_user: { id: BIZ },
        to_user: { id: 'u1' },
      }),
    );
    expect(parsed?.event).toMatchObject({
      direction: 'outbound',
      mediaType: 'image',
      text: null,
      participantName: 'cliente',
    });
  });

  it('ignores read receipts and malformed content', () => {
    expect(parseTikTokWebhook(dm('im_mark_read_msg', { conversation_id: 'c' }))).toBeNull();
    expect(
      parseTikTokWebhook({ event: 'im_receive_msg', user_openid: BIZ, content: '{bad' }),
    ).toBeNull();
  });

  it('verifies the webhook signature and refuses stale or forged ones', () => {
    const secret = 's3cret';
    const body = '{"event":"im_receive_msg"}';
    const now = 1766400000000;
    const t = Math.floor(now / 1000);
    const s = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    expect(verifyTikTokSignature(body, `t=${t},s=${s}`, secret, now)).toBe(true);
    expect(verifyTikTokSignature(body + ' ', `t=${t},s=${s}`, secret, now)).toBe(false);
    expect(verifyTikTokSignature(body, `t=${t},s=${s}`, 'other', now)).toBe(false);
    expect(verifyTikTokSignature(body, `t=${t},s=${s}`, secret, now + 3600_000)).toBe(false);
    expect(verifyTikTokSignature(body, null, secret, now)).toBe(false);
    expect(verifyTikTokSignature(body, `t=${t},s=${s}`, undefined, now)).toBe(false);
  });

  it('maps comments and their replies into threads', () => {
    const events = mapTikTokComments(
      [
        {
          comment_id: 'c1',
          user_id: 'u1',
          username: 'cliente',
          text: '¿Precio?',
          create_time: 1766400000,
          reply_list: [
            { comment_id: 'c2', text: 'Te escribimos', owner: true, create_time: 1766400100 },
          ],
        },
      ],
      { id: 'v1', title: 'Video', url: 'https://tiktok.com/v1' },
    );
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      threadExternalId: 'c1',
      direction: 'inbound',
      participantUsername: 'cliente',
      postId: 'v1',
    });
    expect(events[1]).toMatchObject({ threadExternalId: 'c1', direction: 'outbound' });
  });
});
