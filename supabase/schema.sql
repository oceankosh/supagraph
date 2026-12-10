-- supagraph: claim provenance graph on Supabase
-- Postgres + pgvector (semantic cache), recursive CTE (trace to roots), Realtime (live graph growth).
-- Safe to run more than once.

create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;

-- ---------- tables ----------

create table if not exists public.claims (
  id uuid primary key default gen_random_uuid(),
  slug text unique,
  text text not null,
  aliases text[] not null default '{}',
  summary text,
  naive_answer text,
  corrections jsonb not null default '[]',
  status text not null default 'ready' check (status in ('tracing', 'ready', 'failed')),
  origin text not null default 'seed' check (origin in ('seed', 'live')),
  hits int not null default 0,
  embedding extensions.vector(384),          -- gte-small, computed in the Edge Function
  created_at timestamptz not null default now()
);

create table if not exists public.sources (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null references public.claims (id) on delete cascade,
  key text not null,
  kind text not null default 'other',
  outlet text,
  domain text,
  url text,
  url_verified boolean not null default false,
  title text,
  published_at date,
  claim_text text,
  signals text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (claim_id, key)
);

-- child derives from parent
create table if not exists public.edges (
  id uuid primary key default gen_random_uuid(),
  claim_id uuid not null references public.claims (id) on delete cascade,
  child_id uuid not null references public.sources (id) on delete cascade,
  parent_id uuid not null references public.sources (id) on delete cascade,
  relation text not null default 'paraphrase',
  distortion text not null default 'none',
  before_text text,
  after_text text,
  evidence text not null default 'inferred',
  created_at timestamptz not null default now(),
  unique (child_id, parent_id),
  check (child_id <> parent_id)
);

create index if not exists claims_embedding_idx on public.claims using hnsw (embedding extensions.vector_cosine_ops);
create index if not exists sources_claim_idx on public.sources (claim_id);
create index if not exists edges_claim_idx on public.edges (claim_id);
create index if not exists edges_child_idx on public.edges (child_id);

-- ---------- access: anyone may read, only the Edge Function (secret key) writes ----------

alter table public.claims enable row level security;
alter table public.sources enable row level security;
alter table public.edges enable row level security;

drop policy if exists "read claims" on public.claims;
drop policy if exists "read sources" on public.sources;
drop policy if exists "read edges" on public.edges;
create policy "read claims" on public.claims for select to anon, authenticated using (true);
create policy "read sources" on public.sources for select to anon, authenticated using (true);
create policy "read edges" on public.edges for select to anon, authenticated using (true);

grant select on public.claims, public.sources, public.edges to anon, authenticated;
-- claim_verdict uses pg_trgm from the extensions schema (Supabase grants this by default; stated here so it never depends on that)
grant usage on schema extensions to anon, authenticated, service_role;
-- the Edge Function writes with the secret key (service_role): it bypasses RLS but still needs table grants
grant select, insert, update, delete on public.claims, public.sources, public.edges to service_role;

-- ---------- Realtime: the graph grows on screen as rows are inserted ----------

