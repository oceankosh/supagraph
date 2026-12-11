import { useEffect, useMemo, useRef, useState } from 'react'
import ForceGraph2D from 'react-force-graph-2d'
import { forceCollide, forceX, forceY } from 'd3-force'
import { childMap, descendantsOf, parentMap, rootsOf } from '../lib/graph'
import type { Edge, Source } from '../types'

export interface Selection {
  type: 'source' | 'edge'
  id: string
}

interface GNode {
  id: string
  src: Source
  ownHue: number
  hue: number
  targetHue: number
  phase: number
  born: number
  rootId: string
  hasParent: boolean
  descendants: number
  groupSize: number
  x?: number
  y?: number
}

interface GLink {
  id: string
  source: any
  target: any
  edge: Edge
  born: number
}

interface Props {
  sources: Source[]
  edges: Edge[]
  selected: Selection | null
  /** the hop where the first distortion entered; pulses red */
  alarmEdgeId: string | null
  onSelect(sel: Selection | null): void
}

// One hue per independent origin. First is Supabase green.
const PALETTE = [153, 268, 28, 198, 328, 52, 100, 232]
const TAU = Math.PI * 2
const now = () => performance.now() / 1000
const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
const easeOutBack = (x: number) => 1 + 2.7 * Math.pow(x - 1, 3) + 1.7 * Math.pow(x - 1, 2)

function radiusOf(n: GNode) {
  const base = n.src.kind === 'paper' ? 7.5 : n.src.kind === 'press_release' ? 6 : 4.4
  return base + Math.min(5, Math.sqrt(n.descendants) * 1.1)
}

function blob(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, hue: number, alpha: number) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r)
  g.addColorStop(0, `hsla(${hue}, 95%, 62%, ${alpha})`)
  g.addColorStop(0.5, `hsla(${hue + 18}, 95%, 58%, ${alpha * 0.42})`)
  g.addColorStop(1, `hsla(${hue + 34}, 95%, 55%, 0)`)
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(x, y, r, 0, TAU)
  ctx.fill()
}

