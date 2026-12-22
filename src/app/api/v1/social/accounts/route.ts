// ============================================================
// GET /api/v1/social/accounts — connected social accounts
// (Facebook pages, Instagram, YouTube channels, TikTok).
// Scope: social:read. Not paginated — an account has a handful.
// ============================================================

import { requireApiKey } from '@/lib/auth/api-context';
import { ok, fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { loadSocialAccounts, serializeAccount } from '@/lib/social/store';

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'social:read');
    try {
      const accounts = await loadSocialAccounts(supabaseAdmin(), ctx.accountId);
      return ok(accounts.map(serializeAccount));
    } catch (err) {
      console.error('[api/v1/social/accounts]', err);
      return fail('internal', 'Failed to list social accounts', 500);
    }
  } catch (err) {
    return toApiErrorResponse(err);
  }
}
