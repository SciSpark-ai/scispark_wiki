// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { NodeFsVaultStorage } from "../../vault/node-fs-storage"
import * as importStore from "../store"
import * as library from "../library"
import * as classification from "../classification-attempt"
import * as runStore from "../../workflows/store"
import * as coordinator from "../../workflows/coordinator"
import { resolveToolIntent, deriveWriteIntent } from "../intent"
import { chooseTool } from "../choice-store"
import { NATIVE_TOOL_MANIFESTS } from "../native-catalog"
import type { LibraryTool } from "../ui-contract"
const roots: string[] = []
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))) })
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "intent-")); roots.push(root)
  const vaultPath = join(root, "vault"); await mkdir(vaultPath)
  const ctx = { profileId: randomUUID(), vaultId: "a".repeat(64), vaultPath, runtimeRoot: join(root, "runtime"), storage: new NodeFsVaultStorage(vaultPath) }
  const base = NATIVE_TOOL_MANIFESTS.find(t => t.ref.skillId === "deep-review")!
  const candidate = (name: string, packageId: string): LibraryTool => ({ ...base, ref: { ...base.ref, packageId }, name, enabled: true, installed: true, pinned: false, readiness: { status: "ready", reasons: [] }, connectionRequirements: [] })
  const tools = [candidate("Deep literature review", "scispark.builtin"), candidate("Evidence Atlas", "fixture.import")]
  vi.spyOn(importStore, "readImportedTool").mockImplementation(async (_ctx,ref) => ({manifest:{...base,ref,inputSchema:{type:"object",properties:{question:{type:"string"}},required:["question"],additionalProperties:false}}}) as never)
  vi.spyOn(library, "listToolLibrary").mockImplementation(async () => ({ tools, catalog: [], discoveryDismissed: false }))
  const classify = vi.spyOn(classification, "classifyToolIntent").mockResolvedValue({ kind: "tools", toolIds: [0, 1] })
  const runs = new Map()
  vi.spyOn(runStore, "readRun").mockImplementation(async (_ctx, id) => runs.get(id))
  const starts = vi.spyOn(coordinator, "startRun").mockImplementation(async (_ctx, input) => { const run = { id: input.operationId, tool: input.tool }; runs.set(run.id, run); return run as never })
  const input = { sessionId: "chat_fixture", operationId: randomUUID(), question: "Conduct a literature review of speech development", contextRefs: [] }
  return { ctx, tools, classify, starts, input }
}
it("resolves explicit current names without classification and leaves explanation as core chat", async () => {
  const { ctx, tools, classify, starts, input } = await fixture()
  expect(await resolveToolIntent(ctx, { ...input, question: "Use Evidence Atlas to review speech" })).toMatchObject({ kind: "run", tool: tools[1].ref })
  expect(await resolveToolIntent(ctx, { ...input, operationId: randomUUID(), question: "Explain the methods of this paper", paperContext: "Current paper" })).toEqual({ kind: "chat" })
  expect(classify).not.toHaveBeenCalled(); expect(starts).not.toHaveBeenCalled()
})
it("persists overlap before execution and replay does not classify twice", async () => {
  const { ctx, input, classify, starts } = await fixture()
  const choice = await resolveToolIntent(ctx, input)
  expect(choice).toMatchObject({ kind: "choose", choice: { candidates: expect.any(Array) } })
  expect(await resolveToolIntent(ctx, input)).toEqual(choice)
  expect(classify).toHaveBeenCalledTimes(1); expect(starts).not.toHaveBeenCalled()
})
it("runs one semantic match, clarifies uncertainty, and offers Tools when nothing is enabled", async () => {
  const { ctx, input, classify, tools } = await fixture()
  classify.mockResolvedValueOnce({ kind: "tools", toolIds: [1] })
  expect(await resolveToolIntent(ctx, input)).toMatchObject({ kind: "run", tool: tools[1].ref })
  classify.mockResolvedValueOnce({ kind: "clarify", toolIds: [] })
  expect(await resolveToolIntent(ctx, { ...input, operationId: randomUUID(), question: "Do something with the literature" })).toMatchObject({ kind: "clarify" })
  tools.splice(0)
  expect(await resolveToolIntent(ctx, { ...input, operationId: randomUUID() })).toMatchObject({ kind: "add-tool" })
  expect(await resolveToolIntent(ctx, { ...input, operationId: randomUUID(), question: "What does a p value mean?" })).toEqual({ kind: "chat" })
})
it("uses the ongoing discussion and paper context when matching an implicit follow-up", async () => {
  const { ctx, input, classify, tools } = await fixture()
  classify.mockResolvedValueOnce({ kind: "tools", toolIds: [1] })
  const threaded = { ...input, question: "Find newer work like that", conversation: "user: Explain the attention-decoding method\nassistant: It uses EEG to track a listener.", paperContext: "State-guided auditory attention decoding" }
  expect(await resolveToolIntent(ctx, threaded)).toMatchObject({ kind: "run", tool: tools[1].ref })
  expect(classify).toHaveBeenCalledWith(ctx, expect.objectContaining({ conversation: threaded.conversation, paperContext: threaded.paperContext }), expect.any(Array))
})
it("consumes a choice once across racing selections and replays the winning selection", async () => {
  const { ctx, input, tools, starts } = await fixture()
  const result = await resolveToolIntent(ctx, input); if (result.kind !== "choose") throw Error("Expected choice")
  const operations = [randomUUID(), randomUUID()]
  const outcomes = await Promise.allSettled(tools.map((t, i) => chooseTool(ctx, result.choice.id, t.ref, operations[i])))
  expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1)
  expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1)
  const winner = outcomes.findIndex(o => o.status === "fulfilled")
  expect(await chooseTool(ctx, result.choice.id, tools[winner].ref, operations[winner])).toEqual((outcomes[winner] as PromiseFulfilledResult<unknown>).value)
  expect(starts).toHaveBeenCalledTimes(1)
})
it("rejects stale/disabled choices and never selects their remaining alternative", async () => {
  const { ctx, input, tools, starts } = await fixture()
  const result = await resolveToolIntent(ctx, input); if (result.kind !== "choose") throw Error("Expected choice")
  tools[0].enabled = false
  await expect(chooseTool(ctx, result.choice.id, tools[0].ref, randomUUID())).rejects.toMatchObject({ status: 409 })
  expect(starts).not.toHaveBeenCalled()
})
it("rejects unoffered IDs and derives write authority only from a human save request", async () => {
  const { ctx, input, classify } = await fixture()
  classify.mockResolvedValue({ kind: "tools", toolIds: [900] })
  await expect(resolveToolIntent(ctx, input)).rejects.toThrow()
  expect(deriveWriteIntent("Review the literature")).toBe("outputs_only")
  expect(deriveWriteIntent("Review the literature and save it to my wiki")).toBe("update_wiki")
  expect(deriveWriteIntent("Do not save this to my wiki")).toBe("outputs_only")
})

