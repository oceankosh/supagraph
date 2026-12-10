// supagraph · trace
// POST { "claim": "..." }  (or GET ?claim=...)
//
// 1. Embeds the claim with gte-small, built into the Edge runtime (no external key).
// 2. Looks for an already-traced claim by meaning (pgvector).
//      hit  -> returns the verdict an agent needs, computed in Postgres by a recursive CTE.
//      miss -> starts a live web trace in the background and returns at once;
//              sources and edges are inserted one by one and reach the browser through Realtime.
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'
import Anthropic from 'npm:@anthropic-ai/sdk'

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void }
declare const Supabase: { ai: { Session: new (model: string) => { run(input: string, opts: Record<string, unknown>): Promise<unknown> } } }

// Measured on the live project with gte-small: paraphrases of a traced claim score 0.913-0.984,
// different claims on the same topic up to 0.908. A negated claim still scores high (0.956): embeddings do not see polarity.
const THRESHOLD = Number(Deno.env.get('MATCH_THRESHOLD') ?? '0.91')
const MODEL = Deno.env.get('TRACE_MODEL') ?? 'claude-opus-5-5'
const EFFORT = Deno.env.get('TRACE_EFFORT') ?? 'low'
const MAX_SEARCHES = Number(Deno.env.get('TRACE_MAX_SEARCHES') ?? '5')
// below the browser's 165 s wait, so a retry never rejoins a dead trace
const STALE_TRACE_MS = 150_000
// the worker has a 150 s wall clock: leave room to store the rows and to mark a failure
const RESEARCH_BUDGET_MS = 110_000
const MAX_LIVE_TRACES_PER_HOUR = Number(Deno.env.get('MAX_LIVE_TRACES_PER_HOUR') ?? '40')

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-retry-count, traceparent, tracestate, baggage',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function admin(): SupabaseClient {
  let key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  try {
    const keys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}')
    if (typeof keys.default === 'string') key = keys.default
  } catch {
    // fall back to the legacy service role key
  }
  return createClient(Deno.env.get('SUPABASE_URL')!, key, { auth: { persistSession: false, autoRefreshToken: false } })
}

const session = new Supabase.ai.Session('gte-small')
async function embed(text: string): Promise<number[]> {
  const out = await session.run(text, { mean_pool: true, normalize: true })
  return Array.from(out as ArrayLike<number>)
}

// ---------- live trace ----------

const KINDS = ['paper', 'press_release', 'news', 'blog', 'social', 'other']
const RELATIONS = ['quote', 'paraphrase', 'summary', 'inference']
const DISTORTIONS = ['none', 'caveat_dropped', 'number_changed', 'correlation_to_cause', 'scope_inflated', 'certainty_inflated']

const SYSTEM = `You trace the provenance of a claim found on the web, for an AI agent that must decide how much to trust it.

Use web search to find:
1. sources that repeat the claim (news, blogs, social posts),
2. the earliest or primary sources they derive from (a paper, a dataset, a press release, an original post),
3. for each source, which earlier source it most plausibly took the claim from, and whether the meaning changed on the way.

Hard rules:
- Never invent a source or a URL. Every source must come from your search results, with the URL exactly as returned.
- You have at most ${MAX_SEARCHES} searches. Spend them on finding the origin, not on more repetitions.
- You judge how faithfully the claim was passed along, not whether it is true.
- Label distortion honestly. Use "none" when a source reports its parent fairly.
- "before" and "after" are your own paraphrases of at most 25 words each. No long quotations.

Reply with one JSON object and nothing else (no prose, no markdown fence):
{
  "summary": "1-2 sentences: what the provenance shows",
  "naive_answer": "one sentence a naive search agent would conclude from counting sources",
  "sources": [
    {
      "key": "short_unique_snake_case_id",
      "kind": "paper | press_release | news | blog | social | other",
      "outlet": "publication name",
      "domain": "example.com",
      "url": "https://...",
      "title": "headline or title",
      "published_at": "YYYY-MM-DD or null",
      "claim_text": "max 25 words: how this source states the claim",
      "signals": []
    }
  ],
  "edges": [
    {
      "child": "key of the deriving source",
      "parent": "key of the source it derives from",
      "relation": "quote | paraphrase | summary | inference",
      "distortion": "none | caveat_dropped | number_changed | correlation_to_cause | scope_inflated | certainty_inflated",
      "before": "what the parent said",
      "after": "what the child said",
      "evidence": "documented | inferred"
    }
  ]
}

Give 6 to 14 sources. A source with no earlier source in the list is a root and has no edge. Every other source has exactly one edge to a parent that is also in "sources". "evidence" is "documented" only when the child itself cites or links the parent. "signals" may contain any of: pay_to_publish, no_peer_review, new_domain, near_identical_wording, retracted, shared_owner, preprint.`

