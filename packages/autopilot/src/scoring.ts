/**
 * Opportunity prioritization. Inputs are ordinal 0..1 judgments with an explicit
 * evidence-quality factor. When evidence is too weak the score is withheld
 * ("insufficient evidence") instead of producing a falsely precise number.
 */
export interface ScoreInput {
  impact: number;          // expected impact 0..1
  confidence: number;      // 0..1
  cost: number;            // implementation cost 0..1 (higher = more expensive)
  timeToResult: number;    // 0..1 (higher = slower)
  resourceUse: number;     // 0..1
  risk: number;            // 0..1
  relevance: number;       // audience relevance 0..1
  strategicPriority: number; // 0..1
  evidenceQuality: number; // 0..1
}

export interface ScoringPolicy {
  weights: { impact: number; confidence: number; relevance: number; strategicPriority: number; cost: number; timeToResult: number; resourceUse: number; risk: number };
  minEvidence: number;
}

export const DEFAULT_SCORING: ScoringPolicy = {
  weights: { impact: 0.3, confidence: 0.15, relevance: 0.1, strategicPriority: 0.1, cost: 0.12, timeToResult: 0.05, resourceUse: 0.05, risk: 0.13 },
  minEvidence: 0.3,
};

export type Score = { status: "scored"; value: number; band: "high" | "medium" | "low"; inputs: ScoreInput } | { status: "insufficient_evidence"; inputs: ScoreInput };

const clamp = (n: number) => Math.max(0, Math.min(1, n));

export function score(input: ScoreInput, policy: ScoringPolicy = DEFAULT_SCORING): Score {
  if (input.evidenceQuality < policy.minEvidence) return { status: "insufficient_evidence", inputs: input };
  const w = policy.weights;
  const benefit = w.impact * clamp(input.impact) + w.confidence * clamp(input.confidence) + w.relevance * clamp(input.relevance) + w.strategicPriority * clamp(input.strategicPriority);
  const penalty = w.cost * clamp(input.cost) + w.timeToResult * clamp(input.timeToResult) + w.resourceUse * clamp(input.resourceUse) + w.risk * clamp(input.risk);
  const max = w.impact + w.confidence + w.relevance + w.strategicPriority;
  // Normalise to 0..100 and round to 5 to avoid implying false precision.
  const value = Math.round((clamp((benefit - penalty) / max) * 100) / 5) * 5;
  return { status: "scored", value, band: value >= 60 ? "high" : value >= 30 ? "medium" : "low", inputs: input };
}

const SEVERITY_IMPACT = { critical: 1, high: 0.75, medium: 0.5, low: 0.25, info: 0.1 } as const;
const CATEGORY_COST: Record<string, number> = { metadata: 0.15, links: 0.3, content: 0.6, indexability: 0.3, crawlability: 0.4, security: 0.35, performance: 0.6, accessibility: 0.25, "structured-data": 0.25, international: 0.4 };

/** Deterministic score for an audit finding: evidence comes from direct observation, so quality is high. */
export function scoreFinding(f: { severity: keyof typeof SEVERITY_IMPACT; category: string; affectedUrls: string[] }): Score {
  const breadth = Math.min(1, Math.log10(1 + f.affectedUrls.length) / 2);
  return score({
    impact: Math.min(1, SEVERITY_IMPACT[f.severity] * (0.7 + 0.3 * breadth)),
    confidence: 0.9,
    cost: CATEGORY_COST[f.category] ?? 0.4,
    timeToResult: 0.3,
    resourceUse: 0.1,
    risk: 0.1,
    relevance: 0.7,
    strategicPriority: 0.5,
    evidenceQuality: 0.9,
  });
}
