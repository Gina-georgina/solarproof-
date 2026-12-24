-- Migration: Cooperative accounts and governance tables
-- Closes #351

-- 1. Add account_type to cooperatives
alter table cooperatives
  add column if not exists account_type text not null default 'individual'
  check (account_type in ('individual', 'cooperative'));

-- 1b. Per-cooperative opt-in for EVM (Polygon) certificate NFT minting (#791)
alter table cooperatives
  add column if not exists evm_nft_enabled boolean not null default false;

comment on column cooperatives.evm_nft_enabled is
  'When true, certificate issuance also mints an ERC-721 NFT on Polygon pointing to /verify/[id] metadata.';

-- 2. Create proposals table
create table if not exists proposals (
  id uuid primary key default gen_random_uuid(),
  cooperative_id uuid not null references cooperatives(id) on delete cascade,
  title text not null,
  description text not null,
  status text not null default 'active' check (status in ('active', 'passed', 'rejected')),
  action text,
  ends_at timestamptz not null,
  created_at timestamptz not null default now()
);

-- 3. Create votes table
create table if not exists votes (
  proposal_id uuid not null references proposals(id) on delete cascade,
  voter_id uuid not null,
  choice text not null check (choice in ('for', 'against', 'abstain')),
  created_at timestamptz not null default now(),
  primary key (proposal_id, voter_id)
);

-- 4. Enable RLS
alter table proposals enable row level security;
alter table votes enable row level security;

-- 5. RLS Policies for proposals
create policy "members_select_own_proposals" on proposals
  for select using (cooperative_id = auth.cooperative_id());

create policy "members_insert_own_proposals" on proposals
  for insert with check (cooperative_id = auth.cooperative_id());

create policy "admin_all_proposals" on proposals
  for all using (auth.jwt() -> 'app_metadata' ->> 'role' = 'admin');

-- 6. RLS Policies for votes
create policy "members_select_own_votes" on votes
  for select using (
    exists (
      select 1 from proposals p
      where p.id = votes.proposal_id
        and p.cooperative_id = auth.cooperative_id()
    )
  );

create policy "members_insert_own_votes" on votes
  for insert with check (
    voter_id = (auth.jwt() ->> 'sub')::uuid and
    exists (
      select 1 from proposals p
      where p.id = votes.proposal_id
        and p.cooperative_id = auth.cooperative_id()
    )
  );

create policy "admin_all_votes" on votes
  for all using (auth.jwt() -> 'app_metadata' ->> 'role' = 'admin');

-- 7. Indexes for performance
create index if not exists idx_proposals_cooperative_id on proposals(cooperative_id);
create index if not exists idx_votes_proposal_id on votes(proposal_id);

-- 7b. EVM NFT tracking columns on certificates (#791)
alter table certificates
  add column if not exists evm_token_id text,
  add column if not exists evm_tx_hash text,
  add column if not exists evm_chain_id integer,
  add column if not exists evm_mint_status text not null default 'not_requested'
    check (evm_mint_status in ('not_requested', 'pending', 'minted', 'failed'));

comment on column certificates.evm_token_id is
  'ERC-721 token id minted on the EVM chain for this certificate, if any.';
comment on column certificates.evm_tx_hash is
  'Transaction hash of the EVM NFT mint for this certificate.';
comment on column certificates.evm_chain_id is
  'EVM chain id the NFT was minted on (e.g. 137 for Polygon mainnet).';
comment on column certificates.evm_mint_status is
  'Status of the optional EVM NFT mint: not_requested, pending, minted or failed.';

create index if not exists idx_certificates_evm_token_id on certificates(evm_token_id);
create index if not exists idx_certificates_evm_mint_status on certificates(evm_mint_status);

-- 8. Helper function for cooperative stats
create or replace function sum_cooperative_kwh(target_cooperative_id uuid)
returns numeric
language sql
security definer
set search_path = public
as $$
  select coalesce(sum(r.kwh), 0)
  from readings r
  join meters m on m.id = r.meter_id
  where m.cooperative_id = target_cooperative_id
    and r.anchored = true;
$$;

-- 9. Billing columns on cooperatives (#850)
alter table cooperatives
  add column if not exists plan text not null default 'free'
    check (plan in ('free', 'paid')),
  add column if not exists stripe_customer_id text,
  add column if not exists stripe_subscription_id text,
  add column if not exists stripe_subscription_status text,
  add column if not exists current_period_end timestamptz;

comment on column cooperatives.plan is
  'Subscription tier: free (1 meter, 100 readings/month) or paid (unlimited).';
comment on column cooperatives.stripe_customer_id is
  'Stripe customer id used for Checkout and the billing portal.';
comment on column cooperatives.stripe_subscription_id is
  'Active Stripe subscription id, if any.';
comment on column cooperatives.stripe_subscription_status is
  'Last known Stripe subscription status (e.g. active, past_due, canceled).';
comment on column cooperatives.current_period_end is
  'End of the current Stripe billing period.';

create index if not exists idx_cooperatives_stripe_customer_id
  on cooperatives(stripe_customer_id);
create index if not exists idx_cooperatives_stripe_subscription_id
  on cooperatives(stripe_subscription_id);

-- 10. Cooperative settings: branding and sustainability report config (#851, #852)
create table if not exists cooperative_settings (
  cooperative_id uuid primary key references cooperatives(id) on delete cascade,
  logo_url text,
  primary_color text check (primary_color is null or primary_color ~ '^#[0-9a-fA-F]{6}$'),
  co2_conversion_factor numeric not null default 0.233
    check (co2_conversion_factor >= 0),
  monthly_report_enabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on column cooperative_settings.logo_url is
  'Public URL of the cooperative logo stored in the cooperative-branding bucket.';
comment on column cooperative_settings.primary_color is
  'Hex primary brand colour, e.g. #16a34a.';
comment on column cooperative_settings.co2_conversion_factor is
  'kg of CO2 avoided per kWh produced (default 0.233).';
comment on column cooperative_settings.monthly_report_enabled is
  'When true, a sustainability report is emailed to cooperative admins monthly.';

alter table cooperative_settings enable row level security;

create policy "members_select_own_settings" on cooperative_settings
  for select using (cooperative_id = auth.cooperative_id());

create policy "members_insert_own_settings" on cooperative_settings
  for insert with check (cooperative_id = auth.cooperative_id());

create policy "members_update_own_settings" on cooperative_settings
  for update using (cooperative_id = auth.cooperative_id())
  with check (cooperative_id = auth.cooperative_id());

create policy "admin_all_settings" on cooperative_settings
  for all using (auth.jwt() -> 'app_metadata' ->> 'role' = 'admin');

-- 11. updated_at trigger for cooperative_settings
create or replace function set_cooperative_settings_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_cooperative_settings_updated_at on cooperative_settings;
create trigger trg_cooperative_settings_updated_at
  before update on cooperative_settings
  for each row execute function set_cooperative_settings_updated_at();

-- 12. Storage bucket for cooperative logos (#852)
insert into storage.buckets (id, name, public)
values ('cooperative-branding', 'cooperative-branding', true)
on conflict (id) do nothing;

-- Public read of logos
create policy "public_read_cooperative_branding" on storage.objects
  for select using (bucket_id = 'cooperative-branding');

-- Cooperative members may upload/update/delete objects under their own
-- cooperative folder: cooperative-branding/<cooperative_id>/<file>
create policy "members_insert_own_branding" on storage.objects
  for insert with check (
    bucket_id = 'cooperative-branding'
    and (storage.foldername(name))[1] = auth.cooperative_id()::text
  );

create policy "members_update_own_branding" on storage.objects
  for update using (
    bucket_id = 'cooperative-branding'
    and (storage.foldername(name))[1] = auth.cooperative_id()::text
  )
  with check (
    bucket_id = 'cooperative-branding'
    and (storage.foldername(name))[1] = auth.cooperative_id()::text
  );

create policy "members_delete_own_branding" on storage.objects
  for delete using (
    bucket_id = 'cooperative-branding'
    and (storage.foldername(name))[1] = auth.cooperative_id()::text
  );
