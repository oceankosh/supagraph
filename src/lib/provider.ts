import type { Correction, Edge, Source } from '../types'
import { cases } from './cases'
import { depthOf, jaccard, parentMap, tokens, validEdges } from './graph'
import { supabase } from './supabase'

export const mode: 'supabase' | 'local' = supabase ? 'supabase' : 'local'

export type Phase = 'idle' | 'searching' | 'collecting' | 'tracing' | 'done' | 'miss' | 'error'

export interface TraceMeta {
  claim: string
  /** how the answer was produced */
  origin: 'cache' | 'live' | 'bundled'
  similarity: number | null
  naive_answer: string
  summary: string
  corrections: Correction[]
  /** verdict computed in Postgres by claim_verdict(), when the trace came from Supabase */
  serverVerdict: unknown | null
  /** shown in the status line, e.g. when the app fell back to a bundled trace */
  note: string | null
}

export interface Handlers {
  onMeta(meta: TraceMeta): void
  onPhase(phase: Phase): void
  onSource(source: Source): void
  onEdge(edge: Edge): void
  onDone(): void
  onMiss(message: string): void
  onError(message: string): void
}

const SOURCE_MS = 150
const EDGE_MS = 210

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Play a finished trace back: first the sources an agent would find, then the derivations, leaves first. */
async function replay(sources: Source[], edgesIn: Edge[], h: Handlers, alive: () => boolean) {
  const edges = validEdges(sources, edgesIn)
  const pm = parentMap(edges)
  const byDate = [...sources].sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? ''))
  h.onPhase('collecting')
  for (const s of byDate) {
    await sleep(SOURCE_MS)
    if (!alive()) return
    h.onSource(s)
  }
  await sleep(900)
  if (!alive()) return
  h.onPhase('tracing')
  const ordered = [...edges].sort((a, b) => depthOf(b.child, pm) - depthOf(a.child, pm))
  for (const e of ordered) {
    await sleep(EDGE_MS)
    if (!alive()) return
    h.onEdge(e)
  }
  await sleep(700)
  if (alive()) h.onDone()
}

function bestLocalCase(text: string) {
  const q = tokens(text)
  let best: { score: number; c: (typeof cases)[number] } | null = null
  for (const c of cases) {
    const score = Math.max(...[c.claim, ...c.aliases].map((t) => jaccard(q, tokens(t))))
    if (!best || score > best.score) best = { score, c }
  }
  return best
}

async function traceLocal(text: string, h: Handlers, alive: () => boolean, note: string | null = null) {
  await sleep(450)
  if (!alive()) return
  const best = bestLocalCase(text)
  if (!best || best.score < 0.3) {
    h.onMiss('No stored trace matches this claim. Connect Supabase to trace new claims live.')
    return
  }
  h.onMeta({
    claim: best.c.claim,
    origin: 'bundled',
    similarity: null,
    naive_answer: best.c.naive_answer,
    summary: best.c.summary,
    corrections: best.c.corrections,
    serverVerdict: null,
    note,
  })
  await replay(best.c.sources, best.c.edges, h, alive)
}

const sourceFromRow = (r: any): Source => ({
  id: r.id,
  key: r.key,
  kind: r.kind,
  outlet: r.outlet ?? r.domain ?? r.key,
  domain: r.domain ?? '',
  url: r.url ?? '',
  url_verified: r.url_verified === true,
  title: r.title ?? '',
  published_at: r.published_at ?? null,
  claim_text: r.claim_text ?? '',
  signals: r.signals ?? [],
})

const edgeFromRow = (r: any): Edge => ({
  id: r.id,
  child: r.child_id,
  parent: r.parent_id,
  relation: r.relation,
  distortion: r.distortion,
  before: r.before_text ?? '',
  after: r.after_text ?? '',
  evidence: r.evidence === 'documented' ? 'documented' : 'inferred',
})

async function fetchGraph(claimId: string) {
  const [s, e] = await Promise.all([
    supabase!.from('sources').select('*').eq('claim_id', claimId),
    supabase!.from('edges').select('*').eq('claim_id', claimId),
  ])
  if (s.error) throw new Error(s.error.message)
  if (e.error) throw new Error(e.error.message)
  return { sources: (s.data ?? []).map(sourceFromRow), edges: (e.data ?? []).map(edgeFromRow) }
}

/** Edge Function unavailable: match by keywords against the claims table and read the graph and verdict from Postgres. */
async function traceViaDatabase(text: string, h: Handlers, alive: () => boolean): Promise<boolean> {
  const { data: rows, error } = await supabase!
    .from('claims')
    .select('id, text, aliases, summary, naive_answer, corrections')
    .eq('status', 'ready')
    .limit(200)
  if (error || !rows?.length) return false
  const q = tokens(text)
  let best: { score: number; row: any } | null = null
  for (const row of rows) {
    const score = Math.max(...[row.text, ...(row.aliases ?? [])].map((t: string) => jaccard(q, tokens(t))))
    if (!best || score > best.score) best = { score, row }
  }
  if (!best || best.score < 0.3 || !alive()) return false
  const [g, v] = await Promise.all([fetchGraph(best.row.id), supabase!.rpc('claim_verdict', { p_claim: best.row.id })])
  if (!g.sources.length || !alive()) return false
  h.onMeta({
    claim: best.row.text,
    origin: 'cache',
    similarity: null,
    naive_answer: best.row.naive_answer ?? '',
    summary: best.row.summary ?? '',
    corrections: best.row.corrections ?? [],
    serverVerdict: v.data ?? null,
    note: 'Read from Supabase Postgres · matched by keywords (Edge Function unavailable)',
  })
  await replay(g.sources, g.edges, h, alive)
  return true
}

