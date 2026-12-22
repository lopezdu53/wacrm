// ============================================================
// Read-only tools — always registered.
//
// whoami + list/read of contacts, conversations, messages, and
// broadcast status. None of these change state, so they're safe to
// expose unconditionally. Each carries readOnlyHint so clients can
// surface them without a confirmation prompt.
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WacrmClient } from '../client.js';
import type { Config } from '../config.js';
import { handle, jsonResult, withOdooLink } from './shared.js';

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;

export function registerReadTools(server: McpServer, client: WacrmClient, config: Config): void {
  server.registerTool(
    'whoami',
    {
      title: 'Who am I',
      description:
        'Verify the API key and show which wacrm account it is bound to and what scopes it carries. Call this first to discover what actions are possible.',
      inputSchema: {},
      annotations: { ...READ_ONLY, title: 'Who am I' },
    },
    handle(async () => jsonResult(await client.me())),
  );

  server.registerTool(
    'list_contacts',
    {
      title: 'List contacts',
      description:
        'List contacts in the CRM, newest first. Optionally filter by a free-text search (matches name or phone) or by a tag id. Results are paginated: pass the returned next_cursor to fetch the next page.',
      inputSchema: {
        search: z.string().optional().describe('Free-text search over name or phone number.'),
        tag: z.string().optional().describe('Tag id to filter by.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Page size, 1–100 (default 50).'),
        cursor: z.string().optional().describe('Opaque pagination cursor from a previous response.'),
      },
      annotations: { ...READ_ONLY, title: 'List contacts' },
    },
    handle(async (args) => jsonResult(await client.listContacts(args))),
  );

  server.registerTool(
    'get_contact',
    {
      title: 'Get contact',
      description: 'Read a single contact by its id.',
      inputSchema: {
        id: z.string().describe('Contact id.'),
      },
      annotations: { ...READ_ONLY, title: 'Get contact' },
    },
    handle(async ({ id }) => jsonResult(await client.getContact(id))),
  );

  server.registerTool(
    'list_whatsapp_numbers',
    {
      title: 'List WhatsApp numbers',
      description:
        'List the WhatsApp numbers (lines) connected to this account: id, label (the name shown in the inbox number selector), provider (meta / evolution), connection status, and whether the number needs an approved template after 24 hours (Meta only — Evolution numbers can always send free text). Every conversation belongs to exactly one of these numbers. Call this before sending when the account has more than one number, to choose which one a message leaves from.',
      inputSchema: {},
      annotations: { ...READ_ONLY, title: 'List WhatsApp numbers' },
    },
    handle(async () => jsonResult(await client.listWhatsAppNumbers())),
  );

  server.registerTool(
    'list_social_accounts',
    {
      title: 'List social accounts',
      description:
        'List the social-network accounts connected to the CRM: Facebook pages, Instagram accounts, YouTube channels and TikTok accounts, with their connection status. Call this first to know which networks can be read and answered.',
      inputSchema: {},
      annotations: { ...READ_ONLY, title: 'List social accounts' },
    },
    handle(async () => jsonResult(await client.listSocialAccounts())),
  );

  server.registerTool(
    'list_social_threads',
    {
      title: 'List social messages and comments',
      description:
        'List threads of the social inbox, most recently active first. A thread is either a direct-message conversation (kind "dm": Facebook Messenger, Instagram, TikTok) or a public comment with its replies (kind "comment": Facebook, Instagram, YouTube, TikTok — it carries the `post` it was written on). Each thread reports the network, the connected account, the person, the last message, `last_direction` ("inbound" = the customer spoke last and is waiting) and `unread_count`. Filter with unread=true to see what still needs an answer. This is separate from WhatsApp: WhatsApp chats are in list_conversations.',
      inputSchema: {
        platform: z
          .enum(['facebook', 'instagram', 'youtube', 'tiktok'])
          .optional()
          .describe('Only this network.'),
        kind: z
          .enum(['dm', 'comment'])
          .optional()
          .describe('"dm" for direct messages, "comment" for public comments.'),
        status: z.enum(['open', 'done']).optional().describe('Thread status.'),
        unread: z.boolean().optional().describe('Only threads with unread inbound messages.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size, 1–100 (default 50).'),
        cursor: z.string().optional().describe('Opaque pagination cursor.'),
      },
      annotations: { ...READ_ONLY, title: 'List social messages and comments' },
    },
    handle(async (args) => jsonResult(await client.listSocialThreads(args))),
  );

  server.registerTool(
    'get_social_thread',
    {
      title: 'Read social thread',
      description:
        'Read one social thread with its messages, oldest first: the full direct-message conversation, or the comment and every reply under it. `direction` "inbound" is the customer, "outbound" is the business. Read this before replying.',
      inputSchema: {
        id: z.string().describe('Thread id (from list_social_threads).'),
      },
      annotations: { ...READ_ONLY, title: 'Read social thread' },
    },
    handle(async ({ id }) => jsonResult(await client.getSocialThread(id))),
  );

  server.registerTool(
    'list_conversations',
    {
      title: 'List conversations',
      description:
        'List conversations, newest first. Each one reports `inbox` — which tray it sits in: "inbox" (Bandeja de entrada) or "opportunities" (Oportunidades, the high-attention tray) — and `whatsapp_number`, the connected number the chat belongs to. Optionally filter by status (open / pending / closed), contact id, tray, or number. The same contact can have one conversation per number. Paginated.',
      inputSchema: {
        status: z.enum(['open', 'pending', 'closed']).optional().describe('Conversation status filter.'),
        contact_id: z.string().optional().describe('Only conversations for this contact.'),
        inbox: z
          .enum(['inbox', 'opportunities'])
          .optional()
          .describe('Only conversations in this tray: "inbox" (Bandeja de entrada) or "opportunities" (Oportunidades).'),
        whatsapp_number: z
          .string()
          .optional()
          .describe('Only conversations on this connected number — its id or label from list_whatsapp_numbers.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size, 1–100 (default 50).'),
        cursor: z.string().optional().describe('Opaque pagination cursor.'),
      },
      annotations: { ...READ_ONLY, title: 'List conversations' },
    },
    handle(async (args) => jsonResult(await client.listConversations(args))),
  );

  server.registerTool(
    'get_conversation',
    {
      title: 'Get conversation',
      description:
        'Read a single conversation by id, including its contact and tags, the tray it sits in (`inbox`: "inbox" or "opportunities") and the connected number it belongs to (`whatsapp_number`).',
      inputSchema: {
        id: z.string().describe('Conversation id.'),
      },
      annotations: { ...READ_ONLY, title: 'Get conversation' },
    },
    handle(async ({ id }) => jsonResult(await client.getConversation(id))),
  );

  server.registerTool(
    'list_messages',
    {
      title: 'List messages',
      description:
        'List the messages in a conversation, newest first. Each message includes its direction (inbound/outbound), delivery status, and content. A message whose content_type is image / audio / document / video carries an attachment: call get_message_media with its id to see the photo, read the PDF, or get the transcription of the voice note — do not guess what an attachment says. Paginated.',
      inputSchema: {
        conversation_id: z.string().describe('The conversation to read messages from.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size, 1–100 (default 50).'),
        cursor: z.string().optional().describe('Opaque pagination cursor.'),
      },
      annotations: { ...READ_ONLY, title: 'List messages' },
    },
    handle(async ({ conversation_id, limit, cursor }) =>
      jsonResult(await client.listConversationMessages(conversation_id, { limit, cursor })),
    ),
  );

  server.registerTool(
    'get_message_media',
    {
      title: 'Open a message attachment',
      description:
        'Open the attachment of one chat message (photo, voice note, PDF, document). Returns: `url` — a public https link to the file; for a photo, the image itself so you can look at it; for a voice note or audio, `text` with its transcription; for a PDF, `text` with its contents. If something could not be read, `note` says why in plain words — relay it instead of inventing the content. To put a chat photo on an Odoo product or quotation (or hand the file to any other tool), pass `url` to that tool\'s URL parameter; never retype or reconstruct an image as base64 yourself — that produces a corrupt (grey) image.',
      inputSchema: {
        message_id: z.string().describe('Id of the message that carries the attachment (from list_messages).'),
      },
      annotations: { ...READ_ONLY, title: 'Open a message attachment' },
    },
    handle(async ({ message_id }) => {
      const { data } = await client.getMessageMedia(message_id);
      const { image_base64, ...info } = data;
      const result = jsonResult(info);
      if (typeof image_base64 === 'string' && image_base64) {
        result.content.push({
          type: 'image',
          data: image_base64,
          mimeType: typeof info.mime_type === 'string' ? info.mime_type : 'image/jpeg',
        });
      }
      return result;
    }),
  );

  server.registerTool(
    'get_broadcast',
    {
      title: 'Get broadcast status',
      description:
        'Read a broadcast campaign by id — its status and delivered / read / rejected counts. Use this to poll progress after launching one.',
      inputSchema: {
        id: z.string().describe('Broadcast id.'),
      },
      annotations: { ...READ_ONLY, title: 'Get broadcast status' },
    },
    handle(async ({ id }) => jsonResult(await client.getBroadcast(id))),
  );

  server.registerTool(
    'list_pipelines',
    {
      title: 'List pipelines',
      description:
        'List the CRM pipelines and their ordered stages (id, name, position). Call this first to find the stage id for a stage name (e.g. "Cotizado") before filtering list_deals by it — not paginated, an account only has a handful.',
      inputSchema: {},
      annotations: { ...READ_ONLY, title: 'List pipelines' },
    },
    handle(async () => jsonResult(await client.listPipelines())),
  );

  server.registerTool(
    'list_deals',
    {
      title: 'List deals',
      description:
        'List deals (opportunities), newest first. Filter by pipeline id, stage id, status (open/won/lost), and/or updated_since (ISO-8601 — only deals changed at/after that time). Use list_pipelines first to resolve a stage name to its id. Each deal includes its AI summary of what the customer is looking for and, if configured, a direct link to open the matching opportunity in Odoo. Paginated — when counting "how many," page through next_cursor until it comes back null rather than assuming one page is everything.',
      inputSchema: {
        pipeline: z.string().optional().describe('Only deals in this pipeline id.'),
        stage: z.string().optional().describe('Only deals in this stage id.'),
        status: z.string().optional().describe('Deal status, e.g. open / won / lost.'),
        updated_since: z
          .string()
          .optional()
          .describe('ISO-8601 timestamp — only deals changed at/after this time.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size, 1–100 (default 50).'),
        cursor: z.string().optional().describe('Opaque pagination cursor.'),
      },
      annotations: { ...READ_ONLY, title: 'List deals' },
    },
    handle(async (args) => {
      const result = await client.listDeals(args);
      return jsonResult({
        ...result,
        data: (result.data as unknown[]).map((d) => withOdooLink(d, config.odooBaseUrl)),
      });
    }),
  );

  server.registerTool(
    'get_deal',
    {
      title: 'Get deal',
      description:
        'Read a single deal (opportunity) by id, including its contact, pipeline/stage, AI summary, and, if configured, a direct link to open it in Odoo.',
      inputSchema: {
        id: z.string().describe('Deal id.'),
      },
      annotations: { ...READ_ONLY, title: 'Get deal' },
    },
    handle(async ({ id }) => {
      const result = await client.getDeal(id);
      return jsonResult(withOdooLink(result.data, config.odooBaseUrl));
    }),
  );
}
