import type { ClaimCase, Correction, Distortion, Edge, Relation, Source, SourceKind } from '../types'

const KINDS: SourceKind[] = ['paper', 'press_release', 'news', 'blog', 'social', 'other']
const RELATIONS: Relation[] = ['quote', 'paraphrase', 'summary', 'inference']
const DISTORTIONS: Distortion[] = [
  'none',
  'caveat_dropped',
  'number_changed',
  'correlation_to_cause',
  'scope_inflated',
  'certainty_inflated',
]

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Turn a raw seed file into a clean case. Bad rows are dropped, not guessed at. */
export function normalizeCase(raw: any): ClaimCase | null {
  if (!raw || !str(raw.slug) || !str(raw.claim) || !Array.isArray(raw.sources)) return null
  const slug = str(raw.slug)
  const sources: Source[] = []
  const keys = new Set<string>()
  for (const s of raw.sources) {
    const key = str(s?.key)
    if (!key || keys.has(key)) continue
    keys.add(key)
    sources.push({
      id: `${slug}:${key}`,
      key,
      kind: KINDS.includes(s.kind) ? s.kind : 'other',
      outlet: str(s.outlet) || str(s.domain) || key,
      domain: str(s.domain),
      url: str(s.url),
      url_verified: s.url_verified === true,
      title: str(s.title),
      published_at: /^\d{4}-\d{2}-\d{2}/.test(str(s.published_at)) ? str(s.published_at).slice(0, 10) : null,
      claim_text: str(s.claim_text),
      signals: Array.isArray(s.signals) ? s.signals.filter((x: unknown) => typeof x === 'string') : [],
    })
  }
  const edges: Edge[] = []
  for (const e of Array.isArray(raw.edges) ? raw.edges : []) {
    const child = str(e?.child)
    const parent = str(e?.parent)
    if (!keys.has(child) || !keys.has(parent) || child === parent) continue
    edges.push({
      id: `${slug}:${child}>${parent}`,
      child: `${slug}:${child}`,
      parent: `${slug}:${parent}`,
      relation: RELATIONS.includes(e.relation) ? e.relation : 'paraphrase',
      distortion: DISTORTIONS.includes(e.distortion) ? e.distortion : 'none',
      before: str(e.before),
      after: str(e.after),
      evidence: e.evidence === 'documented' ? 'documented' : 'inferred',
    })
  }
  const corrections: Correction[] = (Array.isArray(raw.corrections) ? raw.corrections : [])
    .filter((c: any) => str(c?.title) || str(c?.outlet))
    .map((c: any) => ({
      outlet: str(c.outlet),
      title: str(c.title),
      url: str(c.url),
      published_at: str(c.published_at) || null,
    }))
  return {
    slug,
    claim: str(raw.claim),
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((x: unknown) => typeof x === 'string') : [],
    summary: str(raw.summary),
    naive_answer: str(raw.naive_answer),
    sources,
    edges,
    corrections,
  }
}

const modules = import.meta.glob('../../seed/*.json', { eager: true, import: 'default' }) as Record<string, unknown>

const all = Object.entries(modules)
  .map(([path, raw]) => ({ draft: /\/_[^/]*$/.test(path), c: normalizeCase(raw) }))
  .filter((x): x is { draft: boolean; c: ClaimCase } => x.c !== null && x.c.sources.length > 0)

const real = all.filter((x) => !x.draft)

/** Seed cases bundled with the app. Files starting with "_" are drafts, used only when nothing else exists. */
export const cases: ClaimCase[] = (real.length ? real : all).map((x) => x.c)
export const usingDraftSeed = real.length === 0 && all.length > 0
