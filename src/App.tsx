import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import GraphCanvas, { type Selection } from './components/GraphCanvas'
import { cases, usingDraftSeed } from './lib/cases'
import { DISTORTION_LABEL, KIND_LABEL, RELATION_LABEL, computeVerdict, liveStats } from './lib/graph'
import { mode, runTrace, type Phase, type TraceMeta } from './lib/provider'
import type { Edge, Source } from './types'
import { supabase } from './lib/supabase'

const STATUS: Record<Phase, string> = {
  idle: 'Paste a claim an agent just found on the web.',
  searching: 'Embedding the claim · searching traced claims by meaning…',
  collecting: 'Collecting sources that repeat the claim…',
  tracing: 'Tracing who took it from whom…',
  done: 'Trace complete.',
  miss: '',
  error: '',
}

const SIGNAL_LABEL: Record<string, string> = {
  near_identical_wording: 'near-identical wording',
  pay_to_publish: 'pay-to-publish journal',
  new_domain: 'newly registered domain',
  no_peer_review: 'no peer review',
  fake_institute: 'institute exists only as a website',
  retracted: 'retracted',
  retracted_and_republished: 'retracted and republished',
  shared_owner: 'shared ownership',
}

const label = (tag: string) => SIGNAL_LABEL[tag] ?? tag.replace(/_/g, ' ')

function Link({ href, children }: { href: string; children: React.ReactNode }) {
  if (!/^https?:\/\//.test(href)) return <>{children}</>
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  )
}

// What a live trace involves, shown in turn while the Edge Function works (a new claim takes about a minute).
const LIVE_STEPS = [
  'Claude is searching the web for sources that repeat this claim',
  'Reading what each source actually says, and when it said it',
  'Working out who took the claim from whom',
  'Comparing the wording hop by hop to find where the meaning changed',
  'Sources are written to Postgres and will appear here one by one',
]
// candidate sources flickering in and out around the search: [left %, top %, hue, delay s]
const GHOSTS: [number, number, number, number][] = [
  [16, 26, 153, 0], [80, 20, 268, 0.9], [88, 56, 28, 1.7], [72, 82, 198, 2.6],
  [24, 78, 328, 0.5], [10, 52, 52, 3.1], [38, 12, 232, 2.1], [60, 90, 100, 1.3],
]
const devPreviewThinking = import.meta.env.DEV && new URLSearchParams(window.location.search).has('thinking')

/** Shown on the empty stage while a trace is running and no source has arrived yet. */
function Thinking({ live }: { live: boolean }) {
  const [sec, setSec] = useState(0)
  useEffect(() => {
    setSec(0)
    const id = setInterval(() => setSec((s) => s + 1), 1000)
    return () => clearInterval(id)
  }, [live])
  const line = live ? LIVE_STEPS[Math.floor(sec / 4) % LIVE_STEPS.length] : 'Looking for this claim among the ones already traced, by meaning'
  return (
    <div className="thinking" role="status">
      {live &&
        GHOSTS.map(([x, y, hue, delay], i) => (
          <span key={i} className="ghost" style={{ left: `${x}%`, top: `${y}%`, ['--h' as any]: hue, animationDelay: `${delay}s` }} />
        ))}
      <div className="orbits">
        <span className="pulse" />
        <span className="pulse p2" />
        <span className="pulse p3" />
        <span className="ring r1">
          <i />
        </span>
        <span className="ring r2">
          <i />
          <i />
        </span>
        <span className="ring r3">
          <i />
          <i />
          <i />
        </span>
        <span className="core" />
      </div>
      <div className="thinking-title">{live ? 'Tracing a new claim live' : 'Checking the semantic cache'}</div>
      <div className="thinking-line" key={line}>
        {line}
      </div>
      {live && (
        <div className="thinking-meta">
          {Math.floor(sec / 60)}:{String(sec % 60).padStart(2, '0')} · a claim nobody traced before takes about a minute
        </div>
      )}
    </div>
  )
}

// One-click demo queries. None of them is stored word for word: the Edge Function embeds the question
// and pgvector finds the claim that was already traced.
const DEMO_QUERIES = [
  { text: 'Is dark chocolate good for weight loss?', tag: 'paraphrase' },
  { text: 'Scientists say a chocolate diet helps you lose weight faster', tag: 'paraphrase' },
  { text: 'Does the Mediterranean diet lower the risk of heart disease?', tag: 'paraphrase' },
  { text: 'Does a glass of red wine equal an hour at the gym?', tag: 'traced live' },
]

