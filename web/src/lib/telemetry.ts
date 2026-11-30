import type { Analysis } from '@fingerpoint/shared/types'
import { NORMAL_CONFIDENCE_THRESHOLD } from '@/lib/result-confidence'
import { canonicalModel, isModelMatch } from '@/lib/use-model-match-celebration'

declare global {
  interface Window {
    /** Rybbit tracker, injected only by the production build. */
    rybbit?: { event(name: string, properties: Record<string, string>): void }
  }
}

export function trackEvent(name: string, properties: Record<string, string>) {
  if (window.rybbit) window.rybbit.event(name, properties)
  else if (import.meta.env.PROD && document.readyState !== 'complete') {
    window.addEventListener('load', () => window.rybbit?.event(name, properties), { once: true })
  }
}

/**
 * Counts one API-mode detection under the requested model in reference-bank form.
 * `top` is the first-ranked model (`unscorable` or `not_model` when nothing was ranked); `outcome` is
 * `match` (confident top equals the requested model), `mismatch` (confident top is another model),
 * `low` (top below normal confidence), `not_model` (the replies do not look like a language model's) or
 * `unscorable`. Crossing `model` with `top` gives the A→B spread.
 * A `match` also counts as `detect-genuine`, so the genuine rate per model is `detect-genuine / detect`.
 */
export function trackDetection(requested: string, analysis: Analysis) {
  const model = canonicalModel(requested)
  const first = analysis.decision === 'unscorable' ? undefined : analysis.results[0]
  const confidence = first?.probability ?? null
  const genuine = isModelMatch(analysis, requested)
  const empty = analysis.decision === 'not_model' ? 'not_model' : 'unscorable'
  const outcome = !first ? empty
    : genuine ? 'match'
      : confidence === null || !Number.isFinite(confidence) || confidence < NORMAL_CONFIDENCE_THRESHOLD ? 'low'
        : 'mismatch'
  trackEvent('detect', { model, top: first ? canonicalModel(first.model) : empty, outcome })
  if (genuine) trackEvent('detect-genuine', { model })
}
