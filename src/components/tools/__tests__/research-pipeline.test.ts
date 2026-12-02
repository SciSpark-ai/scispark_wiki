import { describe, expect, it } from "vitest"
import { groupByResearchStage, researchStageId } from "../research-pipeline"

describe("research pipeline categories", () => {
  it("uses declared SciSpark capabilities before broad metadata", () => {
    expect(researchStageId({ name: "Deep review", description: "Review papers", capabilities: ["literature-review"] })).toBe("literature")
    expect(researchStageId({ name: "Idea Spark", capabilities: ["research-ideas"] })).toBe("ideas")
    expect(researchStageId({ name: "Trending", capabilities: ["field-trends"] })).toBe("discover")
  })

  it("places imported academic skills along the research workflow", () => {
    expect(researchStageId({ name: "citation-audit", description: "Verify references before submission" })).toBe("review")
    expect(researchStageId({ name: "ablation-planner", description: "Design ablation studies" })).toBe("design")
    expect(researchStageId({ name: "ablation-planner", description: "Plan ablations needed for paper submission" })).toBe("design")
    expect(researchStageId({ name: "paper-figure", description: "Generate publication-quality figures from results" })).toBe("analyze")
    expect(researchStageId({ name: "paper-writing", description: "Draft a manuscript" })).toBe("write")
    expect(researchStageId({ name: "meeting-intelligence", description: "Prepare research meetings" })).toBe("manage")
  })

  it("keeps groups in pipeline order and retains an honest fallback", () => {
    const groups = groupByResearchStage([
      { name: "Unknown helper" },
      { name: "Paper writing" },
      { name: "Find papers" },
    ])
    expect(researchStageId({ name: "Unknown helper" })).toBe("other")
    expect(groups.map(group => group.stage.label)).toEqual(["Find papers", "Write papers", "Other"])
  })
})