export default function App() {
  const [query, setQuery] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [meta, setMeta] = useState<TraceMeta | null>(null)
  const [sources, setSources] = useState<Source[]>([])
  const [edges, setEdges] = useState<Edge[]>([])
  const [selected, setSelected] = useState<Selection | null>(null)
  const [message, setMessage] = useState('')
  const [showJson, setShowJson] = useState(false)
  const cancel = useRef<(() => void) | null>(null)

  const start = useCallback((text: string) => {
    const claim = text.trim()
    if (!claim) return
    cancel.current?.()
    setQuery(claim)
    setSources([])
    setEdges([])
    setSelected(null)
    setMeta(null)
    setMessage('')
    setShowJson(false)
    cancel.current = runTrace(claim, {
      onMeta: setMeta,
      onPhase: setPhase,
      onSource: (s) => setSources((prev) => (prev.some((p) => p.id === s.id) ? prev : [...prev, s])),
      onEdge: (e) => setEdges((prev) => (prev.some((p) => p.id === e.id) ? prev : [...prev, e])),
      onDone: () => setPhase('done'),
      onMiss: (m) => (setMessage(m), setPhase('miss')),
      onError: (m) => (setMessage(m), setPhase('error')),
    })
  }, [])

  useEffect(() => () => cancel.current?.(), [])

  // Nothing is traced until the visitor asks for it: the page opens on the explanation.
  const touched = useRef(false)

  const stats = useMemo(() => liveStats(sources, edges), [sources, edges])
  const verdict = useMemo(
    () => (sources.length ? computeVerdict(meta?.claim ?? query, sources, edges) : null),
    [meta, query, sources, edges],
  )
  const done = phase === 'done' && !!verdict
  const alarmEdgeId = done ? (verdict!.first_distortion?.edge_id ?? null) : null

  // When the trace finishes, open the hop where the claim changed.
  useEffect(() => {
    if (!alarmEdgeId || window.innerWidth < 860) return
    const id = setTimeout(() => setSelected({ type: 'edge', id: alarmEdgeId }), 1100)
    return () => clearTimeout(id)
  }, [alarmEdgeId])

  const byId = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources])
  const selSource = selected?.type === 'source' ? byId.get(selected.id) : undefined
  const selEdge = selected?.type === 'edge' ? edges.find((e) => e.id === selected.id) : undefined
  const parentEdges = selSource ? edges.filter((e) => e.child === selSource.id) : []

  const backend = mode === 'supabase' && meta?.origin !== 'bundled' ? 'supabase' : 'local'
  const rootsTone = !done || stats.roots === 0 ? 'neutral' : stats.roots === 1 ? 'bad' : stats.roots === 2 ? 'warn' : 'good'
  const running = phase === 'searching' || phase === 'collecting' || phase === 'tracing'

  return (
    <div className="app">
      <aside className="side">
        <header className="brand">
          <div className="logo">
            <span className="logo-dot" />
            supagraph
          </div>
          <span className={`mode mode-${backend}`}>{backend === 'supabase' ? 'Supabase connected' : 'bundled traces'}</span>
        </header>
        <p className="tagline">
          Enter a claim you keep seeing online. supagraph finds the sources that repeat it, traces who took it from whom, and
          shows how many independent origins are really behind it.
        </p>

        <form
          className="ask"
          onSubmit={(e) => {
            e.preventDefault()
            start(query)
          }}
        >
          <textarea
            value={query}
            rows={2}
            onFocus={() => (touched.current = true)}
            placeholder="e.g. Eating chocolate helps you lose weight"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                if (!running && !e.repeat) start(query)
              }
            }}
          />
          <button type="submit" disabled={!query.trim() || running}>
            {running ? 'Tracing…' : 'Trace claim'}
          </button>
        </form>
        <div className="chips">
          {cases.map((c) => (
            <button key={c.slug} className="chip" onClick={() => ((touched.current = true), start(c.claim))}>
              {c.claim}
            </button>
          ))}
        </div>
        {supabase && (
          <div className="demo">
            <div className="demo-title">Ask it another way · matched by meaning</div>
            {DEMO_QUERIES.map((d) => (
              <button key={d.text} className="chip demo-chip" onClick={() => ((touched.current = true), start(d.text))}>
                <span>{d.text}</span>
                <em>{d.tag}</em>
              </button>
            ))}
          </div>
        )}
        {usingDraftSeed && <p className="warn-line">Showing placeholder data: real seed files are missing.</p>}

        {(phase === 'miss' || phase === 'error') && <div className={`card notice ${phase}`}>{message}</div>}

        {sources.length > 0 && (
          <section className={`card naive ${done && stats.roots < stats.total ? 'struck' : ''}`}>
            <h3>What a search agent concludes</h3>
            <p className="quote">“{meta?.naive_answer || `Yes. ${stats.total} sources confirm this.`}”</p>
            <div className="naive-count">
              <span>✓</span> {stats.total} sources agree
            </div>
            {done && stats.roots < stats.total && (
              <div className="stamp">
                counted {stats.roots === 1 ? 'one origin' : `${stats.roots} origins`} {stats.total} times
              </div>
            )}
          </section>
        )}

        {done && verdict && (
          <section className="card verdict">
            <h3>What the provenance graph returns</h3>

            <div className={`conf conf-${verdict.confidence.level}`}>
              <div className="conf-head">
                <span className="conf-dot" />
                Independent support: <b>{verdict.confidence.level}</b>
              </div>
              <p>{verdict.confidence.reason}</p>
            </div>

            <div className="row">
              <div className="row-k">Root source</div>
              {verdict.root_source ? (
                <button className="row-v linkish" onClick={() => setSelected({ type: 'source', id: verdict.root_source!.id })}>
                  <b>{verdict.root_source.outlet}</b>
                  <span>
                    {KIND_LABEL[verdict.root_source.kind]}
                    {verdict.root_source.published_at ? ` · ${verdict.root_source.published_at}` : ''} ·{' '}
                    {verdict.root_source.sources_downstream} sources downstream
                  </span>
                </button>
              ) : (
                <div className="row-v">None found</div>
              )}
            </div>

            {verdict.independent_roots > 1 && (
              <div className="row">
                <div className="row-k">Independent roots</div>
                <div className="row-v">
                  {verdict.roots.slice(0, 5).map((r) => (
                    <button key={r.id} className="pill" onClick={() => setSelected({ type: 'source', id: r.id })}>
                      {r.outlet} · {r.sources_downstream + 1}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="row">
              <div className="row-k">Where it changed</div>
              {verdict.first_distortion ? (
                <button
                  className="row-v linkish danger"
                  onClick={() => setSelected({ type: 'edge', id: verdict.first_distortion!.edge_id })}
                >
                  <b>
                    Hop {verdict.first_distortion.hop}: {DISTORTION_LABEL[verdict.first_distortion.type]}
                  </b>
                  <span>
                    {verdict.first_distortion.from} → {verdict.first_distortion.to} · inherited by{' '}
                    {verdict.first_distortion.sources_inheriting} of {verdict.sources_found}
                  </span>
                </button>
              ) : (
                <div className="row-v">No change of meaning found along the way</div>
              )}
            </div>

            {Object.keys(verdict.signals).length > 0 && (
              <div className="row">
                <div className="row-k">Signals</div>
                <div className="row-v">
                  {Object.entries(verdict.signals).map(([tag, n]) => (
                    <span key={tag} className="pill static">
                      {label(tag)}
                      {n > 1 ? ` · ${n}` : ''}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {meta && meta.corrections.length > 0 && (
              <div className="row">
                <div className="row-k">Later corrections</div>
                <div className="row-v stack">
                  {meta.corrections.slice(0, 3).map((c, i) => (
                    <Link key={i} href={c.url}>
                      {c.outlet}
                      {c.title ? `: ${c.title}` : ''}
                    </Link>
                  ))}
                </div>
              </div>
            )}

            <p className="note">{verdict.note}</p>
            <button className="json-toggle" onClick={() => setShowJson((v) => !v)}>
              {showJson ? 'Hide' : 'Show'} what the agent receives (JSON)
            </button>
            {showJson && (
              <>
                <div className="json-src">
                  {meta?.serverVerdict
                    ? 'Computed in Postgres by claim_verdict(): a recursive CTE over the edges table.'
                    : 'Computed in the browser from the bundled trace.'}
                </div>
                <pre className="json">{JSON.stringify(meta?.serverVerdict ?? verdict, null, 2)}</pre>
              </>
            )}
          </section>
        )}
      </aside>

      <main className={`stage ${selSource || selEdge ? 'has-detail' : ''}`}>
        <GraphCanvas sources={sources} edges={edges} selected={selected} alarmEdgeId={alarmEdgeId} onSelect={setSelected} />

        {sources.length > 0 ? (
          <div className="score">
            <div className="score-cell">
              <div className="score-n" key={`s${stats.total}`}>
                {stats.total}
              </div>
              <div className="score-l">sources repeating it</div>
            </div>
            <div className="score-arrow">→</div>
            <div className={`score-cell tone-${rootsTone}`}>
              <div className="score-n" key={`r${stats.roots}`}>
                {stats.roots}
              </div>
              <div className="score-l">independent {stats.roots === 1 ? 'root' : 'roots'}</div>
            </div>
          </div>
        ) : phase === 'idle' && !devPreviewThinking ? (
            <div className="hero">
              <h1>
                Twenty sources.
                <br />
                How many of them are one?
              </h1>
              <p>
                supagraph shows where a claim really comes from, so an AI agent (or you) stops counting one voice repeated
                twenty times as twenty confirmations.
              </p>
              <ol className="hero-steps">
                <li>
                  <b>1</b>
                  <span>Enter a claim, or pick an example on the left.</span>
                </li>
                <li>
                  <b>2</b>
                  <span>Every source that repeats it appears, linked to the source it took the claim from.</span>
                </li>
                <li>
                  <b>3</b>
                  <span>
                    You get the number that matters: how many independent roots there are, and the exact hop where the meaning
                    changed.
                  </span>
                </li>
              </ol>
            </div>
        ) : (
          (running || devPreviewThinking) && <Thinking live={meta?.origin === 'live' || devPreviewThinking} />
        )}

        {phase !== 'idle' && phase !== 'miss' && phase !== 'error' && (
          <div className={`status ${running ? 'busy' : ''}`}>
            {running && <span className="spinner" />}
            {done && meta
              ? meta.note
                ? meta.note
                : meta.origin === 'cache'
                ? `Semantic cache hit${meta.similarity != null ? ` · similarity ${meta.similarity.toFixed(2)}` : ''}${
                    meta.claim.trim().toLowerCase() !== query.trim().toLowerCase() ? ` · matched “${meta.claim}”` : ' · traced earlier'
                  }`
                : meta.origin === 'live'
                  ? 'Traced live just now'
                  : 'Stored trace · replayed by publication date'
              : STATUS[phase]}
          </div>
        )}

        {(selSource || selEdge) && (
          <div className="detail">
            <button className="close" onClick={() => setSelected(null)} aria-label="Close">
              ×
            </button>
            {selSource && (
              <>
                <div className="kicker">{KIND_LABEL[selSource.kind]}</div>
                <h2>{selSource.outlet}</h2>
                {selSource.title && (
                  <p className="title">
                    <Link href={selSource.url}>{selSource.title}</Link>
                  </p>
                )}
                <div className="meta-line">
                  {selSource.published_at ?? 'date unknown'}
                  {selSource.domain ? ` · ${selSource.domain}` : ''}
                  {!selSource.url_verified && selSource.url ? ' · link not individually checked' : ''}
                </div>
                {selSource.claim_text && (
                  <div className="box">
                    <div className="box-k">How it states the claim</div>
                    {selSource.claim_text}
                  </div>
                )}
                {selSource.signals.length > 0 && (
                  <div className="pills">
                    {selSource.signals.map((t) => (
                      <span key={t} className="pill static">
                        {label(t)}
                      </span>
                    ))}
                  </div>
                )}
                {parentEdges.map((e) => (
                  <button key={e.id} className="derived" onClick={() => setSelected({ type: 'edge', id: e.id })}>
                    {RELATION_LABEL[e.relation]} <b>{byId.get(e.parent)?.outlet}</b>
                    {e.distortion !== 'none' ? ` · ${DISTORTION_LABEL[e.distortion]}` : ''} ›
                  </button>
                ))}
                {parentEdges.length === 0 && done && <div className="derived static">No earlier source found: this is a root.</div>}
              </>
            )}
            {selEdge && (
              <>
                <div className={`kicker ${selEdge.distortion !== 'none' ? 'danger' : ''}`}>
                  {selEdge.distortion !== 'none' ? `Distortion · ${DISTORTION_LABEL[selEdge.distortion]}` : 'Faithful hop'}
                </div>
                <h2 className="hop">
                  <button onClick={() => setSelected({ type: 'source', id: selEdge.parent })}>{byId.get(selEdge.parent)?.outlet}</button>
                  <span>→</span>
                  <button onClick={() => setSelected({ type: 'source', id: selEdge.child })}>{byId.get(selEdge.child)?.outlet}</button>
                </h2>
                <div className="meta-line">
                  {byId.get(selEdge.child)?.outlet} {RELATION_LABEL[selEdge.relation]} {byId.get(selEdge.parent)?.outlet} ·{' '}
                  {selEdge.evidence === 'documented' ? 'link documented' : 'link inferred'}
                </div>
                {selEdge.before && (
                  <div className="box before">
                    <div className="box-k">Before</div>
                    {selEdge.before}
                  </div>
                )}
                {selEdge.after && (
                  <div className={`box after ${selEdge.distortion !== 'none' ? 'changed' : ''}`}>
                    <div className="box-k">After</div>
                    {selEdge.after}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <div className="legend">
          <span>
            <i className="lg-ring" /> dashed ring = root: took the claim from no one
          </span>
          <span>
            <i className="lg-dot" /> one colour = one root and its copies
          </span>
          <span>
            <i className="lg-flow" /> dots = direction the claim travelled
          </span>
          <span>
            <i className="lg-alarm" /> hop where the meaning changed
          </span>
        </div>
      </main>
    </div>
  )
}
