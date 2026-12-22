-- ============================================================
-- 059_social_inbox.sql
--
-- Social inbox: direct messages and comments from Facebook pages,
-- Instagram, YouTube and TikTok, answered from wacrm.
--
-- Kept apart from the WhatsApp tables on purpose: a social thread
-- has no phone number, and a comment thread hangs off a post, not
-- off a contact.
--
--   social_accounts  one connected page / profile / channel
--   social_threads   one DM conversation, or one top-level comment
--                    with its replies
--   social_messages  each message or comment inside a thread
--
-- Idempotent — safe to re-run.
-- ============================================================

CREATE TABLE IF NOT EXISTS public.social_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('facebook', 'instagram', 'youtube', 'tiktok')),
  external_id text NOT NULL,
  name text,
  username text,
  avatar_url text,
  -- Encrypted with ENCRYPTION_KEY (same scheme as whatsapp_config).
  access_token text NOT NULL,
  refresh_token text,
  token_expires_at timestamptz,
  -- Provider extras: Facebook page id behind an Instagram account,
  -- YouTube uploads playlist, polling cursors…
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),
  last_error text,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS social_accounts_platform_external_uidx
  ON public.social_accounts (platform, external_id);

CREATE INDEX IF NOT EXISTS social_accounts_account_idx
  ON public.social_accounts (account_id);

CREATE TABLE IF NOT EXISTS public.social_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  social_account_id uuid NOT NULL REFERENCES public.social_accounts(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('facebook', 'instagram', 'youtube', 'tiktok')),
  kind text NOT NULL CHECK (kind IN ('dm', 'comment')),
  -- dm: the other person's id (or TikTok conversation id).
  -- comment: the top-level comment id.
  external_id text NOT NULL,
  participant_id text,
  participant_name text,
  participant_username text,
  participant_avatar text,
  -- Comment threads: the post / video they belong to.
  post_id text,
  post_title text,
  post_url text,
  last_message_text text,
  last_message_at timestamptz NOT NULL DEFAULT now(),
  last_direction text CHECK (last_direction IN ('inbound', 'outbound')),
  unread_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS social_threads_account_kind_external_uidx
  ON public.social_threads (social_account_id, kind, external_id);

CREATE INDEX IF NOT EXISTS social_threads_account_recent_idx
  ON public.social_threads (account_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS public.social_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  thread_id uuid NOT NULL REFERENCES public.social_threads(id) ON DELETE CASCADE,
  external_id text,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  author_id text,
  author_name text,
  body text,
  media_url text,
  media_type text,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'sent', 'failed')),
  error text,
  -- auth.users id of the agent who answered from wacrm (null when
  -- the reply was written in the network's own app, or by the API).
  sent_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS social_messages_thread_external_uidx
  ON public.social_messages (thread_id, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS social_messages_thread_time_idx
  ON public.social_messages (thread_id, created_at);

ALTER TABLE public.social_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.social_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.social_messages ENABLE ROW LEVEL SECURITY;

-- social_accounts holds tokens: no client policy at all — only the
-- server (service role) reads it.

DROP POLICY IF EXISTS "Members can read social threads" ON public.social_threads;
CREATE POLICY "Members can read social threads"
  ON public.social_threads FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_id = social_threads.account_id
    )
  );

DROP POLICY IF EXISTS "Members can read social messages" ON public.social_messages;
CREATE POLICY "Members can read social messages"
  ON public.social_messages FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_id = social_messages.account_id
    )
  );