async function research(apiKey: string, claim: string) {
  const client = new Anthropic({ apiKey, maxRetries: 0 })
  const started = Date.now()
  const params: Record<string, unknown> = {
    model: MODEL,
    max_tokens: 12000,
    output_config: { effort: EFFORT },
    system: SYSTEM,
    tools: [{ type: 'web_search_20260318', name: 'web_search', max_uses: MAX_SEARCHES }],
  }
  const messages: any[] = [{ role: 'user', content: `Trace this claim:\n\n"${claim.replace(/"/g, "'")}"` }]

  // Opt in to server-side fallback: if a safety classifier declines the request, the API re-runs it on a fallback model.
  let useFallback = true
  const call = async (container?: string) => {
    const body: any = { ...params, messages, ...(container ? { container } : {}) }
    const remaining = RESEARCH_BUDGET_MS - (Date.now() - started)
    if (remaining < 8_000) throw new Error('the web search did not finish in time')
    const opts = { timeout: remaining }
    if (useFallback) {
      try {
        return await client.beta.messages.create(
          { ...body, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          opts,
        )
      } catch (err) {
        if (!(err instanceof Anthropic.BadRequestError)) throw err
        useFallback = false // this account or model does not take the parameter: continue without it
      }
    }
    return await client.messages.create(body, opts)
  }

  const seenUrls = new Set<string>()
  const collect = (content: any[]) => {
    for (const block of content ?? [])
      if (block.type === 'web_search_tool_result' && Array.isArray(block.content))
        for (const r of block.content) if (typeof r?.url === 'string') seenUrls.add(r.url)
  }

  let response: any = await call()
  let container: string | undefined = response.container?.id
  collect(response.content)
  // a long server-tool turn can pause: send it back unchanged and the server resumes it
  for (let i = 0; i < 3 && response.stop_reason === 'pause_turn'; i++) {
    messages.push({ role: 'assistant', content: response.content })
    response = await call(container)
    container = response.container?.id ?? container
    collect(response.content)
  }
  if (response.stop_reason === 'refusal') throw new Error('the model declined to trace this claim')
  if (response.stop_reason === 'pause_turn') throw new Error('the web search did not finish in time')

  const text = (response.content ?? [])
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('')
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('the model returned no JSON')
  const raw = JSON.parse(text.slice(start, end + 1))

  const str = (v: unknown, max = 400) => (typeof v === 'string' ? v.slice(0, max) : '')
  // a date Postgres would reject (2021-02-30) must not cost us the whole source row
  const validDate = (v: unknown) => {
    const d = str(v).slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null
    const t = new Date(`${d}T00:00:00Z`)
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d ? d : null
  }
  const keys = new Set<string>()
  const sources = (Array.isArray(raw.sources) ? raw.sources : [])
    .filter((s: any) => str(s?.key) && /^https?:\/\//.test(str(s?.url, 2000)) && !keys.has(s.key) && keys.add(s.key))
    .slice(0, 16)
    .map((s: any) => ({
      key: str(s.key, 80),
      kind: KINDS.includes(s.kind) ? s.kind : 'other',
      outlet: str(s.outlet, 120) || str(s.domain, 120),
      domain: str(s.domain, 120),
      url: str(s.url, 2000),
      url_verified: seenUrls.has(s.url),
      title: str(s.title),
      published_at: validDate(s.published_at),
      claim_text: str(s.claim_text),
      signals: Array.isArray(s.signals) ? s.signals.filter((x: unknown) => typeof x === 'string').slice(0, 6) : [],
    }))
  const kept = new Set(sources.map((s: any) => s.key))
  const pairs = new Set<string>()
  const edges = (Array.isArray(raw.edges) ? raw.edges : [])
    .filter((e: any) => {
      if (!kept.has(e?.child) || !kept.has(e?.parent) || e.child === e.parent) return false
      // A-from-B and B-from-A together would leave a cluster with no root at all
      if (pairs.has(`${e.child}>${e.parent}`) || pairs.has(`${e.parent}>${e.child}`)) return false
      pairs.add(`${e.child}>${e.parent}`)
      return true
    })
    .map((e: any) => ({
      child: e.child as string,
      parent: e.parent as string,
      relation: RELATIONS.includes(e.relation) ? e.relation : 'paraphrase',
      distortion: DISTORTIONS.includes(e.distortion) ? e.distortion : 'none',
      before_text: str(e.before),
      after_text: str(e.after),
      evidence: e.evidence === 'documented' ? 'documented' : 'inferred',
    }))
  if (sources.length === 0) throw new Error('no sources found for this claim')
  return { summary: str(raw.summary, 600), naive_answer: str(raw.naive_answer, 400), sources, edges }
}

async function liveTrace(db: SupabaseClient, apiKey: string, claimId: string, claim: string) {
  try {
    const graph = await research(apiKey, claim)
    const idByKey = new Map<string, string>()
    // most recent first: the order in which a searching agent meets them
    graph.sources.sort((a: any, b: any) => (b.published_at ?? '').localeCompare(a.published_at ?? ''))
    for (const s of graph.sources) {
      const { data, error } = await db.from('sources').insert({ claim_id: claimId, ...s }).select('id').single()
      if (error) console.error('source insert', error.message)
      if (data) idByKey.set(s.key, data.id)
      await sleep(170)
    }
    if (idByKey.size === 0) throw new Error('no sources could be stored')
    await sleep(600)
    for (const e of graph.edges) {
      const child_id = idByKey.get(e.child)
      const parent_id = idByKey.get(e.parent)
      if (!child_id || !parent_id) continue
      const { child: _c, parent: _p, ...rest } = e
      const { error } = await db.from('edges').insert({ claim_id: claimId, child_id, parent_id, ...rest })
      if (error) console.error('edge insert', error.message)
      await sleep(220)
    }
    await sleep(400)
    await db.from('claims').update({ status: 'ready', summary: graph.summary, naive_answer: graph.naive_answer }).eq('id', claimId)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('live trace failed', message)
    await db.from('claims').update({ status: 'failed', summary: `Live trace failed: ${message}`.slice(0, 300) }).eq('id', claimId)
  }
}

// ---------- handler ----------

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  try {
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    const claim = String(body?.claim ?? new URL(req.url).searchParams.get('claim') ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400)
    if (claim.length < 8) return json({ error: 'Send { "claim": "..." } with the claim to trace.' }, 400)

    const db = admin()

    // Seed claims are inserted by SQL without embeddings: fill them in on first use.
    const { data: pending } = await db.from('claims').select('id, text').is('embedding', null).limit(6)
    for (const row of pending ?? []) {
      await db.from('claims').update({ embedding: await embed(row.text) }).eq('id', row.id)
    }

    const embedding = await embed(claim)
    const { data: matches, error: matchError } = await db.rpc('match_claims', {
      query_embedding: embedding,
      match_threshold: 0,
      match_count: 1,
    })
    if (matchError) throw new Error(`match_claims: ${matchError.message}`)
    const best = matches?.[0] as { id: string; text: string; similarity: number } | undefined
    const nearest = best ? { text: best.text, similarity: Number(best.similarity.toFixed(3)) } : null

    if (best && best.similarity >= THRESHOLD) {
      const { data: c, error } = await db
        .from('claims')
        .select('id, text, slug, summary, naive_answer, corrections, status, origin, hits, created_at')
        .eq('id', best.id)
        .single()
      if (error || !c) throw new Error(`claim lookup: ${error?.message}`)
      const stale = c.status === 'tracing' && Date.now() - new Date(c.created_at).getTime() > STALE_TRACE_MS
      if (stale) {
        await db.from('claims').update({ status: 'failed', summary: 'Live trace timed out.' }).eq('id', c.id)
      } else if (c.status === 'tracing') {
        return json({ status: 'tracing', similarity: nearest!.similarity, claim: c })
      } else {
        EdgeRuntime.waitUntil((async () => void (await db.from('claims').update({ hits: c.hits + 1 }).eq('id', c.id)))())
        const { data: verdict, error: verdictError } = await db.rpc('claim_verdict', { p_claim: c.id })
        if (verdictError) console.error('claim_verdict', verdictError.message)
        return json({ status: 'hit', similarity: nearest!.similarity, claim: c, verdict: verdict ?? null })
      }
    }

    const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
    if (!apiKey) {
      return json({
        status: 'miss',
        nearest,
        message: nearest
          ? `No traced claim is close enough in meaning (nearest: "${nearest.text}", similarity ${nearest.similarity}). Live tracing is off: set the ANTHROPIC_API_KEY secret to trace new claims.`
          : 'No traced claims yet, and live tracing is off: set the ANTHROPIC_API_KEY secret to trace new claims.',
      })
    }

    const { count: recent } = await db
      .from('claims')
      .select('id', { count: 'exact', head: true })
      .eq('origin', 'live')
      .gte('created_at', new Date(Date.now() - 3_600_000).toISOString())
    if ((recent ?? 0) >= MAX_LIVE_TRACES_PER_HOUR) {
      return json({ status: 'miss', nearest, message: 'Live tracing is busy right now. Try one of the traced claims.' })
    }

    const { data: created, error: insertError } = await db
      .from('claims')
      .insert({ text: claim, status: 'tracing', origin: 'live', embedding })
      .select('id, text, slug, summary, naive_answer, corrections, status, origin')
      .single()
    if (insertError || !created) throw new Error(`claim insert: ${insertError?.message}`)
    EdgeRuntime.waitUntil(liveTrace(db, apiKey, created.id, claim))
    return json({ status: 'tracing', similarity: null, nearest, claim: created })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error('trace failed', message)
    return json({ error: message }, 500)
  }
})
