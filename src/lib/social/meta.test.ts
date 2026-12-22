import { describe, expect, it } from 'vitest';

import { parseMetaWebhook } from './meta';

const PAGE = '1001';
const IG = '2002';

describe('parseMetaWebhook', () => {
  it('reads a Messenger message from a customer', () => {
    const [e] = parseMetaWebhook({
      object: 'page',
      entry: [
        {
          id: PAGE,
          messaging: [
            {
              sender: { id: 'psid-1' },
              recipient: { id: PAGE },
              timestamp: 1766400000000,
              message: { mid: 'm_1', text: 'Hola, ¿precio?' },
            },
          ],
        },
      ],
    });
    expect(e.platform).toBe('facebook');
    expect(e.accountExternalId).toBe(PAGE);
    expect(e.event).toMatchObject({
      kind: 'dm',
      threadExternalId: 'psid-1',
      messageExternalId: 'm_1',
      direction: 'inbound',
      text: 'Hola, ¿precio?',
      createdAt: new Date(1766400000000).toISOString(),
    });
  });

  it('files an echo (answer sent from the page) under the customer thread', () => {
    const [e] = parseMetaWebhook({
      object: 'page',
      entry: [
        {
          id: PAGE,
          messaging: [
            {
              sender: { id: PAGE },
              recipient: { id: 'psid-1' },
              timestamp: 1766400001000,
              message: { mid: 'm_2', text: 'Claro', is_echo: true },
            },
          ],
        },
      ],
    });
    expect(e.event.direction).toBe('outbound');
    expect(e.event.threadExternalId).toBe('psid-1');
  });

  it('keeps an attachment-only message and skips receipts', () => {
    const events = parseMetaWebhook({
      object: 'instagram',
      entry: [
        {
          id: IG,
          messaging: [
            {
              sender: { id: 'igsid-9' },
              recipient: { id: IG },
              timestamp: 1766400000000,
              message: {
                mid: 'ig_1',
                attachments: [{ type: 'image', payload: { url: 'https://cdn/x.jpg' } }],
              },
            },
            { sender: { id: 'igsid-9' }, recipient: { id: IG }, timestamp: 1 },
          ],
        },
      ],
    });
    expect(events).toHaveLength(1);
    expect(events[0].platform).toBe('instagram');
    expect(events[0].event).toMatchObject({
      mediaUrl: 'https://cdn/x.jpg',
      mediaType: 'image',
      text: null,
    });
  });

  it('threads page comments: top-level opens a thread, replies join it', () => {
    const comment = (value: Record<string, unknown>) => ({
      object: 'page',
      entry: [{ id: PAGE, changes: [{ field: 'feed', value }] }],
    });
    const [top] = parseMetaWebhook(
      comment({
        item: 'comment',
        verb: 'add',
        comment_id: 'c1',
        post_id: 'p1',
        parent_id: 'p1',
        from: { id: 'u1', name: 'Ana' },
        message: '¿Hacen envíos?',
        created_time: 1766400000,
      }),
    );
    expect(top.event).toMatchObject({
      kind: 'comment',
      threadExternalId: 'c1',
      messageExternalId: 'c1',
      direction: 'inbound',
      participantName: 'Ana',
      postId: 'p1',
      createdAt: new Date(1766400000 * 1000).toISOString(),
    });

    const [reply] = parseMetaWebhook(
      comment({
        item: 'comment',
        verb: 'add',
        comment_id: 'c2',
        post_id: 'p1',
        parent_id: 'c1',
        from: { id: PAGE, name: 'Mi página' },
        message: 'Sí, a todo el país',
      }),
    );
    expect(reply.event.threadExternalId).toBe('c1');
    expect(reply.event.direction).toBe('outbound');
    expect(reply.event.participantName).toBeUndefined();
  });

  it('ignores likes, edits, removals and new posts on the feed', () => {
    const feed = (value: Record<string, unknown>) =>
      parseMetaWebhook({
        object: 'page',
        entry: [{ id: PAGE, changes: [{ field: 'feed', value }] }],
      });
    expect(feed({ item: 'reaction', verb: 'add' })).toEqual([]);
    expect(feed({ item: 'comment', verb: 'remove', comment_id: 'c1' })).toEqual([]);
    expect(feed({ item: 'comment', verb: 'edited', comment_id: 'c1' })).toEqual([]);
    expect(feed({ item: 'status', verb: 'add', post_id: 'p9' })).toEqual([]);
  });

  it('reads Instagram comments and replies', () => {
    const ig = (value: Record<string, unknown>) =>
      parseMetaWebhook({
        object: 'instagram',
        entry: [{ id: IG, time: 1766400000, changes: [{ field: 'comments', value }] }],
      });
    const [top] = ig({
      id: 'ic1',
      text: 'Info por favor',
      from: { id: 'u7', username: 'cliente' },
      media: { id: 'media1' },
    });
    expect(top.event).toMatchObject({
      kind: 'comment',
      threadExternalId: 'ic1',
      direction: 'inbound',
      participantUsername: 'cliente',
      authorName: '@cliente',
      postId: 'media1',
    });
    const [own] = ig({
      id: 'ic2',
      parent_id: 'ic1',
      text: 'Te escribimos',
      from: { id: IG, username: 'mimarca' },
      media: { id: 'media1' },
    });
    expect(own.event.threadExternalId).toBe('ic1');
    expect(own.event.direction).toBe('outbound');
  });

  it('returns nothing for other webhook objects', () => {
    expect(parseMetaWebhook({ object: 'whatsapp_business_account', entry: [] })).toEqual([]);
    expect(parseMetaWebhook(null)).toEqual([]);
  });
});