export default function GraphCanvas({ sources, edges, selected, alarmEdgeId, onSelect }: Props) {
  const wrap = useRef<HTMLDivElement>(null)
  const fg = useRef<any>(null)
  const nodes = useRef(new Map<string, GNode>())
  const links = useRef(new Map<string, GLink>())
  const groupHue = useRef(new Map<string, number>())
  const counter = useRef(0)
  const paletteIdx = useRef(0)
  const lastFit = useRef(0)
  const lastFrame = useRef(now())
  const sel = useRef(selected)
  const alarm = useRef(alarmEdgeId)
  sel.current = selected
  const compact = useRef(false)
  alarm.current = alarmEdgeId
  const [size, setSize] = useState({ w: 800, h: 600 })
  compact.current = size.w < 520

  useEffect(() => {
    const el = wrap.current!
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }))
    ro.observe(el)
    setSize({ w: el.clientWidth, h: el.clientHeight })
    return () => ro.disconnect()
  }, [])

  // Keep node/link objects stable across updates so the layout never jumps.
  const data = useMemo(() => {
    const N = nodes.current
    const L = links.current
    const ids = new Set(sources.map((s) => s.id))
    for (const k of [...N.keys()]) if (!ids.has(k)) N.delete(k)
    if (N.size === 0) {
      counter.current = 0
      paletteIdx.current = 0
      groupHue.current.clear()
    }
    for (const s of sources) {
      const existing = N.get(s.id)
      if (existing) {
        existing.src = s
        continue
      }
      const i = counter.current++
      const a = i * 2.39996
      const r = 46 + 40 * Math.sqrt(i)
      const ownHue = (i * 137.508 + 205) % 360
      N.set(s.id, {
        id: s.id,
        src: s,
        ownHue,
        hue: ownHue,
        targetHue: ownHue,
        phase: Math.random() * TAU,
        born: now(),
        rootId: s.id,
        hasParent: false,
        descendants: 0,
        groupSize: 1,
        x: Math.cos(a) * r,
        y: Math.sin(a) * r,
      })
    }
    const live = new Set<string>()
    for (const e of edges) {
      if (!N.has(e.child) || !N.has(e.parent) || e.child === e.parent) continue
      live.add(e.id)
      if (!L.has(e.id)) L.set(e.id, { id: e.id, source: e.parent, target: e.child, edge: e, born: now() })
    }
    for (const k of [...L.keys()]) if (!live.has(k)) L.delete(k)

    const valid = [...L.values()].map((l) => l.edge)
    const pm = parentMap(valid)
    const cm = childMap(valid)
    const sizes = new Map<string, number>()
    for (const n of N.values()) {
      n.rootId = rootsOf(n.id, pm)[0] ?? n.id
      n.hasParent = !!pm.get(n.id)?.length
      n.descendants = descendantsOf(n.id, cm).size
      sizes.set(n.rootId, (sizes.get(n.rootId) ?? 0) + 1)
    }
    // A cluster keeps its colour as the trace climbs one hop further back.
    for (const [rootId, count] of sizes) {
      if (count < 2 || groupHue.current.has(rootId)) continue
      const kids = (cm.get(rootId) ?? []).filter((k) => groupHue.current.has(k))
      kids.sort((a, b) => (N.get(b)?.descendants ?? 0) - (N.get(a)?.descendants ?? 0))
      groupHue.current.set(
        rootId,
        kids.length ? groupHue.current.get(kids[0])! : PALETTE[paletteIdx.current++ % PALETTE.length],
      )
    }
    for (const n of N.values()) {
      n.groupSize = sizes.get(n.rootId) ?? 1
      n.targetHue = n.groupSize > 1 ? (groupHue.current.get(n.rootId) ?? n.ownHue) : n.ownHue
    }
    return { nodes: [...N.values()], links: [...L.values()] }
  }, [sources, edges])

  useEffect(() => {
    const g = fg.current
    if (!g) return
    g.d3Force('charge')?.strength(-210).distanceMax(460)
    g.d3Force('link')
      ?.distance((l: any) => 62 + 11 * Math.sqrt(typeof l.target === 'object' ? l.target.descendants : 0))
      .strength(0.42)
    g.d3Force('x', forceX(0).strength(0.05))
    g.d3Force('y', forceY(0).strength(0.07))
    g.d3Force('collide', forceCollide((n: any) => radiusOf(n) + 17))
  }, [])

  // Re-frame the camera as the graph grows, at most about once a second.
  useEffect(() => {
    if (!sources.length) return
    const wait = Math.max(380, lastFit.current + 1100 - performance.now())
    const id = setTimeout(() => {
      lastFit.current = performance.now()
      fg.current?.zoomToFit(900, Math.min(size.w, size.h) * 0.17)
    }, wait)
    return () => clearTimeout(id)
  }, [sources.length, edges.length, size.w, size.h])

  const drawClouds = (ctx: CanvasRenderingContext2D) => {
    const t = now()
    const blend = 1 - Math.exp(-Math.min(0.25, t - lastFrame.current) * 3.4)
    lastFrame.current = t
    const groups = new Map<string, { x: number; y: number; n: number }>()
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    for (const n of nodes.current.values()) {
      if (n.x == null || n.y == null) continue
      const d = ((n.targetHue - n.hue + 540) % 360) - 180
      n.hue = (n.hue + d * blend + 360) % 360
      const grouped = n.groupSize > 1
      const r = (grouped ? 62 : 36) * (1 + 0.15 * Math.sin(t * 0.9 + n.phase))
      blob(ctx, n.x, n.y, r, n.hue + 18 * Math.sin(t * 0.55 + n.phase * 1.7), grouped ? 0.15 : 0.1)
      if (grouped) {
        const g = groups.get(n.rootId) ?? { x: 0, y: 0, n: 0 }
        g.x += n.x
        g.y += n.y
        g.n++
        groups.set(n.rootId, g)
      }
    }
    // each independent origin gets one large iridescent cloud around its descendants
    for (const [rootId, g] of groups) {
      if (g.n < 3) continue
      const root = nodes.current.get(rootId)
      if (!root) continue
      const cx = g.x / g.n
      const cy = g.y / g.n
      const R = 78 + 34 * Math.sqrt(g.n)
      blob(ctx, cx, cy, R * (1 + 0.05 * Math.sin(t * 0.5 + root.phase)), root.hue, 0.21)
      for (let i = 0; i < 3; i++) {
        const a = t * (0.16 + i * 0.05) + root.phase + (i * TAU) / 3
        const off = R * 0.42
        blob(ctx, cx + Math.cos(a) * off, cy + Math.sin(a) * off, R * 0.62, root.hue + (i - 1) * 38 + 14 * Math.sin(t * 0.7 + i), 0.12)
      }
    }
    ctx.restore()
  }

  const drawNode = (n: GNode, ctx: CanvasRenderingContext2D, scale: number) => {
    if (n.x == null || n.y == null) return
    const t = now()
    const age = t - n.born
    const r = radiusOf(n) * (age < 0.5 ? Math.max(0.05, easeOutBack(age / 0.5)) : 1)
    const h = n.hue
    const isSel = sel.current?.type === 'source' && sel.current.id === n.id
    const isRoot = !n.hasParent && n.descendants > 0

    if (age < 1.2) {
      ctx.strokeStyle = `hsla(${h}, 100%, 78%, ${0.7 * (1 - age / 1.2)})`
      ctx.lineWidth = 1.4 / scale
      ctx.beginPath()
      ctx.arc(n.x, n.y, r + age * 30, 0, TAU)
      ctx.stroke()
    }

    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    const halo = ctx.createRadialGradient(n.x, n.y, 0, n.x, n.y, r * 3.6)
    halo.addColorStop(0, `hsla(${h}, 100%, 68%, 0.5)`)
    halo.addColorStop(1, `hsla(${h}, 100%, 60%, 0)`)
    ctx.fillStyle = halo
    ctx.beginPath()
    ctx.arc(n.x, n.y, r * 3.6, 0, TAU)
    ctx.fill()
    ctx.restore()

    const core = ctx.createRadialGradient(n.x - r * 0.35, n.y - r * 0.35, 0, n.x, n.y, r)
    core.addColorStop(0, '#ffffff')
    core.addColorStop(0.4, `hsl(${h}, 95%, 76%)`)
    core.addColorStop(1, `hsl(${h}, 85%, 52%)`)
    ctx.fillStyle = core
    ctx.beginPath()
    ctx.arc(n.x, n.y, r, 0, TAU)
    ctx.fill()

    if (isRoot) {
      ctx.save()
      ctx.strokeStyle = `hsla(${h}, 100%, 82%, 0.95)`
      ctx.lineWidth = 1.3 / scale
      ctx.setLineDash([4 / scale, 3.5 / scale])
      ctx.lineDashOffset = -t * 9
      ctx.beginPath()
      ctx.arc(n.x, n.y, r + 6 / scale + 1.2 * Math.sin(t * 2 + n.phase), 0, TAU)
      ctx.stroke()
      ctx.restore()
    }
    if (isSel) {
      ctx.strokeStyle = 'rgba(255,255,255,0.95)'
      ctx.lineWidth = 2 / scale
      ctx.beginPath()
      ctx.arc(n.x, n.y, r + 3 / scale, 0, TAU)
      ctx.stroke()
    }

    // on a narrow canvas only hubs keep their label, or the names pile up
    if (compact.current && n.descendants === 0 && !isSel) return
    const fs = (isRoot ? 12.5 : 10.5) / scale
    ctx.textAlign = 'center'
    ctx.textBaseline = 'top'
    ctx.font = `${isRoot ? 700 : 500} ${fs}px ui-sans-serif, system-ui, -apple-system, sans-serif`
    const label = n.src.outlet.length > 30 ? n.src.outlet.slice(0, 28) + '…' : n.src.outlet
    const ly = n.y + r + (isRoot ? 9 : 5) / scale
    ctx.lineWidth = 3 / scale
    ctx.strokeStyle = 'rgba(4,6,12,0.85)'
    ctx.strokeText(label, n.x, ly)
    ctx.fillStyle = isRoot ? `hsl(${h}, 100%, 86%)` : 'rgba(226,232,250,0.86)'
    ctx.fillText(label, n.x, ly)
    if (isRoot) {
      ctx.font = `700 ${8.5 / scale}px ui-sans-serif, system-ui, sans-serif`
      ctx.textBaseline = 'bottom'
      // a root took the claim from no one: say so, the position on screen does not
      const tag = n.src.kind === 'paper' ? 'ROOT · ORIGINAL PAPER' : 'ROOT · NO EARLIER SOURCE'
      ctx.strokeText(tag, n.x, n.y - r - 9 / scale)
      ctx.fillStyle = `hsl(${h}, 100%, 80%)`
      ctx.fillText(tag, n.x, n.y - r - 9 / scale)
    } else if (n.hasParent && n.descendants >= 3) {
      // a relay sits in the middle of the cluster and looks like the origin, but it copied the claim too
      ctx.font = `700 ${9 / scale}px ui-sans-serif, system-ui, sans-serif`
      ctx.textBaseline = 'top'
      const tag = `RELAY · NOT A ROOT · PASSED IT TO ${n.descendants}`
      const ty = ly + fs + 4 / scale // under the name, clear of the incoming line
      ctx.strokeText(tag, n.x, ty)
      ctx.fillStyle = 'rgba(226,232,250,0.82)'
      ctx.fillText(tag, n.x, ty)
    }
  }

  const drawLink = (l: GLink, ctx: CanvasRenderingContext2D, scale: number) => {
    const a = l.source
    const b = l.target
    if (!a || !b || typeof a !== 'object' || a.x == null || b.x == null) return
    const t = now()
    const age = t - l.born
    const line = (width: number, style: string) => {
      ctx.strokeStyle = style
      ctx.lineWidth = width
      ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    // soft ribbon that ties a cluster's clouds together
    line(13, `hsla(${b.hue ?? 150}, 95%, 60%, 0.05)`)
    if (age < 0.9) line(2.6 / scale, `rgba(255,255,255,${0.85 * (1 - age / 0.9)})`)
    const isAlarm = alarm.current === l.id
    const isSel = sel.current?.type === 'edge' && sel.current.id === l.id
    if (isAlarm) {
      const p = 0.5 + 0.5 * Math.sin(t * 4.2)
      line(7 + 7 * p, `rgba(255,60,95,${0.16 + 0.2 * p})`)
      line(2.4, `rgba(255,120,140,${0.75 + 0.25 * p})`)
    }
    if (isSel) line(3.2 / scale, 'rgba(255,255,255,0.75)')
    ctx.restore()
    if (isAlarm) {
      const mx = (a.x + b.x) / 2
      const my = (a.y + b.y) / 2
      const r = 8.5 / scale
      ctx.fillStyle = '#ff4764'
      ctx.beginPath()
      ctx.arc(mx, my, r, 0, TAU)
      ctx.fill()
      ctx.strokeStyle = 'rgba(255,255,255,0.9)'
      ctx.lineWidth = 1.4 / scale
      ctx.stroke()
      ctx.fillStyle = '#fff'
      ctx.font = `800 ${11 / scale}px ui-sans-serif, system-ui, sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('!', mx, my + 0.6 / scale)
    }
  }

  const hueOfLink = (l: GLink) => (typeof l.target === 'object' ? (l.target.hue ?? 150) : 150)
  const distorted = (l: GLink) => l.edge.distortion !== 'none'

  return (
    <div ref={wrap} className="graph-wrap">
      <ForceGraph2D
        ref={fg}
        graphData={data}
        width={size.w}
        height={size.h}
        backgroundColor="rgba(0,0,0,0)"
        autoPauseRedraw={false}
        cooldownTime={6000}
        d3AlphaDecay={0.028}
        d3VelocityDecay={0.34}
        minZoom={0.3}
        maxZoom={6}
        nodeLabel={(n: any) => escapeHtml((n as GNode).src.title || (n as GNode).src.outlet)}
        nodeCanvasObject={(n: any, ctx, scale) => drawNode(n, ctx, scale)}
        nodePointerAreaPaint={(n: any, color, ctx) => {
          ctx.fillStyle = color
          ctx.beginPath()
          ctx.arc(n.x, n.y, radiusOf(n) + 5, 0, TAU)
          ctx.fill()
        }}
        linkColor={(l: any) => `hsla(${hueOfLink(l)}, 85%, 72%, 0.36)`}
        linkWidth={1}
        linkHoverPrecision={9}
        linkDirectionalParticles={(l: any) => (distorted(l) ? 4 : 2)}
        linkDirectionalParticleSpeed={0.007}
        linkDirectionalParticleWidth={(l: any) => (distorted(l) ? 3 : 2.3)}
        linkDirectionalParticleColor={(l: any) => (distorted(l) ? '#ff8ea0' : `hsl(${hueOfLink(l)}, 100%, 82%)`)}
        linkCanvasObjectMode={() => 'after'}
        linkCanvasObject={(l: any, ctx, scale) => drawLink(l, ctx, scale)}
        onRenderFramePre={(ctx) => drawClouds(ctx)}
        onNodeClick={(n: any) => onSelect({ type: 'source', id: n.id })}
        onLinkClick={(l: any) => onSelect({ type: 'edge', id: l.id })}
        onBackgroundClick={() => onSelect(null)}
      />
    </div>
  )
}