async function traceSupabase(text: string, h: Handlers, alive: () => boolean, onCleanup: (fn: () => void) => void) {
  const { data, error } = await supabase!.functions.invoke('trace', { body: { claim: text } })
  if (!alive()) return
  if (error) {
    const detail = await (error as any).context?.json?.().catch(() => null)
    const reason: string = detail?.error ?? error.message
    console.error('trace function:', reason)
    if (!alive()) return
    // Never leave the stage empty. First try Postgres directly, then the bundled trace, and say which on screen.
    try {
      if (await traceViaDatabase(text, h, alive)) return
    } catch (err) {
      console.warn('database fallback failed', err)
    }
    if (!alive()) return
    const local = bestLocalCase(text)
    if (local && local.score >= 0.3) {
      console.warn('using the bundled trace')
      await traceLocal(text, h, alive, 'Supabase function unreachable · showing the bundled trace')
      return
    }
    h.onError(`trace function failed: ${reason}`)
    return
  }
  const claim = data?.claim
  if (data?.status === 'miss' || !claim) {
    h.onMiss(data?.message ?? 'No stored trace matches this claim, and live tracing is not configured.')
    return
  }
  const meta: TraceMeta = {
    claim: claim.text,
    origin: data.status === 'hit' ? 'cache' : 'live',
    similarity: typeof data.similarity === 'number' ? data.similarity : null,
    naive_answer: claim.naive_answer ?? '',
    summary: claim.summary ?? '',
    corrections: claim.corrections ?? [],
    serverVerdict: data.verdict ?? null,
    note: null,
  }
  h.onMeta(meta)

  if (data.status === 'hit') {
    const g = await fetchGraph(claim.id)
    if (alive()) await replay(g.sources, g.edges, h, alive)
    return
  }

  // Live trace: the Edge Function inserts rows in the background. Realtime pushes each one here as it lands;
  // a slow poll of the same tables covers a blocked websocket or a subscription that came up late.
  h.onPhase('collecting')
  let finished = false
  let completing = false
  let poll: ReturnType<typeof setInterval> | undefined
  // the Edge Function has a 150 s wall clock: never wait on a dead trace forever
  const deadline = setTimeout(
    () => finish(false, 'The live trace did not finish in time. Try again or use a traced claim.'),
    165_000,
  )
  const finish = (ok: boolean, message?: string) => {
    if (finished || !alive()) return
    finished = true
    clearTimeout(deadline)
    clearInterval(poll)
    if (ok) h.onDone()
    else h.onError(message ?? 'Live trace failed.')
  }
  const showStored = async () => {
    const g = await fetchGraph(claim.id)
    if (finished || !alive()) return
    g.sources.forEach(h.onSource)
    if (g.edges.length) h.onPhase('tracing')
    g.edges.forEach(h.onEdge)
  }
  const complete = async (row: any) => {
    if (completing || finished) return
    completing = true
    try {
      await showStored() // everything stored is on screen before the verdict
      const { data: v } = await supabase!.rpc('claim_verdict', { p_claim: claim.id })
      if (finished || !alive()) return
      h.onMeta({ ...meta, naive_answer: row.naive_answer ?? '', summary: row.summary ?? '', serverVerdict: v ?? null })
      finish(true)
    } catch (err) {
      completing = false
      console.warn(err)
    }
  }
  const sync = async () => {
    if (finished || completing || !alive()) return
    try {
      await showStored()
      const c = await supabase!.from('claims').select('status,summary,naive_answer').eq('id', claim.id).single()
      if (c.data?.status === 'ready') await complete(c.data)
      else if (c.data?.status === 'failed') finish(false, c.data.summary || 'Live trace failed.')
    } catch (err) {
      console.warn(err)
    }
  }
  const filter = `claim_id=eq.${claim.id}`
  const channel = supabase!
    .channel(`trace-${claim.id}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'sources', filter }, (p) => {
      if (!finished && alive()) h.onSource(sourceFromRow(p.new))
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'edges', filter }, (p) => {
      if (finished || !alive()) return
      h.onPhase('tracing')
      h.onEdge(edgeFromRow(p.new))
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'claims', filter: `id=eq.${claim.id}` }, (p) => {
      const row: any = p.new
      if (row.status === 'ready') void complete(row)
      else if (row.status === 'failed') finish(false, row.summary || 'Live trace failed.')
    })
    .subscribe((status) => {
      if (status === 'SUBSCRIBED') void sync()
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') console.warn('Realtime unavailable, polling instead:', status)
    })
  poll = setInterval(sync, 2500)
  onCleanup(() => {
    clearTimeout(deadline)
    clearInterval(poll)
    void supabase!.removeChannel(channel)
  })
}

/** Start a trace. Returns a cancel function. */
export function runTrace(text: string, h: Handlers): () => void {
  let live = true
  const cleanups: (() => void)[] = []
  const alive = () => live
  h.onPhase('searching')
  const run = supabase ? traceSupabase(text, h, alive, (fn) => cleanups.push(fn)) : traceLocal(text, h, alive)
  run.catch((err) => {
    if (live) h.onError(err instanceof Error ? err.message : String(err))
  })
  return () => {
    live = false
    cleanups.forEach((fn) => fn())
  }
}
