import { describe, expect, it } from 'vitest';

import {
  describeAttachment,
  isMessageOnChannel,
  mapStatus,
  planRows,
  resolveContactKey,
  type GhlMessage,
} from './ghl';

const CH = '573224579799';
const msg = (over: Partial<GhlMessage>): GhlMessage => ({
  id: 'g1',
  messageType: 'TYPE_WHATSAPP',
  direction: 'inbound',
  from: '+573107032409',
  to: '+57 322 4579799',
  dateAdded: '2026-12-09T16:35:34.807Z',
  body: 'hola',
  ...over,
});

describe('isMessageOnChannel', () => {
  it('keeps WhatsApp messages of the chosen number only', () => {
    expect(isMessageOnChannel(msg({}), CH)).toBe(true);
    expect(isMessageOnChannel(msg({ to: '+573001112233' }), CH)).toBe(false);
    expect(
      isMessageOnChannel(msg({ direction: 'outbound', from: '+57 322 4579799' }), CH),
    ).toBe(true);
    expect(isMessageOnChannel(msg({ messageType: 'TYPE_CUSTOM_SMS' }), CH)).toBe(false);
    expect(isMessageOnChannel(msg({ messageType: 'TYPE_SMS' }), '')).toBe(false);
  });

  it('keeps a row whose business side is a label, not a number', () => {
    expect(
      isMessageOnChannel(msg({ direction: 'outbound', from: 'Steel Group' }), CH),
    ).toBe(true);
  });
});

describe('describeAttachment', () => {
  it('reads kind and extension from the URL', () => {
    expect(describeAttachment('https://x.site/a/b/voz.OGG?x=1')).toMatchObject({
      ext: 'ogg',
      kind: 'audio',
    });
    expect(describeAttachment('https://x.site/a/ficha%20tecnica.pdf')).toEqual({
      fileName: 'ficha tecnica.pdf',
      ext: 'pdf',
      kind: 'document',
    });
    expect(describeAttachment('https://x.site/a/sin-extension').ext).toBe('bin');
  });
});

describe('mapStatus', () => {
  it('maps GHL delivery states', () => {
    expect(mapStatus(msg({}))).toBe('delivered');
    expect(mapStatus(msg({ direction: 'outbound', status: 'read' }))).toBe('read');
    expect(mapStatus(msg({ direction: 'outbound', status: 'undelivered' }))).toBe('failed');
    expect(mapStatus(msg({ direction: 'outbound', status: 'pending' }))).toBe('sent');
  });
});

describe('planRows', () => {
  it('uses the WhatsApp id when present, else the GHL id', () => {
    const rows = planRows([msg({ altId: 'wamid.A' }), msg({ id: 'g2' })], CH);
    expect(rows.map((r) => r.messageId)).toEqual(['wamid.A', 'ghl:g2']);
    expect(rows[0].senderType).toBe('customer');
  });

  it('splits several attachments into ordered rows, text on the first', () => {
    const rows = planRows(
      [
        msg({
          altId: 'wamid.B',
          direction: 'outbound',
          from: '+57 322 4579799',
          to: '+573107032409',
          attachments: ['https://x.site/1.jpg', 'https://x.site/2.pdf'],
        }),
      ],
      CH,
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.messageId)).toEqual(['wamid.B', 'wamid.B#1']);
    expect(rows.map((r) => r.text)).toEqual(['hola', null]);
    expect(rows[0].createdAt < rows[1].createdAt).toBe(true);
    expect(rows[0].senderType).toBe('agent');
  });

  it('drops empty, undated and off-channel messages', () => {
    expect(
      planRows(
        [
          msg({ body: '  ', attachments: [] }),
          msg({ dateAdded: null }),
          msg({ messageType: 'TYPE_CALL' }),
        ],
        CH,
      ),
    ).toEqual([]);
  });
});

describe('resolveContactKey', () => {
  it('prefers the phone number', () => {
    expect(resolveContactKey({ phone: '+57 310 703 2409' }, [])).toBe('573107032409');
    expect(resolveContactKey({ phone: null }, [msg({})])).toBe('573107032409');
  });

  it('falls back to the WhatsApp user id when no number is shared', () => {
    const id = 'CO.1234567890127833';
    const key = resolveContactKey({ phone: null }, [
      msg({ from: id }),
      msg({ direction: 'outbound', from: '+57 322 4579799', to: id }),
    ]);
    expect(key).toBe('user:co.1234567890127833');
  });

  it('is empty when nothing identifies the customer', () => {
    expect(resolveContactKey({ phone: null }, [msg({ from: '' })])).toBe('');
  });
});
