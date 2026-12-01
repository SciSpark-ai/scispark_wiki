import type { ScoreBreakdown } from "@/lib/recommendation/contract"

function primaryEvidenceQuote(ranking: ScoreBreakdown): string | null {
  const assessment = ranking.assessment
  if (!assessment) return null
  const candidates = [
    assessment.question.grade && assessment.question.grade > 0 ? assessment.question.evidence : "",
    assessment.topic.grade && assessment.topic.grade > 0 ? assessment.topic.evidence : "",
    assessment.matches[0]?.evidence ?? "",
    assessment.approach.grade && assessment.approach.grade > 0 ? assessment.approach.evidence : "",
  ]
  for (const raw of candidates) {
    const trimmed = raw.trim()
    if (trimmed.length >= 8) return trimmed
  }
  return null
}

function venueStandingLine(venue: NonNullable<ScoreBreakdown["venue"]>): string {
  const tier =
    venue.score >= 70 ? "Established venue"
    : venue.score >= 55 ? "Preprint / standard baseline"
    : venue.score >= 40 ? "Indexed open-access venue"
    : "Lower-standing or unindexed venue"
  return `${tier}: ${venue.metric}.`
}

/** Translate recorded selection signals without a second persuasive AI call.
 * Scores and evidence traces remain in the server-owned feed record. */
export function RecommendationDetails({ ranking }: { ranking: ScoreBreakdown }) {
  const topics = ranking.matchedTopics.slice(0, 2)
  const whyMatch = ranking.assessment?.whyMatch?.trim() || null
  const evidenceQuote = primaryEvidenceQuote(ranking)
  const showQuote = Boolean(evidenceQuote && (!whyMatch || !whyMatch.toLowerCase().includes(evidenceQuote.toLowerCase())))
  const relatedLike = ranking.memoryEffects?.some((effect) => effect.effect === "boost" && effect.adjustment > 0)
  const freshness = ranking.memoryEffects?.some((effect) => effect.effect === "freshness")
  if (ranking.confidence === "unranked") return <p className="text-[12px] leading-relaxed text-muted-text">Found in your search. Sparky hasn’t checked its fit yet.</p>
  const primaryReason = whyMatch
    ?? (evidenceQuote
      ? topics.length ? `Matched ${topics.join(" and ")} in this paper:` : "Matched your research interests in this paper:"
      : topics.length ? `Selected for your interest in ${topics.join(" and ")}.` : "Matches the research preferences you shared with Sparky.")
  return <details className="text-[12px] leading-relaxed text-muted-text" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
    <summary className="cursor-pointer text-espresso underline-offset-4 hover:underline">Why this paper?</summary>
    <div className="mt-2 space-y-2">
      <p className="text-espresso">{primaryReason}</p>
      {showQuote && (
        <blockquote className="border-l-2 border-border-warm pl-2.5 italic text-espresso/85">
          “{evidenceQuote}”
        </blockquote>
      )}
      {(relatedLike || freshness) && (
        <p>
          {relatedLike ? "Related to papers you liked or saved in your library." : ""}
          {relatedLike && freshness ? " " : ""}
          {freshness ? "Your preference for newer work also shaped this selection." : ""}
        </p>
      )}
      {ranking.venue && <p>{venueStandingLine(ranking.venue)}</p>}
      <p>{ranking.confidence === "title-only" ? "Based on the title only; an abstract wasn’t available." : "Based on the title and abstract, not a full-text review."}</p>
    </div>
  </details>
}
