-- Persist eBay OAuth PKCE state across serverless instances.
--
-- Previously `src/lib/server/ebay-oauth.ts` kept PKCE states in an in-memory
-- Map, so `/api/settings/ebay/oauth/callback` failed whenever Vercel routed it
-- to a different warm container than `/api/settings/ebay/oauth/start`.
create table if not exists ebay_oauth_states (
  state text primary key,
  user_id text not null,
  code_verifier text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists ebay_oauth_states_expires_idx
  on ebay_oauth_states (expires_at);