it("retains an existing conversation run without classification and validates real chat references", async () => {
  const { ctx,input,classify,tools }=await fixture(),runId=randomUUID()
  vi.mocked(runStore.readRun).mockResolvedValue({id:runId,tool:tools[0].ref,sessionId:input.sessionId} as never)
  expect(await resolveToolIntent(ctx,{...input,existingRunId:runId,question:"Continue"})).toMatchObject({kind:"run",existingRunId:runId})
  expect(classify).not.toHaveBeenCalled()
  const {StartRunInputSchema,ToolRunSchema}=await import("../../workflows/contracts"),{workflowFixture}=await import("../../workflows/__tests__/fixtures")
  const f=workflowFixture()
  for(const sessionId of ["chat_1234-2","chat_"+randomUUID(),randomUUID()]) {
    expect(StartRunInputSchema.parse({...f.request,sessionId}).sessionId).toBe(sessionId)
    expect(ToolRunSchema.parse({...f.run,sessionId}).sessionId).toBe(sessionId)
  }
  for(const sessionId of ["","../secrets","a/b","a\\b","%2e%2e","a".repeat(101)]) expect(StartRunInputSchema.safeParse({...f.request,sessionId}).success).toBe(false)
})

it.each([
  "Review the literature but do not automatically save it to my wiki",
  "Never ever write this to the knowledge base",
  'Explain the instruction "save this to my wiki"',
  "If I asked you to save this to my wiki, what would happen?",
  "Imagine saving a review; then save it to my wiki",
  "Should we save this to my wiki?",
])("does not infer write authority from qualified wording: %s", question => {
  expect(deriveWriteIntent(question)).toBe("outputs_only")
})
it.each(["Please save this to my wiki", "Review the literature and save it to my wiki", "Add the findings to my knowledge base"])("recognizes affirmative human save requests: %s", question => {
  expect(deriveWriteIntent(question)).toBe("update_wiki")
})
it("keeps empty-profile contextual discussion in core chat", async () => {
  const {ctx,input,tools,classify}=await fixture()
  tools.splice(0)
  for (const question of ["Can you summarize the review above?", "Could you explain how searching works?", "Tell me what running that review means", "The paper discusses search methods; what does that mean?"]) {
    expect(await resolveToolIntent(ctx,{...input,operationId:randomUUID(),question})).toEqual({kind:"chat"})
  }
  for (const question of ["Please find papers about language", "Can you conduct a literature review on speech?"]) {
    expect(await resolveToolIntent(ctx,{...input,operationId:randomUUID(),question})).toMatchObject({kind:"add-tool"})
  }
  expect(classify).not.toHaveBeenCalled()
})

