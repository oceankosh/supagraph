import type { Distortion, Edge, Relation, Source, SourceKind, Verdict } from '../types'

export const DISTORTION_LABEL: Record<Distortion, string> = {
  none: 'passed along faithfully',
  caveat_dropped: 'caveat dropped',
  number_changed: 'number changed',
  correlation_to_cause: 'correlation became cause',
  scope_inflated: 'scope inflated',
  certainty_inflated: 'certainty inflated',
}

export const KIND_LABEL: Record<SourceKind, string> = {
  paper: 'Paper',
  press_release: 'Press release',
  news: 'News',
  blog: 'Blog',
  social: 'Social',
  other: 'Other',
}

export const RELATION_LABEL: Record<Relation, string> = {
  quote: 'quotes',
  paraphrase: 'paraphrases',
  summary: 'summarises',
  inference: 'infers from',
}

export const NOTE =
  'Measures how faithfully the claim was passed along, not whether the original is true.'

export function parentMap(edges: Edge[]) {
  const m = new Map<string, string[]>()
  for (const e of edges) {
    const a = m.get(e.child)
    if (a) a.push(e.parent)
    else m.set(e.child, [e.parent])
  }
  return m
}

export function childMap(edges: Edge[]) {
  const m = new Map<string, string[]>()
  for (const e of edges) {
    const a = m.get(e.parent)
    if (a) a.push(e.child)
    else m.set(e.parent, [e.child])
  }
  return m
}

/** Ultimate ancestors of a node (itself if it has no parent). Cycle-safe. */
export function rootsOf(id: string, pm: Map<string, string[]>): string[] {
  const out = new Set<string>()
  const seen = new Set<string>()
  const stack = [id]
  while (stack.length) {
    const cur = stack.pop()!
    if (seen.has(cur)) continue
    seen.add(cur)
    const ps = pm.get(cur)
    if (!ps || ps.length === 0) out.add(cur)
    else stack.push(...ps)
  }
  return [...out].sort()
}

export function descendantsOf(id: string, cm: Map<string, string[]>): Set<string> {
  const out = new Set<string>()
  const stack = [...(cm.get(id) ?? [])]
  while (stack.length) {
    const cur = stack.pop()!
    if (out.has(cur) || cur === id) continue
    out.add(cur)
    stack.push(...(cm.get(cur) ?? []))
  }
  return out
}

/** Shortest number of hops from a node up to any root. */
export function depthOf(id: string, pm: Map<string, string[]>): number {
  let frontier = [id]
  const seen = new Set<string>([id])
  let d = 0
  while (frontier.length) {
    const next: string[] = []
    for (const cur of frontier) {
      const ps = pm.get(cur)
      if (!ps || ps.length === 0) return d
      for (const p of ps) if (!seen.has(p)) (seen.add(p), next.push(p))
    }
    frontier = next
    d++
  }
  return d
}

export function validEdges(sources: Source[], edges: Edge[]) {
  const ids = new Set(sources.map((s) => s.id))
  return edges.filter((e) => ids.has(e.child) && ids.has(e.parent) && e.child !== e.parent)
}

/** What the scoreboard shows while the trace is still running. */
export function liveStats(sources: Source[], edges: Edge[]) {
  const pm = parentMap(validEdges(sources, edges))
  let roots = 0
  for (const s of sources) if (!pm.get(s.id)?.length) roots++
  return { total: sources.length, roots }
}

const STOP = new Set(
  'a an the of to in on for and or is are was were be can could may might will you your it its this that with by as at from new study says say shows show finds find'.split(
    ' ',
  ),
)

export function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOP.has(w))
      .map((w) => w.replace(/(ing|es|s)$/, '')),
  )
}

export function jaccard(a: Set<string>, b: Set<string>) {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

export function computeVerdict(claim: string, sources: Source[], edgesIn: Edge[]): Verdict {
  const byId = new Map(sources.map((s) => [s.id, s]))
  const edges = validEdges(sources, edgesIn)
  const pm = parentMap(edges)
  const cm = childMap(edges)

  const roots = sources
    .filter((s) => !pm.get(s.id)?.length)
    .map((s) => ({
      id: s.id,
      outlet: s.outlet,
      title: s.title,
      url: s.url,
      kind: s.kind,
      published_at: s.published_at,
      sources_downstream: descendantsOf(s.id, cm).size,
    }))
    .sort((a, b) => b.sources_downstream - a.sources_downstream)

  const distorted = edges
    .filter((e) => e.distortion !== 'none')
    .map((e) => ({
      e,
      hop: depthOf(e.parent, pm) + 1,
      inheriting: descendantsOf(e.child, cm).size + 1,
    }))
    .sort((a, b) => a.hop - b.hop || b.inheriting - a.inheriting)

  const first = distorted[0]
  const maxHops = sources.reduce((m, s) => Math.max(m, depthOf(s.id, pm)), 0)

  // manipulation signals: documented tags + near-identical wording between sources
  const signals: Record<string, number> = {}
  for (const s of sources) for (const tag of s.signals) signals[tag] = (signals[tag] ?? 0) + 1
  const toks = sources.map((s) => tokens(s.claim_text || s.title))
  const twins = new Set<number>()
  for (let i = 0; i < sources.length; i++)
    for (let j = i + 1; j < sources.length; j++)
      if (jaccard(toks[i], toks[j]) >= 0.6) (twins.add(i), twins.add(j))
  if (twins.size) signals.near_identical_wording = Math.max(signals.near_identical_wording ?? 0, twins.size)

  const n = sources.length
  const k = roots.length
  const top = roots[0]
  const hasPrimary = roots.some((r) => r.kind === 'paper' && r.sources_downstream > 0)

  let confidence: Verdict['confidence']
  if (n === 0) confidence = { level: 'unknown', reason: 'No sources found.' }
  else if (edges.length === 0)
    confidence = { level: 'unknown', reason: 'No derivations traced yet: independence is unproven.' }
  else if (k === 1)
    confidence = {
      level: 'low',
      reason: `All ${n} sources trace back to a single origin. This is one voice repeated, not ${n} confirmations.`,
    }
  else if (k === 2)
    confidence = { level: 'medium', reason: `${n} sources reduce to 2 independent origins.` }
  else
    confidence = {
      level: hasPrimary ? 'high' : 'medium',
      reason: `${n} sources reduce to ${k} independent origins${hasPrimary ? ' with primary studies at the root' : ', but no primary source was found'}.`,
    }
  if (first && first.inheriting / n >= 0.5) {
    confidence.reason += ` ${first.inheriting} of ${n} sources inherit a change made at hop ${first.hop} (${DISTORTION_LABEL[first.e.distortion]}).`
    if (confidence.level === 'high') confidence.level = 'medium'
  }

  return {
    claim,
    sources_found: n,
    independent_roots: k,
    root_source:
      top && top.sources_downstream > 0
        ? {
            id: top.id,
            outlet: top.outlet,
            title: top.title,
            url: top.url,
            kind: top.kind,
            published_at: top.published_at,
            sources_downstream: top.sources_downstream,
          }
        : null,
    roots: roots.map(({ published_at: _p, ...r }) => r),
    max_hops: maxHops,
    first_distortion: first
      ? {
          edge_id: first.e.id,
          hop: first.hop,
          from: byId.get(first.e.parent)!.outlet,
          to: byId.get(first.e.child)!.outlet,
          type: first.e.distortion,
          before: first.e.before,
          after: first.e.after,
          sources_inheriting: first.inheriting,
        }
      : null,
    distorted_hops: distorted.length,
    signals,
    confidence,
    note: NOTE,
  }
}
