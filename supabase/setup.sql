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


-- ================= seed cases (generated from seed/*.json) =================

-- chocolate-weight-loss
delete from public.claims where slug = 'chocolate-weight-loss';
insert into public.claims (slug, text, aliases, summary, naive_answer, corrections, status, origin)
values ('chocolate-weight-loss', 'Eating chocolate helps you lose weight', array['Chocolate speeds up weight loss', 'Dark chocolate diet helps you slim down', 'Eat chocolate to lose weight faster', 'Chocolate is a weight-loss accelerator']::text[], 'A deliberately weak 16-person trial, published without peer review in a pay-to-publish journal and pushed via a press release from a fake institute, was repeated by outlets worldwide as a settled finding. The author later revealed it as a hoax.', 'Yes - a study and many news outlets report that eating chocolate can help you lose weight faster.', '[{"outlet":"Gizmodo (io9)","title":"I Fooled Millions Into Thinking Chocolate Helps Weight Loss. Here''s How.","url":"https://gizmodo.com/i-fooled-millions-into-thinking-chocolate-helps-weight-1707251800","published_at":"2015-05-27"},{"outlet":"NPR The Salt","title":"Why A Journalist Scammed The Media Into Spreading Bad Chocolate Science","url":"https://www.npr.org/sections/thesalt/2015/05/28/410313446/why-a-journalist-scammed-the-media-into-spreading-bad-chocolate-science","published_at":"2015-05-28"},{"outlet":"NPR The Salt","title":"Trickster Journalist Explains Why He Duped The Media On Chocolate Study","url":"https://www.npr.org/sections/thesalt/2015/05/29/410609184/trickster-journalist-explains-why-he-duped-the-media-on-chocolate-study","published_at":"2015-05-29"},{"outlet":"CBS News","title":"How the chocolate diet hoax fooled millions","url":"https://www.cbsnews.com/news/how-the-chocolate-diet-hoax-fooled-millions","published_at":""}]'::jsonb, 'ready', 'seed');
insert into public.sources (claim_id, key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)
select c.id, v.* from public.claims c, (values
  ('paper', 'paper', 'International Archives of Medicine', 'imed.pub', 'http://imed.pub/ojs/index.php/iam/article/view/1087/728', false, 'Chocolate with high cocoa content as a weight-loss accelerator', null::date, 'Small 3-week trial reports a low-carb diet plus dark chocolate group lost weight faster than a low-carb-only group.', array['pay_to_publish', 'no_peer_review', 'fake_institute']::text[]),
  ('press_release', 'press_release', 'Institute of Diet and Health', 'instituteofdiet.com', 'http://instituteofdiet.com/2015/03/29/international-press-release-slim-by-chocolate/', false, null, '2015-03-29'::date, 'Press release announcing that a study shows chocolate helps people slim.', array['new_domain', 'fake_institute']::text[]),
  ('bild', 'news', 'Bild', 'bild.de', 'https://gizmodo.com/i-fooled-millions-into-thinking-chocolate-helps-weight-1707251800', false, null, null::date, 'German daily reported the chocolate weight-loss study (named by the hoax author as first to run it).', array['near_identical_wording']::text[]),
  ('shape', 'news', 'Shape', 'shape.com', 'https://gizmodo.com/i-fooled-millions-into-thinking-chocolate-helps-weight-1707251800', false, null, null::date, 'Magazine ran the chocolate weight-loss story in its June issue, per the hoax author.', array[]::text[]),
  ('daily_star', 'news', 'Daily Star', 'dailystar.co.uk', 'http://www.dailystar.co.uk/diet-fitness/433688/chocolate-diet-how-to-lose-weight', false, null, null::date, 'Tabloid article framed as a chocolate diet for losing weight.', array[]::text[]),
  ('daily_express', 'news', 'Daily Express', 'express.co.uk', 'http://www.express.co.uk/life-style/health/567211/Chocolate-weight-loss-lowers-blood-cholesterol-aids-better-sleep', false, null, '2015-04-04'::date, 'Article says chocolate aids weight loss, lowers cholesterol and improves sleep.', array[]::text[]),
  ('irish_examiner', 'news', 'Irish Examiner', 'irishexaminer.com', 'http://www.irishexaminer.com/examviral/science-world/scientists-say-eating-chocolate-can-help-you-lose-weight-321189.html', false, 'Scientists say eating chocolate can help you lose weight', null::date, 'Headline: scientists say eating chocolate can help you lose weight.', array[]::text[]),
  ('cosmo_de', 'news', 'Cosmopolitan (Germany)', 'cosmopolitan.de', 'http://www.cosmopolitan.de/abnehm-studie-schokolade-laesst-die-pfunde-purzeln-64990.html', false, null, null::date, 'German slimming-study article: chocolate makes the pounds melt away (URL slug paraphrase).', array[]::text[]),
  ('toi', 'news', 'Times of India', 'timesofindia.indiatimes.com', 'http://timesofindia.indiatimes.com/life-style/health-fitness/diet/need-a-sweeter-way-to-lose-weight-eat-chocolates/articleshow/46770172.cms', false, 'Need a ''sweeter'' way to lose weight? Eat chocolates!', '2015-04-01'::date, 'Headline urges readers to eat chocolates as a sweeter way to lose weight.', array[]::text[]),
  ('huffpost_de', 'news', 'Huffington Post (Germany)', 'huffingtonpost.de', 'http://videos.huffingtonpost.de/lifestyle/macht-schokolade-etwa-schlank-neue-studie-schokolade-hilft-beim-abnehmen_id_4577004.html', false, null, null::date, 'German video: new study says chocolate helps with losing weight (URL slug paraphrase).', array[]::text[]),
  ('huffpost_in', 'news', 'Huffington Post (India)', 'huffingtonpost.in', 'http://www.huffingtonpost.in/2015/03/31/chocolate-weight-loss_n_6975422.html', false, null, '2015-03-31'::date, 'Indian edition ran a chocolate weight-loss story.', array[]::text[]),
  ('focus', 'news', 'Focus (Germany)', 'focus.de', 'http://www.focus.de/gesundheit/videos/erstaunlicher-effekt-neue-studie-schokolade-hilft-beim-abnehmen_id_4577002.html', false, null, null::date, 'German video: astonishing effect, new study says chocolate helps with losing weight (URL slug paraphrase).', array[]::text[]),
  ('ktre', 'news', 'KTRE (Texas TV)', 'ktre.com', 'http://www.ktre.com/story/28964908/study-chocolate-helps-weight-loss', false, null, null::date, 'Local TV report: study says chocolate helps weight loss (URL slug paraphrase).', array[]::text[]),
  ('au_tv', 'news', 'Australian morning TV show', 'youtube.com', 'https://www.youtube.com/watch?v=YrC9YcyIuOE', false, null, null::date, 'Australian morning talk show segment covered the chocolate weight-loss study.', array[]::text[])
) as v(key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)
where c.slug = 'chocolate-weight-loss';
insert into public.edges (claim_id, child_id, parent_id, relation, distortion, before_text, after_text, evidence)
select c.id, ch.id, pa.id, v.relation, v.distortion, v.before_text, v.after_text, v.evidence
from public.claims c
join (values
  ('press_release', 'paper', 'summary', 'scope_inflated', 'Tiny 16-person, 3-week trial with many measured outcomes; weight-loss difference was not robust.', 'Press release presents the study as showing chocolate helps people slim.', 'documented'),
  ('bild', 'press_release', 'paraphrase', 'correlation_to_cause', 'Press release reported a study finding about chocolate and weight loss.', 'German daily presented chocolate as a way to lose weight.', 'documented'),
  ('shape', 'press_release', 'summary', 'caveat_dropped', 'Press release reported a small study of chocolate and weight loss.', 'Magazine ran it as health advice, with no mention of sample size.', 'inferred'),
  ('daily_star', 'press_release', 'paraphrase', 'certainty_inflated', 'Press release reported a study finding about chocolate and weight loss.', 'Tabloid framed it as a chocolate diet for losing weight.', 'inferred'),
  ('daily_express', 'press_release', 'paraphrase', 'scope_inflated', 'Press release said chocolate aids weight loss in a small study.', 'Express headline adds benefits: lower cholesterol and better sleep.', 'inferred'),
  ('irish_examiner', 'press_release', 'paraphrase', 'certainty_inflated', 'A small trial found faster weight loss with chocolate.', 'Scientists say eating chocolate can help you lose weight.', 'inferred'),
  ('cosmo_de', 'press_release', 'paraphrase', 'correlation_to_cause', 'Press release (German version sent to German outlets) described the study.', 'Slimming study: chocolate makes the pounds fall off.', 'documented'),
  ('toi', 'press_release', 'paraphrase', 'caveat_dropped', 'A small trial found faster weight loss with chocolate.', 'Need a sweeter way to lose weight? Eat chocolates!', 'inferred'),
  ('huffpost_de', 'press_release', 'paraphrase', 'certainty_inflated', 'Press release described a chocolate weight-loss study.', 'Does chocolate make you slim? New study: chocolate helps with weight loss.', 'documented'),
  ('huffpost_in', 'press_release', 'paraphrase', 'caveat_dropped', 'Press release described a chocolate weight-loss study.', 'Indian edition reported chocolate and weight loss as a finding.', 'inferred'),
  ('focus', 'press_release', 'paraphrase', 'certainty_inflated', 'Press release (German version) described a chocolate weight-loss study.', 'Astonishing effect: new study says chocolate helps with losing weight.', 'documented'),
  ('ktre', 'press_release', 'summary', 'caveat_dropped', 'Press release described a chocolate weight-loss study.', 'Study: chocolate helps weight loss.', 'inferred'),
  ('au_tv', 'press_release', 'summary', 'scope_inflated', 'Press release described a small chocolate weight-loss study.', 'Morning TV segment presented the finding to a general audience.', 'inferred')
) as v(child, parent, relation, distortion, before_text, after_text, evidence) on true
join public.sources ch on ch.claim_id = c.id and ch.key = v.child
join public.sources pa on pa.claim_id = c.id and pa.key = v.parent
where c.slug = 'chocolate-weight-loss';

-- mediterranean-diet-heart
delete from public.claims where slug = 'mediterranean-diet-heart';
insert into public.claims (slug, text, aliases, summary, naive_answer, corrections, status, origin)
values ('mediterranean-diet-heart', 'A Mediterranean diet reduces the risk of heart attack and stroke', array['Mediterranean diet prevents heart attacks and strokes', 'Eating a Mediterranean diet lowers cardiovascular risk', 'The Mediterranean diet protects the heart', 'Mediterranean diet cuts risk of cardiovascular events']::text[], 'The claim traces to three independent randomized trials (PREDIMED 2013, Lyon Diet Heart Study 1999, CORDIOPREV 2022), each with its own press and news chain. Two of the trials studied people who already had heart disease, and PREDIMED''s 2013 paper was retracted and republished in 2018 with similar results.', 'Yes - many news outlets and health sites report that a Mediterranean diet cuts heart attack and stroke risk by roughly 30%, based on large randomized trials.', '[{"outlet":"Harvard T.H. Chan School of Public Health - The Nutrition Source","title":"PREDIMED Study Retraction and Republication","url":"https://nutritionsource.hsph.harvard.edu/2018/06/22/predimed-retraction-republication","published_at":"2018-06-22"},{"outlet":"The BMJ blog","title":"Hilda Bastian: A Mediterranean diet trial''s retraction and republication leaves a trail of questions","url":"https://blogs.bmj.com/bmj/2018/06/22/hilda-bastian-a-mediterranean-diet-trials-retraction-and-republication-leaves-a-trail-of-questions/","published_at":"2018-06-22"}]'::jsonb, 'ready', 'seed');
insert into public.sources (claim_id, key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)
select c.id, v.* from public.claims c, (values
  ('predimed_paper', 'paper', 'New England Journal of Medicine', 'nejm.org', 'https://pubmed.ncbi.nlm.nih.gov/23432189/', true, 'Primary prevention of cardiovascular disease with a Mediterranean diet', '2013-02-25'::date, 'Mediterranean diet supplemented with extra-virgin olive oil or nuts reduced major cardiovascular events (MI, stroke, CV death) in high-risk adults without prior CVD.', array['retracted_and_republished']::text[]),
  ('predimed_ub_release', 'press_release', 'University of Barcelona', 'ub.edu', 'https://www.ub.edu/web/ub/en/menu_eines/noticies/2013/02/070.html?', true, 'The results of PREDIMED, a study of Mediterranean diet led by UB researchers, are presented', '2013-02-25'::date, 'Mediterranean diet supplemented with extra-virgin olive oil or nuts reduces by 30% the risk of cardiovascular death, myocardial infarction or stroke.', array[]::text[]),
  ('predimed_sciencedaily', 'news', 'ScienceDaily', 'sciencedaily.com', 'https://sciencedaily.com/releases/2013/02/130225181536.htm', true, 'ScienceDaily repost of the Universitat de Barcelona PREDIMED release', '2013-02-25'::date, 'Repost of the university release: Mediterranean diet with olive oil or nuts reduces cardiovascular events by about 30%.', array['verbatim_repost']::text[]),
  ('predimed_npr', 'news', 'NPR', 'npr.org', 'https://www.npr.org/2013/02/25/172905438/study-mediterranean-diet-can-greatly-reduce-risk-of-heart-attack-stroke', true, 'Study: Mediterranean Diet Can Greatly Reduce Risk Of Heart Attack, Stroke', '2013-02-25'::date, 'Headline says a Mediterranean diet can greatly reduce heart attack and stroke risk; body frames about 30% reduction in high-risk people.', array[]::text[]),
  ('predimed_webmd', 'news', 'WebMD', 'webmd.com', 'https://www.webmd.com/heart/news/20130225/another-study-says-mediterranean-diet-good-for-the-heart', true, 'Another Study Says Mediterranean Diet Good for the Heart', '2013-02-25'::date, 'A Spanish trial found a Mediterranean diet with olive oil, nuts, produce and wine helped high-risk people avoid heart trouble better than a low-fat diet.', array[]::text[]),
  ('predimed_harvard_ns', 'other', 'Harvard T.H. Chan School of Public Health - The Nutrition Source', 'nutritionsource.hsph.harvard.edu', 'https://nutritionsource.hsph.harvard.edu/2018/06/22/predimed-retraction-republication', true, 'PREDIMED Study Retraction and Republication', '2018-06-22'::date, 'NEJM retracted and republished PREDIMED after randomization errors; the reanalysis still showed about 30% lower cardiovascular disease incidence in the diet groups.', array['retracted_and_republished']::text[]),
  ('lyon_paper', 'paper', 'Circulation', 'ahajournals.org', 'https://pubmed.ncbi.nlm.nih.gov/9989963/', true, 'Mediterranean diet, traditional risk factors, and the rate of cardiovascular complications after myocardial infarction: final report of the Lyon Diet Heart Study', '1999-02-16'::date, 'In 605 first-heart-attack survivors, a Mediterranean-type diet cut recurrent cardiac events and death; adjusted risk ratios 0.28 to 0.53 over about 4 years.', array['secondary_prevention_only', 'small_single_blind_trial']::text[]),
  ('lyon_aha_release', 'press_release', 'American Heart Association', 'eurekalert.org', 'https://www.eurekalert.org/news-releases/1019048', true, 'Mediterranean Diet Shown To Prevent Second Heart Attacks', '1999-02-15'::date, 'Heart attack survivors on a Mediterranean diet were 50 to 70 percent less likely to suffer a repeat cardiac event than those on a Western diet.', array[]::text[]),
  ('lyon_sciencedaily', 'news', 'ScienceDaily', 'sciencedaily.com', 'https://www.sciencedaily.com/releases/1999/02/990217075922.htm', true, 'Mediterranean Diet Shown To Prevent Second Heart Attacks', '1999-02-17'::date, 'Repost of the AHA release: Mediterranean diet shown to prevent second heart attacks, 50 to 70 percent lower risk.', array['verbatim_repost']::text[]),
  ('lyon_acc', 'other', 'American College of Cardiology', 'acc.org', 'https://www.acc.org/latest-in-cardiology/clinical-trials/2010/02/23/19/10/lyon-heart-study', true, 'Lyon Heart Study', null::date, 'ACC trial summary of the Lyon Heart Study: Mediterranean-type diet in post-MI patients reduced cardiac death and nonfatal MI versus a Western-type diet.', array[]::text[]),
  ('cordioprev_paper', 'paper', 'The Lancet', 'thelancet.com', 'https://pubmed.ncbi.nlm.nih.gov/35525255/', true, 'Long-term secondary prevention of cardiovascular disease with a Mediterranean diet and a low-fat diet (CORDIOPREV): a randomised controlled trial', '2022-05-04'::date, 'In 1002 patients with coronary heart disease, a Mediterranean diet beat a low-fat diet at preventing major cardiovascular events over 7 years; hazard ratios about 0.72 to 0.75.', array['secondary_prevention_only', 'benefit_seen_in_men_not_women', 'single_centre']::text[]),
  ('cordioprev_tctmd', 'news', 'TCTMD', 'tctmd.com', 'https://www.tctmd.com/news/mediterranean-diet-bests-low-fat-secondary-prevention-cordioprev', true, 'Mediterranean Diet Bests Low Fat for Secondary Prevention: CORDIOPREV', '2022-05-09'::date, 'Coronary patients on a Mediterranean diet had roughly 25% lower risk of recurrent major cardiovascular events than those on a reduced-fat diet.', array[]::text[]),
  ('cordioprev_healio', 'news', 'Healio', 'healio.com', 'https://www.healio.com/news/cardiology/20220510/mediterranean-diet-better-than-lowfat-plan-for-secondary-cv-prevention-cordioprev', true, 'Mediterranean diet better than low-fat plan for secondary CV prevention: CORDIOPREV', '2022-05-10'::date, 'Mediterranean diet outperformed a low-fat plan for secondary cardiovascular prevention in the CORDIOPREV trial.', array[]::text[]),
  ('cordioprev_cvb', 'news', 'Cardiovascular Business', 'cardiovascularbusiness.com', 'https://cardiovascularbusiness.com/topics/clinical/heart-health/mediterranean-diet-outperforms-low-fat-diet-cardiovascular-disease', true, 'Mediterranean diet outperforms low-fat diet for cardiovascular disease prevention', null::date, 'Mediterranean diet outperforms a low-fat diet for cardiovascular disease prevention (page could not be fetched; headline confirmed via search).', array[]::text[]),
  ('cordioprev_acc', 'other', 'American College of Cardiology', 'acc.org', 'https://www.acc.org/latest-in-cardiology/clinical-trials/2022/05/23/19/10/cordioprev', true, 'CORonary Diet Intervention with Olive oil and cardiovascular PREVention study - CORDIOPREV', '2022-05-23'::date, 'ACC trial summary: Mediterranean diet superior to low-fat diet for secondary prevention of cardiovascular events in coronary patients.', array[]::text[])
) as v(key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)
where c.slug = 'mediterranean-diet-heart';
insert into public.edges (claim_id, child_id, parent_id, relation, distortion, before_text, after_text, evidence)
select c.id, ch.id, pa.id, v.relation, v.distortion, v.before_text, v.after_text, v.evidence
from public.claims c
join (values
  ('predimed_ub_release', 'predimed_paper', 'summary', 'none', 'Diet with olive oil or nuts reduced composite of MI, stroke and CV death in high-risk adults.', 'Mediterranean diet with olive oil or nuts reduces by 30% the risk of CV death, MI or stroke.', 'documented'),
  ('predimed_sciencedaily', 'predimed_ub_release', 'quote', 'none', 'University release: about 30% lower risk of cardiovascular events.', 'Reposted release giving the same roughly 30% figure.', 'documented'),
  ('predimed_npr', 'predimed_ub_release', 'paraphrase', 'none', 'About 30% lower composite risk in high-risk adults without prior CVD.', 'Diet can greatly reduce risk of heart attack and stroke; about 30% prevented in high-risk people.', 'inferred'),
  ('predimed_webmd', 'predimed_paper', 'summary', 'none', 'Olive-oil or nut Mediterranean diet beat low-fat advice in high-risk adults.', 'Spanish trial: Mediterranean diet helped high-risk people avoid heart trouble better than low-fat diet.', 'inferred'),
  ('predimed_harvard_ns', 'predimed_paper', 'summary', 'none', 'Original 2013 paper reported about 30% lower CVD incidence in Mediterranean diet groups.', 'After retraction and republication, the core finding held at about 30% lower CVD incidence.', 'documented'),
  ('lyon_aha_release', 'lyon_paper', 'summary', 'none', 'Mediterranean-type diet lowered recurrent cardiac events and death in first-MI survivors, risk ratios 0.28 to 0.53.', 'Survivors on Mediterranean diet were 50 to 70 percent less likely to have a repeat cardiac event.', 'documented'),
  ('lyon_sciencedaily', 'lyon_aha_release', 'quote', 'none', 'AHA release: 50 to 70 percent lower risk of repeat heart attack.', 'Reposted release with the same headline and figures.', 'documented'),
  ('lyon_acc', 'lyon_paper', 'summary', 'none', 'Mediterranean-type diet reduced cardiac death and nonfatal MI after a first heart attack.', 'Summary of the trial reporting fewer cardiac events on the Mediterranean-type diet.', 'inferred'),
  ('cordioprev_tctmd', 'cordioprev_paper', 'summary', 'none', 'Adjusted hazard ratios about 0.72 to 0.75 for major CV events in coronary patients over 7 years.', 'Roughly 25% lower risk of recurrent major cardiovascular events versus a reduced-fat diet.', 'documented'),
  ('cordioprev_healio', 'cordioprev_paper', 'summary', 'none', 'Mediterranean diet superior to low-fat diet for major CV events in secondary prevention.', 'Mediterranean diet better than low-fat plan for secondary CV prevention.', 'inferred'),
  ('cordioprev_cvb', 'cordioprev_paper', 'summary', 'none', 'Mediterranean diet superior to low-fat diet in patients with coronary heart disease.', 'Mediterranean diet outperforms low-fat diet for cardiovascular disease prevention.', 'inferred'),
  ('cordioprev_acc', 'cordioprev_paper', 'summary', 'none', 'Mediterranean diet beat low-fat diet for major CV events; benefit clearer in men.', 'Trial summary reporting Mediterranean diet superiority in secondary prevention.', 'inferred')
) as v(child, parent, relation, distortion, before_text, after_text, evidence) on true
join public.sources ch on ch.claim_id = c.id and ch.key = v.child
join public.sources pa on pa.claim_id = c.id and pa.key = v.parent
where c.slug = 'mediterranean-diet-heart';
