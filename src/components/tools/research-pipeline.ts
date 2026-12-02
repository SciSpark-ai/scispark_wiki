export const RESEARCH_PIPELINE_STAGES = [
  { id: "discover", label: "Find papers" },
  { id: "literature", label: "Review literature" },
  { id: "ideas", label: "Develop ideas" },
  { id: "design", label: "Design studies" },
  { id: "run", label: "Run experiments" },
  { id: "analyze", label: "Analyze results" },
  { id: "write", label: "Write papers" },
  { id: "review", label: "Review & revise" },
  { id: "publish", label: "Publish & share" },
  { id: "manage", label: "Manage projects" },
  { id: "other", label: "Other" },
] as const

export type ResearchPipelineStage = (typeof RESEARCH_PIPELINE_STAGES)[number]
export type ResearchPipelineStageId = ResearchPipelineStage["id"]
type ResearchToolSummary = { name: string; description?: string; capabilities?: readonly string[] }

const includesAny = (text: string, terms: readonly string[]) => terms.some(term => text.includes(term))

/** Gives every tool one primary home in the research workflow. Explicit
 * capabilities win; imported instruction skills fall back to plain metadata. */
export function researchStageId(tool: ResearchToolSummary): ResearchPipelineStageId {
  const capabilities = (tool.capabilities ?? []).map(value => value.toLocaleLowerCase())
  if (capabilities.includes("paper-search") || capabilities.includes("field-trends")) return "discover"
  if (capabilities.includes("literature-review")) return "literature"
  if (capabilities.includes("research-ideas")) return "ideas"

  const text = `${tool.name} ${tool.description ?? ""} ${capabilities.join(" ")}`
    .toLocaleLowerCase()
    .replace(/[_/–—-]+/g, " ")
    .replace(/\s+/g, " ")

  if (includesAny(text, ["project management", "research management", "research documentation", "meeting intelligence", "lab notebook", "workflow coordination", "organize research"])) return "manage"
  if (includesAny(text, ["peer review", "reviewer", "rebuttal", "revision", "citation audit", "citation check", "verify references", "integrity forensics", "paper improvement", "proof checker", "proof check", "experiment audit", "audit experiment", "research review"])) return "review"
  if (includesAny(text, ["experiment design", "study design", "experiment plan", "ablation plan", "ablation planner", "research plan", "sample size", "power analysis", "protocol design", "methodology design"])) return "design"
  if (includesAny(text, ["run experiment", "monitor experiment", "experiment queue", "training check", "model trainer", "llm trainer", "fine tune", "fine tuning", "gpu training"])) return "run"
  if (includesAny(text, ["analyze results", "analyse results", "data analysis", "statistical", "statistics", "data quality", "metric diagnostic", "visualize", "visualise", "paper figure", "publication quality figure", "plot", "benchmark result"])) return "analyze"
  if (includesAny(text, ["paper writing", "paper write", "writing paper", "manuscript", "paper outline", "abstract", "claims drafting", "formula derivation", "paper slides", "paper poster", "paper talk", "grant proposal", "figure description"])) return "write"
  if (includesAny(text, ["idea", "ideation", "novelty", "hypothesis", "invention"])) return "ideas"
  if (includesAny(text, ["literature review", "lit review", "related work", "systematic review", "meta analysis", "evidence synthesis", "research synthesis", "survey papers"])) return "literature"
  if (includesAny(text, ["find papers", "paper search", "search papers", "paper discovery", "literature discovery", "arxiv", "openalex", "semantic scholar", "field trends", "trending", "academic papers"])) return "discover"
  if (includesAny(text, ["publish", "submission", "post to", "overleaf", "format convert", "disclosure", "share research"])) return "publish"
  return "other"
}

export function groupByResearchStage<T extends ResearchToolSummary>(items: readonly T[]) {
  const grouped = new Map<ResearchPipelineStageId, T[]>()
  for (const item of items) {
    const id = researchStageId(item)
    grouped.set(id, [...(grouped.get(id) ?? []), item])
  }
  return RESEARCH_PIPELINE_STAGES.flatMap(stage => {
    const stageItems = grouped.get(stage.id)
    return stageItems?.length ? [{ stage, items: stageItems }] : []
  })
}
