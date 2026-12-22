import { describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { ingestSocialEvent, type SocialEvent } from './store';

type Row = Record<string, unknown>;

/** Just enough of the Supabase query builder for ingestSocialEvent. */
function fakeDb() {
  const tables: Record<string, Row[]> = { social_threads: [], social_messages: [] };
  let seq = 0;
  const from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let payload: Row = {};
    const match = () =>
      tables[table].filter((r) => filters.every(([k, v]) => r[k] === v));
    const run = () => {
      if (op === 'insert') {
        const row: Row = {
          id: `${table}-${++seq}`,
          unread_count: 0,
          status: 'open',
          last_direction: null,
          ...payload,
        };
        tables[table].push(row);
        return { data: row, error: null };
      }
      if (op === 'update') {
        for (const r of match()) Object.assign(r, payload);
        return { data: null, error: null };
      }
      return { data: match()[0] ?? null, error: null };
    };
    const b = {
      select: () => b,
      eq: (k: string, v: unknown) => {
        filters.push([k, v]);
        return b;
      },
      insert: (p: Row) => {
        op = 'insert';
        payload = p;
        return b;
      },
      update: (p: Row) => {
        op = 'update';
        payload = p;
        return b;
      },
      maybeSingle: async () => run(),
      single: async () => run(),
      then: (resolve: (v: unknown) => void) => resolve(run()),
    };
    return b;
  };
  return { db: { from } as unknown as SupabaseClient, tables };
}

const ACCOUNT = { id: 'acc', account_id: 'tenant', platform: 'facebook' as const };

const inbound = (over: Partial<SocialEvent> = {}): SocialEvent => ({
  kind: 'dm',
  threadExternalId: 'psid-1',
  messageExternalId: 'm1',
  direction: 'inbound',
  authorId: 'psid-1',
  text: 'Hola',
  createdAt: '2026-12-22T10:00:00.000Z',
  ...over,
});

describe('ingestSocialEvent', () => {
  it('creates the thread, stores the message and counts it unread', async () => {
    const { db, tables } = fakeDb();
    const r = await ingestSocialEvent(db, ACCOUNT, inbound(), {
      enrich: async () => ({ participantName: 'Ana' }),
    });
    expect(r.inserted).toBe(true);
    expect(tables.social_threads).toHaveLength(1);
    expect(tables.social_threads[0]).toMatchObject({
      participant_name: 'Ana',
      unread_count: 1,
      last_message_text: 'Hola',
      last_direction: 'inbound',
    });
    expect(tables.social_messages[0]).toMatchObject({ status: 'received', body: 'Hola' });
  });

  it('is idempotent: a redelivered event changes nothing', async () => {
    const { db, tables } = fakeDb();
    await ingestSocialEvent(db, ACCOUNT, inbound());
    const again = await ingestSocialEvent(db, ACCOUNT, inbound());
    expect(again.inserted).toBe(false);
    expect(tables.social_messages).toHaveLength(1);
    expect(tables.social_threads[0].unread_count).toBe(1);
  });

  it('an outbound message clears unread; a new inbound reopens a done thread', async () => {
    const { db, tables } = fakeDb();
    await ingestSocialEvent(db, ACCOUNT, inbound());
    await ingestSocialEvent(
      db,
      ACCOUNT,
      inbound({
        messageExternalId: 'm2',
        direction: 'outbound',
        text: 'Con gusto',
        createdAt: '2026-12-22T10:05:00.000Z',
      }),
    );
    const thread = tables.social_threads[0];
    expect(thread).toMatchObject({ unread_count: 0, last_direction: 'outbound' });

    thread.status = 'done';
    await ingestSocialEvent(
      db,
      ACCOUNT,
      inbound({ messageExternalId: 'm3', text: 'Otra duda', createdAt: '2026-12-22T11:00:00.000Z' }),
    );
    expect(thread).toMatchObject({ status: 'open', unread_count: 1, last_message_text: 'Otra duda' });
  });

  it('silent backfill stores history without unread, and old messages keep the summary', async () => {
    const { db, tables } = fakeDb();
    await ingestSocialEvent(db, ACCOUNT, inbound({ text: 'nuevo' }), { silent: true });
    await ingestSocialEvent(
      db,
      ACCOUNT,
      inbound({ messageExternalId: 'm0', text: 'viejo', createdAt: '2026-12-01T10:00:00.000Z' }),
      { silent: true },
    );
    expect(tables.social_messages).toHaveLength(2);
    expect(tables.social_threads[0]).toMatchObject({
      unread_count: 0,
      last_message_text: 'nuevo',
    });
  });

  it('survives a failing enrich and falls back to the comment author', async () => {
    const { db, tables } = fakeDb();
    await ingestSocialEvent(
      db,
      ACCOUNT,
      inbound({ kind: 'comment', threadExternalId: 'c1', authorName: 'Luis' }),
      {
        enrich: async () => {
          throw new Error('graph down');
        },
      },
    );
    expect(tables.social_threads[0]).toMatchObject({ kind: 'comment', participant_name: 'Luis' });
  });
});
