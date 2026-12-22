// ============================================================
// wacrm public API client, for the in-app MCP endpoint.
//
// Mirrors `mcp-server/src/client.ts` (the standalone npm package)
// almost verbatim — same thin wrapper over `/api/v1`, same error
// shape. Kept as a separate copy rather than a shared import because
// the two live in different TypeScript projects with incompatible
// module setups (this one bundles into Next.js; the other is a
// standalone Node ESM package published to npm). If you change one,
// check whether the other needs the same change.
//
// The difference that matters: `baseUrl` here is always this app's
// own origin (the request never leaves the process's own domain —
// it's a loopback call to the very API this endpoint is part of),
// and `apiKey` is the caller's own wacrm key, lifted straight from
// the incoming MCP request's Authorization header by the route
// handler. There's no fixed account this server acts as — every
// call is scoped exactly like a direct call to /api/v1 would be.
// ============================================================

/** A structured error from the wacrm API envelope (`{ error: { code, message } }`). */
export class WacrmApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WacrmApiError';
    this.status = status;
    this.code = code;
  }
}

export interface Paginated<T> {
  data: T[];
  next_cursor: string | null;
}

export class WacrmClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(config: { baseUrl: string; apiKey: string }) {
    this.baseUrl = config.baseUrl;
    this.apiKey = config.apiKey;
  }

  private async request<T>(
    method: string,
    path: string,
    options: { query?: Record<string, string | number | undefined>; body?: unknown } = {},
  ): Promise<{ data: T; meta?: { next_cursor: string | null } }> {
    const url = new URL(`${this.baseUrl}/api/v1${path}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/json',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      });
    } catch (err) {
      throw new WacrmApiError(
        0,
        'network_error',
        `Could not reach wacrm at ${this.baseUrl}: ${(err as Error).message}`,
      );
    }

    // 429s carry a Retry-After we surface to the model.
    let payload: unknown = undefined;
    const text = await res.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        // Non-JSON body (e.g. an upstream proxy error page).
        if (!res.ok) {
          throw new WacrmApiError(res.status, 'internal', text.slice(0, 500));
        }
      }
    }

    if (!res.ok) {
      const envelope = payload as { error?: { code?: string; message?: string } } | undefined;
      const code = envelope?.error?.code ?? 'internal';
      let message = envelope?.error?.message ?? `Request failed with status ${res.status}`;
      if (res.status === 429) {
        const retryAfter = res.headers.get('Retry-After');
        if (retryAfter) message += ` (retry after ${retryAfter}s)`;
      }
      throw new WacrmApiError(res.status, code, message);
    }

    const envelope = payload as { data: T; meta?: { next_cursor: string | null } };
    return { data: envelope.data, meta: envelope.meta };
  }

  private async list<T>(
    path: string,
    query: Record<string, string | number | undefined>,
  ): Promise<Paginated<T>> {
    const res = await this.request<T[]>('GET', path, { query });
    return { data: res.data, next_cursor: res.meta?.next_cursor ?? null };
  }

  // --- Identity -----------------------------------------------------

  me(): Promise<{ data: unknown }> {
    return this.request('GET', '/me');
  }

  // --- Messages -----------------------------------------------------

  sendMessage(body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', '/messages', { body });
  }

  /** Stages file bytes and returns a public URL usable as sendMessage's media_url. */
  uploadMedia(body: {
    filename: string;
    mime_type?: string;
    content_base64: string;
  }): Promise<{ data: { url: string } }> {
    return this.request('POST', '/media', { body });
  }

  // --- Contacts -----------------------------------------------------

  listContacts(query: {
    limit?: number;
    cursor?: string;
    search?: string;
    tag?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/contacts', query);
  }

  getContact(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/contacts/${encodeURIComponent(id)}`);
  }

  createContact(body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', '/contacts', { body });
  }

  updateContact(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('PATCH', `/contacts/${encodeURIComponent(id)}`, { body });
  }

  // --- Conversations ------------------------------------------------

  listConversations(query: {
    limit?: number;
    cursor?: string;
    status?: string;
    contact_id?: string;
    inbox?: string;
    whatsapp_number?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/conversations', query);
  }

  /** Not paginated — an account has a handful of connected numbers. */
  listWhatsAppNumbers(): Promise<{ data: unknown }> {
    return this.request('GET', '/whatsapp-numbers');
  }

  getConversation(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/conversations/${encodeURIComponent(id)}`);
  }

  listConversationMessages(
    id: string,
    query: { limit?: number; cursor?: string },
  ): Promise<Paginated<unknown>> {
    return this.list(`/conversations/${encodeURIComponent(id)}/messages`, query);
  }

  /** A message's attachment: public URL + image bytes / transcript / PDF text. */
  getMessageMedia(id: string): Promise<{ data: Record<string, unknown> }> {
    return this.request('GET', `/messages/${encodeURIComponent(id)}/media`);
  }

  // --- Broadcasts ---------------------------------------------------

  sendBroadcast(body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', '/broadcasts', { body });
  }

  getBroadcast(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/broadcasts/${encodeURIComponent(id)}`);
  }

  // --- Deals / pipelines ----------------------------------------------

  listDeals(query: {
    limit?: number;
    cursor?: string;
    pipeline?: string;
    stage?: string;
    status?: string;
    updated_since?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/deals', query);
  }

  getDeal(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/deals/${encodeURIComponent(id)}`);
  }

  updateDeal(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('PATCH', `/deals/${encodeURIComponent(id)}`, { body });
  }

  // --- Social inbox --------------------------------------------------

  /** Not paginated — an account has a handful of connected accounts. */
  listSocialAccounts(): Promise<{ data: unknown }> {
    return this.request('GET', '/social/accounts');
  }

  listSocialThreads(query: {
    platform?: string;
    kind?: string;
    status?: string;
    unread?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<Paginated<unknown>> {
    return this.list('/social/threads', {
      ...query,
      unread: query.unread ? 'true' : undefined,
    });
  }

  getSocialThread(id: string): Promise<{ data: unknown }> {
    return this.request('GET', `/social/threads/${encodeURIComponent(id)}`);
  }

  replySocialThread(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('POST', `/social/threads/${encodeURIComponent(id)}/reply`, { body });
  }

  updateSocialThread(id: string, body: unknown): Promise<{ data: unknown }> {
    return this.request('PATCH', `/social/threads/${encodeURIComponent(id)}`, { body });
  }

  /** Not paginated — an account has a handful of pipelines/stages. */
  listPipelines(): Promise<{ data: unknown }> {
    return this.request('GET', '/pipelines');
  }
}