do $$
declare t text;
begin
  foreach t in array array['claims', 'sources', 'edges'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------- semantic cache: find an already-traced claim by meaning ----------

create or replace function public.match_claims(
  query_embedding extensions.vector(384),
  match_threshold float default 0.8,
  match_count int default 3
)
returns table (id uuid, text text, slug text, status text, similarity float)
language sql stable
set search_path = public, extensions
as $$
  select c.id, c.text, c.slug, c.status, 1 - (c.embedding <=> query_embedding) as similarity
  from public.claims c
  where c.embedding is not null
    and c.status <> 'failed'
    and c.embedding <=> query_embedding < 1 - match_threshold
  order by c.embedding <=> query_embedding
  limit least(match_count, 20);
$$;

-- ---------- the verdict an agent receives: walk every source back to its roots ----------

create or replace function public.claim_verdict(p_claim uuid)
returns jsonb
language sql stable
set search_path = public, extensions
as $$
with recursive
src as (select * from public.sources where claim_id = p_claim),
edg as (select * from public.edges where claim_id = p_claim),
-- climb child -> parent from every source
walk as (
  select s.id as source_id, s.id as ancestor_id, 0 as hops, array[s.id] as path
  from src s
  union all
  select w.source_id, e.parent_id, w.hops + 1, w.path || e.parent_id
  from walk w
  join edg e on e.child_id = w.ancestor_id
  where e.parent_id <> all (w.path) and w.hops < 16
),
-- an ancestor with no parent of its own is a root
reach as (
  select w.source_id, w.ancestor_id as root_id, min(w.hops) as hops
  from walk w
  where not exists (select 1 from edg e where e.child_id = w.ancestor_id)
  group by 1, 2
),
depth as (select source_id, min(hops) as hops from reach group by 1),
roots as (
  select s.id, s.outlet, s.title, s.url, s.kind, s.published_at,
         (select count(*) from reach r where r.root_id = s.id and r.source_id <> s.id) as sources_downstream
  from src s
  where not exists (select 1 from edg e where e.child_id = s.id)
),
-- how many sources sit at or below each distorted hop
inherit as (
  select e.id as edge_id, count(distinct w.source_id) as n
  from edg e
  join walk w on w.ancestor_id = e.child_id
  where e.distortion <> 'none'
  group by 1
),
distorted as (
  select e.id as edge_id, d.hops + 1 as hop, p.outlet as from_outlet, c.outlet as to_outlet,
         e.distortion, e.before_text, e.after_text, i.n as sources_inheriting
  from edg e
  join depth d on d.source_id = e.parent_id
  join src p on p.id = e.parent_id
  join src c on c.id = e.child_id
  join inherit i on i.edge_id = e.id
  where e.distortion <> 'none'
),
first_d as (select * from distorted order by hop asc, sources_inheriting desc limit 1),
tags as (
  select tag, count(*) as n from src, unnest(signals) as tag group by 1
),
-- near-identical wording between different sources (trigram similarity)
twins as (
  select count(distinct a.id) as n
  from src a
  join src b on a.id <> b.id
   and coalesce(a.claim_text, '') <> ''
   and extensions.similarity(a.claim_text, b.claim_text) >= 0.6
),
agg as (
  select
    (select count(*) from src) as n,
    (select count(*) from roots) as k,
    (select count(*) from edg) as n_edges,
    (select coalesce(max(hops), 0) from depth) as max_hops,
    (select count(*) from distorted) as distorted_hops,
    (select count(*) from roots where kind = 'paper' and sources_downstream > 0) as primary_roots
)
select jsonb_build_object(
  'claim', (select text from public.claims where id = p_claim),
  'sources_found', agg.n,
  'independent_roots', agg.k,
  'root_source', (
    select jsonb_build_object('id', r.id, 'outlet', r.outlet, 'title', r.title, 'url', r.url, 'kind', r.kind,
                              'published_at', r.published_at, 'sources_downstream', r.sources_downstream)
    from roots r where r.sources_downstream > 0
    order by r.sources_downstream desc limit 1
  ),
  'roots', coalesce((
    select jsonb_agg(jsonb_build_object('id', r.id, 'outlet', r.outlet, 'title', r.title, 'url', r.url, 'kind', r.kind,
                                        'sources_downstream', r.sources_downstream) order by r.sources_downstream desc)
    from roots r
  ), '[]'::jsonb),
  'max_hops', agg.max_hops,
  'first_distortion', (
    select jsonb_build_object('edge_id', f.edge_id, 'hop', f.hop, 'from', f.from_outlet, 'to', f.to_outlet,
                              'type', f.distortion, 'before', f.before_text, 'after', f.after_text,
                              'sources_inheriting', f.sources_inheriting)
    from first_d f
  ),
  'distorted_hops', agg.distorted_hops,
  'signals', coalesce((select jsonb_object_agg(tag, n) from tags), '{}'::jsonb)
             || case when (select n from twins) > 0
                     then jsonb_build_object('near_identical_wording', (select n from twins))
                     else '{}'::jsonb end,
  'confidence', jsonb_build_object(
    'level', case
      when agg.n = 0 or agg.n_edges = 0 then 'unknown'
      when agg.k = 1 then 'low'
      when agg.k = 2 then 'medium'
      when agg.primary_roots > 0
           and not exists (select 1 from first_d f where f.sources_inheriting * 2 >= agg.n) then 'high'
      else 'medium' end,
    'reason', case
      when agg.n = 0 then 'No sources found.'
      when agg.n_edges = 0 then 'No derivations traced yet: independence is unproven.'
      when agg.k = 1 then format('All %s sources trace back to a single origin. This is one voice repeated, not %s confirmations.', agg.n, agg.n)
      else format('%s sources reduce to %s independent origins.', agg.n, agg.k) end
  ),
  'note', 'Measures how faithfully the claim was passed along, not whether the original is true.'
)
from agg;
$$;

grant execute on function public.match_claims(extensions.vector, float, int) to anon, authenticated, service_role;
grant execute on function public.claim_verdict(uuid) to anon, authenticated, service_role;
