// ============================================================
// Write tools — registered only when WACRM_ENABLE_WRITES is set.
//
// These change data or send a WhatsApp message. They are gated so a
// read-only deployment never exposes them to the model at all. (The
// API key's scopes are still enforced server-side; a call without the
// right scope returns a clean `forbidden` error.)
// ============================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { WacrmClient } from '../client.js';
import { handle, jsonResult } from './shared.js';

const templateSchema = z
  .object({
    name: z.string().describe('Meta-approved template name.'),
    language: z.string().describe('Template language code, e.g. "en_US".'),
    params: z
      .array(z.string())
      .optional()
      .describe('Positional body variables, in order.'),
  })
  .describe('Template payload — required when type is "template".');

export function registerWriteTools(server: McpServer, client: WacrmClient): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send WhatsApp message',
      description:
        'Send a WhatsApp message. Two ways to address it: (1) `conversation_id` — reply inside an existing chat; it always leaves from the number that chat belongs to, which is the safe choice when answering a customer. (2) `to` (phone in E.164, e.g. +14155550123) plus `from` — the connected number to send from (id or label from list_whatsapp_numbers); the contact and the conversation on that number are found-or-created. When the account has more than one number, never send with `to` alone: pass `from` or `conversation_id`, otherwise the message leaves from a default number the customer may not know. Use type "text" for a free-form message — on Evolution numbers always allowed; on Meta numbers only inside the 24-hour customer-service window, after which "template" is required. Media types (image/video/document/audio) require a media_url. The result reports which number sent it. This sends a real message to a real person — confirm the recipient, the sending number and the content with the user before calling.',
      inputSchema: {
        to: z
          .string()
          .optional()
          .describe('Recipient phone number in E.164 format, e.g. +14155550123. Required unless conversation_id is given.'),
        conversation_id: z
          .string()
          .optional()
          .describe('Reply inside this existing conversation, from the number it belongs to. Use instead of `to`.'),
        from: z
          .string()
          .optional()
          .describe('Which connected WhatsApp number sends: its id or label from list_whatsapp_numbers. Use together with `to`.'),
        type: z
          .enum(['text', 'template', 'image', 'video', 'document', 'audio'])
          .default('text')
          .describe('Message type. Defaults to "text".'),
        text: z
          .string()
          .optional()
          .describe('Message body for "text", or the caption for a media type.'),
        media_url: z
          .string()
          .url()
          .optional()
          .describe('Publicly reachable URL of the media file (required for media types).'),
        filename: z.string().optional().describe('File name for a "document" send.'),
        template: templateSchema.optional(),
        reply_to_message_id: z
          .string()
          .optional()
          .describe('Optional id of a message in the same conversation to reply to.'),
      },
      annotations: { title: 'Send WhatsApp message', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.sendMessage(args))),
  );

  server.registerTool(
    'upload_media',
    {
      title: 'Upload media for sending',
      description:
        'Stage a file (as base64) in wacrm and get back a public URL to pass as send_message\'s media_url. Use this when you have file bytes from somewhere else — e.g. a PDF a quoting/ERP tool just generated — and need to send it as a WhatsApp document/image/video/audio: send_message cannot take base64 directly because Meta/Evolution must be able to fetch the URL themselves. Only use this with bytes a tool actually returned to you; you cannot turn an image you are merely looking at (a chat attachment, a picture the user pasted) into base64 — the result would be a corrupt file. If the file already has an https URL, pass that URL as media_url instead. Max 16 MB.',
      inputSchema: {
        filename: z.string().describe('File name, e.g. "cotizacion-1234.pdf". Its extension is kept as-is.'),
        mime_type: z
          .string()
          .optional()
          .describe('MIME type, e.g. "application/pdf". Defaults to application/octet-stream.'),
        content_base64: z
          .string()
          .describe('The file content, base64-encoded. A data: URL prefix (e.g. "data:application/pdf;base64,...") is fine — it is stripped automatically.'),
      },
      annotations: { title: 'Upload media for sending', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.uploadMedia(args))),
  );

  server.registerTool(
    'create_contact',
    {
      title: 'Create contact',
      description:
        'Create a contact by phone number (E.164, required). Find-or-create: if a contact with that phone already exists it is returned unchanged. Optional: name, email, company, and tags (tag names, created if missing).',
      inputSchema: {
        phone: z.string().describe('Phone number in E.164 format, e.g. +14155550123.'),
        name: z.string().optional(),
        email: z.string().email().optional(),
        company: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Tag names; created if they do not exist.'),
      },
      annotations: { title: 'Create contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async (args) => jsonResult(await client.createContact(args))),
  );

  server.registerTool(
    'update_contact',
    {
      title: 'Update contact',
      description:
        'Update an existing contact. Only the fields you pass are changed. Pass tags (an array of tag names) to replace the contact’s tags entirely.',
      inputSchema: {
        id: z.string().describe('Contact id.'),
        name: z.string().optional(),
        email: z.string().email().optional(),
        company: z.string().optional(),
        tags: z.array(z.string()).optional().describe('Replaces the contact’s tags.'),
      },
      annotations: { title: 'Update contact', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateContact(id, body))),
  );

  server.registerTool(
    'reply_social_thread',
    {
      title: 'Reply on social network',
      description:
        'Answer a social thread on its own network (text only). On a "dm" thread it sends a private direct message; on a "comment" thread it posts a PUBLIC reply under the comment, visible to everyone. Facebook and Instagram only allow a direct message within 24 hours of the customer\'s last message; YouTube has comments only. Pass `mark_done: true` to also close the thread. This writes on a real public profile — read the thread with get_social_thread and confirm the text with the user before calling. Needs the social:write scope.',
      inputSchema: {
        id: z.string().describe('Thread id (from list_social_threads).'),
        text: z.string().min(1).describe('The reply text.'),
        mark_done: z
          .boolean()
          .optional()
          .describe('Also mark the thread as done after replying.'),
      },
      annotations: { title: 'Reply on social network', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, text, mark_done }) => {
      const sent = await client.replySocialThread(id, { text });
      if (mark_done) await client.updateSocialThread(id, { status: 'done' });
      return jsonResult(sent);
    }),
  );

  server.registerTool(
    'set_social_thread_status',
    {
      title: 'Close / reopen social thread',
      description:
        'Mark a social thread as "done" (handled, nothing else to answer — e.g. spam or a comment that needs no reply) or reopen it with "open". Does not send anything. Needs the social:write scope.',
      inputSchema: {
        id: z.string().describe('Thread id (from list_social_threads).'),
        status: z.enum(['open', 'done']),
      },
      annotations: { title: 'Close / reopen social thread', readOnlyHint: false, openWorldHint: false },
    },
    handle(async ({ id, status }) => jsonResult(await client.updateSocialThread(id, { status }))),
  );

  server.registerTool(
    'update_deal',
    {
      title: 'Move / update deal',
      description:
        'Move a deal (lead / opportunity) to another stage of the funnel and/or change its status. Pass the destination as `stage` (its name, e.g. "Cotizado", "Proposal Sent", "Won") or `stage_id` (from list_pipelines). `status` is separate from the stage: set "won" when the sale closed, "lost" when it fell through, "open" to reopen — when moving a deal to a won/lost stage, set the matching status in the same call. Can also update value, title, notes and expected_close_date. Only the fields you pass change. Returns the updated deal. Needs the deals:write scope.',
      inputSchema: {
        id: z.string().describe('Deal id (from list_deals).'),
        stage: z.string().optional().describe('Destination stage by name, e.g. "Cotizado".'),
        stage_id: z.string().optional().describe('Destination stage by id (from list_pipelines). Use instead of `stage`.'),
        status: z.enum(['open', 'won', 'lost']).optional().describe('Deal status.'),
        value: z.number().min(0).optional().describe('Deal amount.'),
        title: z.string().optional(),
        notes: z.string().optional(),
        expected_close_date: z
          .string()
          .optional()
          .describe('Expected close date, YYYY-MM-DD.'),
      },
      annotations: { title: 'Move / update deal', readOnlyHint: false, openWorldHint: true },
    },
    handle(async ({ id, ...body }) => jsonResult(await client.updateDeal(id, body))),
  );
}
