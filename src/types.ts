export type SourceKind = 'paper' | 'press_release' | 'news' | 'blog' | 'social' | 'other'
export type Relation = 'quote' | 'paraphrase' | 'summary' | 'inference'
export type Distortion =
  | 'none'
  | 'caveat_dropped'
  | 'number_changed'
  | 'correlation_to_cause'
  | 'scope_inflated'
  | 'certainty_inflated'

export interface Source {
  id: string
  key: string
  kind: SourceKind
  outlet: string
  domain: string
  url: string
  url_verified: boolean
  title: string
  published_at: string | null
  claim_text: string
  signals: string[]
}

/** child derives from parent */
export interface Edge {
  id: string
  child: string
  parent: string
  relation: Relation
  distortion: Distortion
  before: string
  after: string
  evidence: 'documented' | 'inferred'
}

export interface Correction {
  outlet: string
  title: string
  url: string
  published_at: string | null
}

export interface ClaimCase {
  slug: string
  claim: string
  aliases: string[]
  summary: string
  naive_answer: string
  sources: Source[]
  edges: Edge[]
  corrections: Correction[]
}

export interface Verdict {
  claim: string
  sources_found: number
  independent_roots: number
  root_source: null | {
    id: string
    outlet: string
    title: string
    url: string
    kind: SourceKind
    published_at: string | null
    sources_downstream: number
  }
  roots: {
    id: string
    outlet: string
    title: string
    url: string
    kind: SourceKind
    sources_downstream: number
  }[]
  max_hops: number
  first_distortion: null | {
    edge_id: string
    hop: number
    from: string
    to: string
    type: Distortion
    before: string
    after: string
    sources_inheriting: number
  }
  distorted_hops: number
  signals: Record<string, number>
  confidence: { level: 'low' | 'medium' | 'high' | 'unknown'; reason: string }
  note: string
}