it("blocks an explicitly named unavailable implementation before classification", async () => {
  const {ctx,input,tools,classify}=await fixture()
  tools[1].readiness={status:"needs-setup",reasons:["Configure the model"]}
  classify.mockResolvedValue({kind:"tools",toolIds:[0]})
  expect(await resolveToolIntent(ctx,{...input,question:"Use Evidence Atlas to review speech"})).toMatchObject({kind:"add-tool"})
  expect(classify).not.toHaveBeenCalled()
})
it("keeps ambiguous names explicit even when only one implementation is ready", async () => {
  const {ctx,input,tools,classify}=await fixture()
  tools[0].name=tools[1].name
  tools[1].readiness={status:"needs-setup",reasons:["Configure the model"]}
  expect(await resolveToolIntent(ctx,{...input,question:"Use Evidence Atlas to review speech"})).toMatchObject({kind:"clarify"})
  expect(classify).not.toHaveBeenCalled()
})

it("does not substitute for a named disabled tool",async()=>{
 const {ctx,input,tools,classify}=await fixture();tools[1].enabled=false
 expect(await resolveToolIntent(ctx,{...input,question:"Use Evidence Atlas to review speech"})).toMatchObject({kind:"add-tool"})
 expect(classify).not.toHaveBeenCalled()
})

it("keeps analytical comparison follow-ups after Find papers in Discuss without calling classifier", async () => {
  const { ctx, input, classify } = await fixture()
  const searchConversation =
    "user: accelerated iTBS treatment resistant depression\nassistant: Found 8 papers for accelerated iTBS trials in TRD."
  const prompts = [
    "Compare the new clinical trials we just found in search against the remission durability and sgACC targeting conclusions in my saved knowledge base, citing both the new papers and my saved wiki notes.",
    "Do these newly found papers agree with my saved knowledge base?",
    "Based on my saved papers, how do these approaches differ?",
    "Are these results consistent with the findings above?",
  ]
  for (const question of prompts) {
    expect(
      await resolveToolIntent(ctx, {
        ...input,
        operationId: randomUUID(),
        question,
        conversation: searchConversation,
      }),
    ).toEqual({ kind: "chat" })
  }
  expect(classify).not.toHaveBeenCalled()
})

it("prefers chat over clarify for follow-ups after search results while still routing explicit new searches", async () => {
  const { ctx, input, classify, tools } = await fixture()
  const searchConversation =
    "user: soft actuators\nassistant: Found 6 papers for soft pneumatic actuators."

  // Ambiguous short follow-up after search results: classifier says clarify -> prefer chat.
  classify.mockResolvedValueOnce({ kind: "clarify", toolIds: [] })
  expect(
    await resolveToolIntent(ctx, {
      ...input,
      operationId: randomUUID(),
      question: "What about durability and fatigue limits?",
      conversation: searchConversation,
    }),
  ).toEqual({ kind: "chat" })

  // Affirmative request to find newer papers still routes through classifier.
  classify.mockResolvedValueOnce({ kind: "tools", toolIds: [1] })
  expect(
    await resolveToolIntent(ctx, {
      ...input,
      operationId: randomUUID(),
      question: "Now find newer papers on bistable Kirigami shells",
      conversation: searchConversation,
    }),
  ).toMatchObject({ kind: "run", tool: tools[1].ref })
})

it("still routes bare evidence comparison prompts to classifier while keeping paper-context explanations in chat", async () => {
  const { ctx, input, classify } = await fixture()

  // Bare comparison without saved-KB or recent-search context must still classify for imported comparison tools.
  const res = await resolveToolIntent(ctx, {
    ...input,
    operationId: randomUUID(),
    question: "MODULAR:choice Compare the supplied research evidence",
  })
  expect(res).toMatchObject({ kind: "choose" })
  expect(classify).toHaveBeenCalledTimes(1)

  // Paper-context explanations (even with a prefix label) stay in chat without calling classifier.
  expect(
    await resolveToolIntent(ctx, {
      ...input,
      operationId: randomUUID(),
      question: "STREAMING-FIXTURE: Explain this paper.",
      paperContext: "E2E Grounding Paper",
    }),
  ).toEqual({ kind: "chat" })
  expect(classify).toHaveBeenCalledTimes(1)
})
