// Builds supabase/setup.sql = schema.sql + the seed cases from seed/*.json.
// Paste the result into the Supabase SQL Editor once. Re-running it replaces the seed cases.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const q = (v) => (v === null || v === undefined || v === '' ? 'null' : `'${String(v).replace(/'/g, "''")}'`)
const arr = (a) => `array[${(a ?? []).map(q).join(', ')}]::text[]`
const date = (v) => (/^\d{4}-\d{2}-\d{2}/.test(v ?? '') ? q(v.slice(0, 10)) : 'null')

const KINDS = ['paper', 'press_release', 'news', 'blog', 'social', 'other']
const RELATIONS = ['quote', 'paraphrase', 'summary', 'inference']
const DISTORTIONS = ['none', 'caveat_dropped', 'number_changed', 'correlation_to_cause', 'scope_inflated', 'certainty_inflated']

let sql = readFileSync(join(root, 'supabase/schema.sql'), 'utf8')
sql += '\n\n-- ================= seed cases (generated from seed/*.json) =================\n'

const files = readdirSync(join(root, 'seed')).filter((f) => f.endsWith('.json') && !f.startsWith('_'))
for (const file of files) {
  const c = JSON.parse(readFileSync(join(root, 'seed', file), 'utf8'))
  const keys = new Set()
  const sources = c.sources.filter((s) => s.key && !keys.has(s.key) && keys.add(s.key))
  const edges = (c.edges ?? []).filter((e) => keys.has(e.child) && keys.has(e.parent) && e.child !== e.parent)

  sql += `\n-- ${c.slug}\ndelete from public.claims where slug = ${q(c.slug)};\n`
  sql += `insert into public.claims (slug, text, aliases, summary, naive_answer, corrections, status, origin)\nvalues (${q(c.slug)}, ${q(c.claim)}, ${arr(c.aliases)}, ${q(c.summary)}, ${q(c.naive_answer)}, ${q(JSON.stringify(c.corrections ?? []))}::jsonb, 'ready', 'seed');\n`
  sql += `insert into public.sources (claim_id, key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)\nselect c.id, v.* from public.claims c, (values\n`
  sql += sources
    .map(
      (s) =>
        `  (${q(s.key)}, ${q(KINDS.includes(s.kind) ? s.kind : 'other')}, ${q(s.outlet)}, ${q(s.domain)}, ${q(s.url)}, ${s.url_verified === true}, ${q(s.title)}, ${date(s.published_at)}::date, ${q(s.claim_text)}, ${arr(s.signals)})`,
    )
    .join(',\n')
  sql += `\n) as v(key, kind, outlet, domain, url, url_verified, title, published_at, claim_text, signals)\nwhere c.slug = ${q(c.slug)};\n`
  if (edges.length) {
    sql += `insert into public.edges (claim_id, child_id, parent_id, relation, distortion, before_text, after_text, evidence)\nselect c.id, ch.id, pa.id, v.relation, v.distortion, v.before_text, v.after_text, v.evidence\nfrom public.claims c\njoin (values\n`
    sql += edges
      .map(
        (e) =>
          `  (${q(e.child)}, ${q(e.parent)}, ${q(RELATIONS.includes(e.relation) ? e.relation : 'paraphrase')}, ${q(DISTORTIONS.includes(e.distortion) ? e.distortion : 'none')}, ${q(e.before)}, ${q(e.after)}, ${q(e.evidence === 'documented' ? 'documented' : 'inferred')})`,
      )
      .join(',\n')
    sql += `\n) as v(child, parent, relation, distortion, before_text, after_text, evidence) on true\njoin public.sources ch on ch.claim_id = c.id and ch.key = v.child\njoin public.sources pa on pa.claim_id = c.id and pa.key = v.parent\nwhere c.slug = ${q(c.slug)};\n`
  }
}

writeFileSync(join(root, 'supabase/setup.sql'), sql)
console.log(`supabase/setup.sql written: ${files.length} seed cases, ${sql.split('\n').length} lines`)
