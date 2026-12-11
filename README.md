# supagraph

A claim provenance graph for AI agents, built on Supabase.

Agents that search the web treat repetition as confirmation. supagraph traces who took a claim from whom, when, and what changed on the way, and returns evidence an agent can act on: the root source, the number of truly independent roots, the hop where a distortion entered (with before and after text), and manipulation signals.

It measures how faithfully a claim was passed along, not whether the original is true.

**Live:** https://oceankosh.github.io/supagraph/ · mirror: https://supagraph-five.vercel.app

## What runs on Supabase

| Feature | Role |
| --- | --- |
| Postgres + pgvector | Semantic cache: a new claim is matched by meaning against claims already traced (`match_claims`). |
| Edge Functions | `trace`: embeds the claim with the built-in `gte-small` model (no external key), looks it up, starts a live trace on a miss. |
| Recursive CTE | `claim_verdict`: walks every source back to its roots inside Postgres and returns the verdict as JSON. |
| Realtime | During a live trace, sources and edges are inserted one by one and the graph grows on screen. |

## Run it

```bash
npm install
npm run dev
```

Without `.env.local` the app runs on the bundled traces in `seed/`.

## Connect Supabase

1. Create a project, open the SQL Editor, paste all of `supabase/setup.sql`, run it. (Regenerate it from `seed/*.json` with `npm run setup:sql`.)
2. Put the project URL and publishable key into `.env.local` (see `.env.example`).
3. Deploy the function:

```bash
npx supabase login
npx supabase functions deploy trace --project-ref YOUR_REF --no-verify-jwt --use-api
```

4. Optional, for tracing claims that are not cached yet (Claude with web search):

```bash
npx supabase secrets set ANTHROPIC_API_KEY=... --project-ref YOUR_REF
```

## Publish the site

```bash
npm run deploy
```

Builds the app and pushes the build to the `gh-pages` branch, which GitHub Pages serves.

## Call it as an agent

```bash
curl -s "https://YOUR_REF.supabase.co/functions/v1/trace" \
  -H "apikey: YOUR_PUBLISHABLE_KEY" -H "Content-Type: application/json" \
  -d '{"claim":"Is dark chocolate good for weight loss?"}'
```

A cache hit returns `{ status: "hit", similarity, claim, verdict }`. Always read `claim.text`: it is the stored claim that matched. Embeddings do not see polarity, so a negated claim can match its opposite. A miss with live tracing on returns `{ status: "tracing", claim }`; read the result later with `select claim_verdict('<claim id>')`.

## Seed cases

- `seed/chocolate-weight-loss.json`: the 2015 Bohannon hoax. 14 sources, 1 root. Outlet list and links come from the author's own account of the hoax; links to individual outlet articles were not each opened, and the UI marks them as such.
- `seed/mediterranean-diet-heart.json`: the contrast case. 15 sources, 3 independent trials.
