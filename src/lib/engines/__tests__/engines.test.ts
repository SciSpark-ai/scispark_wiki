import { afterEach, describe, expect, it, vi } from "vitest"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { z } from "zod"
import { DEFAULT_ENGINES, EngineSettingsSchema } from "../contracts"
import { engineEnvironment, runEngineProcess } from "../process"
import { clearLocalEngineStatusCache, extractJsonObject, localEngineStatus, sanitizeDiagnostic, supportedVersion } from "../status"
import { CompletionEvents, completionArguments, LocalEngineProvider } from "../local-provider"
import { LLMError } from "../../llm/types"
import { DEFAULT_SETTINGS, loadSettings, saveSettings, resolveTier, buildProvider, isAiReady } from "../../llm/settings"
import { MemoryVaultStorage } from "../../vault/memory-storage"
import { runSkill } from "../../skills/runner"
import { Meter } from "../../llm/metering"
import { summarizeUsage } from "../../llm/usage-summary"
import { completeStructured } from "../../llm/structured"
import { codexNativeSchema } from "../schema"
import { AssessmentsSchema } from "../../recommendation/contract"
import { setServerVaultForTests } from "../../server/vault"
import * as settingsRoute from "../../../app/api/settings/route"
import * as statusRoute from "../../../app/api/settings/engines/route"

function fixtures() {
  vi.stubEnv("SCISPARK_CODEX_PATH", resolve("e2e/fixtures/engines/codex.mjs"))
  vi.stubEnv("SCISPARK_CLAUDE_PATH", resolve("e2e/fixtures/engines/claude.mjs"))
}
const tempDirs: string[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  clearLocalEngineStatusCache()
  setServerVaultForTests(null)
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function makeMockCli(scriptBody: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "scispark-cli-"))
  tempDirs.push(dir)
  const file = join(dir, "cli.mjs")
  await writeFile(file, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8")
  await chmod(file, 0o755)
  return file
}
const request = { messages: [{ role: "user" as const, content: "Please return ready" }], maxTokens: 256 }
const schema = z.object({ message: z.literal("ready") }).strict()

describe("engine boundary", () => {
  it("streams Claude structured output before the result, without streaming reasoning", () => {
    const onText = vi.fn()
    const events = new CompletionEvents("claude-code", onText)
    const send = (event: object) => events.accept(JSON.stringify({ type: "stream_event", event }))
    send({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })
    send({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private" } })
    send({ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "StructuredOutput" } })
    send({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"answer":"Hello' } })
    expect(onText).toHaveBeenLastCalledWith('{"answer":"Hello')
    expect(events.done).toBe(false)
    expect(onText.mock.calls.flat().join("")).not.toContain("private")
  })
  it("streams the Codex answer through its app-server before completion", async () => {
    fixtures()
    const previews: string[] = []
    const result = await completeStructured(new LocalEngineProvider("codex", DEFAULT_ENGINES), "model", request,
      z.object({ answer: z.string(), citedPageIds: z.array(z.string()) }), {
        streamField: "answer", onText: text => { previews.push(text) },
      })
    expect(previews).toContain("Fixture research")
    expect(previews.at(-1)).toBe(result.value.answer)
    expect(previews.join("")).not.toContain("private")
    expect(result.usage).toMatchObject({ reported: true, inputTokens: 100, outputTokens: 20 })
  })
  it("preserves optional evidence contracts through prompt JSON, using native schemas only when compatible", () => {
    expect(codexNativeSchema(z.toJSONSchema(schema))).toBe(true)
    const jsonSchema = z.toJSONSchema(AssessmentsSchema)
    expect(codexNativeSchema(jsonSchema)).toBe(false)
    expect(completionArguments("codex", "model", { ...request, jsonSchema }, "/tmp/schema")).not.toContain("--output-schema")
    expect(codexNativeSchema(z.toJSONSchema(z.object({ arbitrary: z.record(z.string(), z.string()) })))).toBe(false)
  })
  it("accepts Codex diagnostic items while preserving completion and usage", () => {
    const events = new CompletionEvents("codex")
    events.accept(JSON.stringify({ type: "item.completed", item: { type: "error", message: "Metadata warning" } }))
    events.accept(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"message":"ready"}' } }))
    events.accept(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }))
    expect(events.failed).toBe(false)
    expect(events.done).toBe(true)
    expect(events.usage.reported).toBe(true)
  })
  it("accepts a completed Codex request after the CLI reconnects internally", async () => {
    fixtures()
    const provider = new LocalEngineProvider("codex", DEFAULT_ENGINES)
    const spy = vi.spyOn(provider, "complete")
    const result = await provider.complete("model", { messages: [{ role: "user", content: "FIXTURE_RECONNECT_SUCCESS" }] })
    expect(result.text).toBe("ready")
    expect(result.usage.reported).toBe(true)
    expect(spy).toHaveBeenCalledTimes(1)
  })
  it("still rejects exhausted Codex reconnects", () => {
    const events = new CompletionEvents("codex")
    events.accept(JSON.stringify({ type: "error", message: "Reconnecting... 5/5 (stream disconnected before completion)" }))
    events.accept(JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected before completion" } }))
    expect(events.failed).toBe(true)
    expect(events.done).toBe(false)
    expect(events.failureMessage).toContain("connection failed")
  })
  it("classifies model rejection without exposing raw CLI diagnostics", () => {
    const events = new CompletionEvents("codex")
    events.accept(JSON.stringify({ type: "error", message: "The model is not supported with ChatGPT. secret-token" }))
    expect(events.failed).toBe(true)
    expect(events.failureMessage).toContain("selected model")
    expect(events.failureMessage).not.toContain("secret-token")
  })
  it.each([
    ["stream disconnected before completion: error sending request", "connection failed"],
    ["You've hit your usage limit. Try again later", "usage limit"],
    ["Token has expired. Please sign in again", "sign-in expired"],
    ["unexpected status 503 Service Unavailable", "temporarily unavailable"],
  ])("explains a failed Codex turn safely: %s", (message, expected) => {
    const events = new CompletionEvents("codex")
    events.accept(JSON.stringify({ type: "turn.failed", error: { message: `${message} credential=DO-NOT-LEAK` } }))
    expect(events.failed).toBe(true)
    expect(events.failureMessage).toContain(expected)
    expect(events.failureMessage).not.toContain("DO-NOT-LEAK")
  })
  it("does not stream Claude's failed result as an assistant answer", () => {
    const onText = vi.fn()
    const events = new CompletionEvents("claude-code", onText)
    events.accept(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "connection reset credential=DO-NOT-LEAK" }))
    expect(events.failed).toBe(true)
    expect(events.failureMessage).toContain("connection failed")
    expect(onText).not.toHaveBeenCalled()
    expect(events.text).toBe("")
  })
  it("explains Claude's schema-dialect rejection without exposing raw diagnostics", () => {
    const events = new CompletionEvents("claude-code")
    events.accept(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true,
      errors: ['Error: --json-schema is not a valid JSON Schema: no schema with key or ref "https://json-schema.org/draft/2020-12/schema" credential=DO-NOT-LEAK'] }))
    expect(events.failureMessage).toContain("rejected the response schema")
    expect(events.failureMessage).not.toContain("DO-NOT-LEAK")
  })
  it("does not inherit credentials, endpoints or agent customizations, while preserving proxy/config vars and expanded PATH", () => {
    const env = engineEnvironment({
      NODE_ENV: "test", HOME: "/users/researcher", PATH: "/usr/bin:/usr/local/bin",
      HTTP_PROXY: "http://proxy.corp:8080", HTTPS_PROXY: "http://proxy.corp:8443", ALL_PROXY: "socks5://proxy.corp:1080", NO_PROXY: "localhost,127.0.0.1",
      http_proxy: "http://lower:8080", https_proxy: "http://lower:8443", all_proxy: "socks5://lower:1080", no_proxy: "localhost",
      CLAUDE_CONFIG_DIR: "/users/researcher/.claude-alt", XDG_CONFIG_HOME: "/users/researcher/.config",
      SSL_CERT_FILE: "/etc/ssl/corp.pem", NODE_EXTRA_CA_CERTS: "/etc/ssl/extra.pem",
      OPENAI_API_KEY: "secret", ANTHROPIC_API_KEY: "secret", CLAUDECODE: "1", CODEX_HOME: "/private", NODE_OPTIONS: "--require malicious", ANTHROPIC_BASE_URL: "evil",
    })
    for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "CLAUDECODE", "CODEX_HOME", "NODE_OPTIONS", "ANTHROPIC_BASE_URL"]) expect(env[key]).toBeUndefined()
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy", "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]) {
      expect(env[key]).toBeTruthy()
    }
    const dirs = (env.PATH ?? "").split(":")
    expect(dirs).toEqual(expect.arrayContaining([
      "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin",
      "/users/researcher/.npm-global/bin", "/users/researcher/.volta/bin",
      "/users/researcher/.fnm/current/bin", "/users/researcher/.bun/bin", "/users/researcher/.local/bin",
    ]))
    expect(dirs.filter((d) => d === "/usr/local/bin")).toHaveLength(1)
  })
  it("rejects unvalidated command configuration and uses lower-bound version checks", () => {
    expect(EngineSettingsSchema.safeParse({ ...DEFAULT_ENGINES, executable: "evil" }).success).toBe(false)
    expect(supportedVersion("codex", "0.100.0")).toBe(false)
    expect(supportedVersion("codex", "0.145.9")).toBe(false)
    expect(supportedVersion("codex", "0.146.0")).toBe(true)
    expect(supportedVersion("codex", "0.159.0")).toBe(true)
    expect(supportedVersion("codex", "0.160.0")).toBe(true)
    expect(supportedVersion("codex", "1.0.0")).toBe(true)
    expect(supportedVersion("claude-code", "2.1.209")).toBe(false)
    expect(supportedVersion("claude-code", "2.0.999")).toBe(false)
    expect(supportedVersion("claude-code", "2.1.210")).toBe(true)
    expect(supportedVersion("claude-code", "2.2.0")).toBe(true)
    expect(supportedVersion("claude-code", "3.0.0")).toBe(true)
  })
  it("preserves specific LLMError messages thrown from onLine and stops processing buffered lines", async () => {
    const seen: string[] = []
    await expect(runEngineProcess({
      executable: process.execPath,
      args: ["-e", 'process.stdout.write("line1\\nline2\\nline3\\n")'],
      cwd: tmpdir(),
      timeoutMs: 5_000,
      onLine(line) {
        seen.push(line)
        throw new LLMError("Specific local protocol error")
      },
    })).rejects.toThrow("Specific local protocol error")
    expect(seen).toEqual(["line1"])
  })
  it("clears structuredBlock on content_block_stop and keeps streamed text when Claude result is empty", () => {
    const onText = vi.fn()
    const events = new CompletionEvents("claude-code", onText)
    const send = (event: object) => events.accept(JSON.stringify({ type: "stream_event", event }))
    send({ type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "StructuredOutput" } })
    send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"answer":"kept"}' } })
    send({ type: "content_block_stop", index: 0 })
    // A subsequent delta at the same index after stop must not append to the closed structured block.
    send({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "TRAILING" } })
    events.accept(JSON.stringify({ type: "result", subtype: "success", result: "", usage: { input_tokens: 10, output_tokens: 5 } }))
    expect(events.done).toBe(true)
    expect(events.failed).toBe(false)
    expect(events.text).toBe('{"answer":"kept"}')
  })
  it("parses fenced JSON from Codex prompt-JSON fallback via parseJsonLoosely", async () => {
    const cli = await makeMockCli(`
      const args = process.argv.slice(2);
      if (args.includes("--version")) { console.log("codex-cli 0.160.0"); process.exit(0); }
      if (args.includes("status")) { console.log("Logged in using ChatGPT"); process.exit(0); }
      if (args[0] === "app-server") {
        const { createInterface } = await import("node:readline");
        for await (const line of createInterface({ input: process.stdin })) {
          const m = JSON.parse(line);
          if (m.method === "initialize") console.log(JSON.stringify({ id: m.id, result: {} }));
          else if (m.method === "model/list") console.log(JSON.stringify({ id: m.id, result: { data: [{ model: "model", displayName: "model" }], nextCursor: null } }));
        }
        process.exit(0);
      }
      for await (const _ of process.stdin) {}
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Here is the JSON:\\n\`\`\`json\\n{\\"message\\":\\"ready\\"}\\n\`\`\`" } }));
      console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 8 } }));
    `)
    vi.stubEnv("SCISPARK_CODEX_PATH", cli)
    const provider = new LocalEngineProvider("codex", DEFAULT_ENGINES)
    const optional = z.object({ message: z.literal("ready"), extra: z.string().optional() })
    const result = await completeStructured(provider, "model", request, optional)
    expect(result.value).toEqual({ message: "ready" })
  })
  it("parses Claude auth status resiliently across subscription auth methods, redacts diagnostics, and caches with fresh bypass", async () => {
    expect(extractJsonObject('Update available: 2.2.1\n{"loggedIn":true,"authMethod":"oauth"}\nDone')).toEqual({ loggedIn: true, authMethod: "oauth" })
    expect(sanitizeDiagnostic('token=sk-ant-1234567890 email="user@example.com" Bearer secret.jwt.here')).not.toContain("sk-ant-1234567890")
    expect(sanitizeDiagnostic('token=sk-ant-1234567890 email="user@example.com" Bearer secret.jwt.here')).not.toContain("user@example.com")

    for (const authMethod of ["claude.ai", "oauth", "firstParty", "claude_ai"]) {
      clearLocalEngineStatusCache()
      const cli = await makeMockCli(`
        const args = process.argv.slice(2);
        if (args.includes("--version")) { console.log("2.2.0 (Claude Code)"); process.exit(0); }
        console.log("Notice: checking auth {info}");
        console.log(JSON.stringify({ loggedIn: true, authMethod: ${JSON.stringify(authMethod)}, email: "private@example.com" }));
        console.log("Done");
      `)
      vi.stubEnv("SCISPARK_CLAUDE_PATH", cli)
      const status = await localEngineStatus("claude-code")
      expect(status.state).toBe("ready")
      expect(status.version).toBe("2.2.0")
      expect(status.detail).toBeUndefined()
    }

    // API-key session is rejected with sanitized diagnostic detail (never email or token)
    clearLocalEngineStatusCache()
    const counterDir = await mkdtemp(join(tmpdir(), "scispark-count-"))
    tempDirs.push(counterDir)
    const countFile = join(counterDir, "count.txt")
    const cli = await makeMockCli(`
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      if (args.includes("--version")) {
        appendFileSync(${JSON.stringify(countFile)}, "v\\n");
        console.log("2.2.3 (Claude Code)");
        process.exit(0);
      }
      console.error("stderr warning api_key=sk-ant-secret123456789 user@example.com");
      console.log(JSON.stringify({ loggedIn: true, authMethod: "api_key", email: "user@example.com", orgName: "SecretOrg" }));
    `)
    vi.stubEnv("SCISPARK_CLAUDE_PATH", cli)
    const first = await localEngineStatus("claude-code")
    expect(first.state).toBe("signed-out")
    expect(first.detail).toContain("authMethod=api_key")
    expect(first.detail).not.toContain("user@example.com")
    expect(first.detail).not.toContain("sk-ant-secret123456789")
    expect(first.detail).not.toContain("SecretOrg")

    // Second call hits TTL cache (no extra subprocess spawn)
    const cached = await localEngineStatus("claude-code")
    expect(cached).toEqual(first)
    const { readFile } = await import("node:fs/promises")
    expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(1)

    // Explicit { fresh: true } and POST /api/settings/engines bypass cache
    await localEngineStatus("claude-code", { fresh: true })
    expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(2)
    await statusRoute.POST(new Request("http://localhost/api/settings/engines", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ engine: "claude-code" }) }))
    expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(3)
  })
  it("ignores reasoning and rejects unexpected tool execution", () => {
    const onText = vi.fn(); const events = new CompletionEvents("codex", onText)
    events.accept(JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "private" } }))
    expect(onText).not.toHaveBeenCalled()
    expect(() => events.accept(JSON.stringify({ type: "item.started", item: { type: "command_execution" } }))).toThrow()
    expect(events.usage.reported).toBe(false)
  })
  it("protects process-launch endpoints from cross-origin requests", async () => {
    const response = await statusRoute.POST(new Request("http://localhost:3000/api/settings/engines", { method: "POST", headers: { host: "localhost:3000", origin: "https://evil.test" }, body: JSON.stringify({ engine: "codex" }) }))
    expect(response.status).toBe(403)
  })
  it("loads Codex model choices from the installed CLI without inference", async () => {
    fixtures()
    const response = await statusRoute.POST(new Request("http://localhost/api/settings/engines", { method: "POST", headers: { host: "localhost" }, body: JSON.stringify({ engine: "codex" }) }))
    const { status } = await response.json()
    expect(status.models).toEqual(expect.arrayContaining([expect.objectContaining({ id: "gpt-5.6-sol" })]))
    expect(status.models.some((m: { id: string }) => m.id === "gpt-6-astra")).toBe(false)
  })
  it("stops a real child process on cancellation", async () => {
    const abort = new AbortController()
    const result = runEngineProcess({ executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: tmpdir(), timeoutMs: 10_000, signal: abort.signal })
    abort.abort()
    await expect(result).rejects.toThrow("cancelled")
  })
  it("stops a real child process at its deadline", async () => {
    await expect(runEngineProcess({ executable: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: tmpdir(), timeoutMs: 40 })).rejects.toThrow("timed out")
  })
})

for (const engine of ["codex", "claude-code"] as const) describe(engine, () => {
  it("validates schemas containing optional fields through the subprocess", async () => {
    fixtures()
    const provider = new LocalEngineProvider(engine, DEFAULT_ENGINES)
    const optional = z.object({ message: z.literal("ready"), evidence: z.string().optional() })
    const result = await completeStructured(provider, "model", request, optional)
    expect(result.value).toEqual({ message: "ready" })
    expect(result.usage.reported).toBe(true)
  })
  it("checks status and completes a structured skill without any API key or dollar budget", async () => {
    fixtures()
    const storage = new MemoryVaultStorage()
    const settings = { ...DEFAULT_SETTINGS, keys: {}, dailyBudgetUsd: 0, engines: { ...DEFAULT_ENGINES, kind: engine } }
    await saveSettings(storage, settings)
    expect(await isAiReady(settings)).toBe(true)
    expect((await localEngineStatus(engine)).state).toBe("ready")
    expect(resolveTier(settings, "strong").model).toBe(DEFAULT_ENGINES.models[engine].strong)
    const onText = vi.fn()
    const result = await runSkill({ storage, skill: { name: "fixture", version: "1", run: (ctx) => ctx.llmStructured("strong", request, schema, { streamField: "message" }) }, input: {}, onText })
    expect(result.status).toBe("ok"); expect(result.output).toEqual({ message: "ready" })
    expect(onText).toHaveBeenCalledWith("ready")
    expect(result.costUsd).toBeNull()
    expect(result.usage).toMatchObject({ engine, billingMode: "subscription", inputTokens: 100, outputTokens: 20 })
    const meter = new Meter(storage)
    expect(await meter.spendingToday()).toEqual({ totalUsd: 0, knownUsd: 0, unpricedCount: 0 })
    const summary = summarizeUsage(await meter.recordsForDay(new Date().toISOString().slice(0, 10)), new Date())
    expect(summary.subscription?.calls).toBe(1)
    expect(summary.unpricedCount).toBe(0)
  })
  it("never returns raw runtime stderr", async () => {
    fixtures()
    const provider = new LocalEngineProvider(engine, DEFAULT_ENGINES)
    await expect(provider.complete("model", { messages: [{ role: "user", content: "FIXTURE_ERROR" }] })).rejects.toThrow("no automatic retry")
    try { await provider.complete("model", { messages: [{ role: "user", content: "FIXTURE_ERROR" }] }) } catch (e) { expect(String(e)).not.toContain("DO-NOT-LEAK") }
  })
  it("explains stderr-only connection failures without guessing account limits or leaking diagnostics", async () => {
    fixtures()
    const provider = new LocalEngineProvider(engine, DEFAULT_ENGINES)
    const spy = vi.spyOn(provider, "complete")
    const failure = await provider.complete("model", { messages: [{ role: "user", content: "FIXTURE_NETWORK_FAILURE" }] }).catch(e => e)
    expect(failure.message).toContain("connection failed")
    expect(failure.message).not.toContain("DO-NOT-LEAK")
    expect(failure.message).not.toContain("account limits")
    expect(spy).toHaveBeenCalledTimes(1)
  })
  it("records unknown subscription usage after a failed dispatch", async () => {
    fixtures()
    const storage = new MemoryVaultStorage()
    await saveSettings(storage, { ...DEFAULT_SETTINGS, engines: { ...DEFAULT_ENGINES, kind: engine } })
    const result = await runSkill({ storage, skill: { name: "failed-engine", version: "1", run: (ctx) => ctx.llm("fast", { messages: [{ role: "user", content: "FIXTURE_ERROR" }] }) }, input: {} })
    expect(result.status).toBe("error")
    expect(result.costUsd).toBeNull()
    expect(result.usage).toMatchObject({ engine, reported: false, billingMode: "subscription" })
    expect(result.error).not.toContain("DO-NOT-LEAK")
    const records = await new Meter(storage).recordsForDay(new Date().toISOString().slice(0, 10))
    expect(records).toHaveLength(1)
    expect(records[0].model).toBe(DEFAULT_ENGINES.models[engine].fast)
  })
  it("does not retry schema-invalid subscription responses", async () => {
    fixtures()
    const provider = buildProvider({ ...DEFAULT_SETTINGS, engines: { ...DEFAULT_ENGINES, kind: engine } }, "strong")
    const spy = vi.spyOn(provider, "complete")
    await expect(completeStructured(provider, "model", { messages: [{ role: "user", content: "FIXTURE_INVALID" }] }, schema)).rejects.toThrow("validation failed")
    expect(spy).toHaveBeenCalledTimes(1)
  })
  it("preserves both configurations, API keys and sibling settings during saves", async () => {
    const storage = new MemoryVaultStorage(); setServerVaultForTests(storage)
    await storage.write(".scispark/settings.json", JSON.stringify({ llm: { ...DEFAULT_SETTINGS, keys: { anthropic: "secret" } }, untouched: { data: true } }))
    const engines = { ...DEFAULT_ENGINES, kind: engine }
    const result = await settingsRoute.PUT(new Request("http://localhost/api/settings", { method: "PUT", body: JSON.stringify({ patch: { engines } }) }))
    expect(result.status).toBe(200)
    expect(await result.text()).not.toContain("secret")
    await settingsRoute.PUT(new Request("http://localhost/api/settings", { method: "PUT", body: JSON.stringify({ patch: { dailyBudgetUsd: 7 } }) }))
    expect((await loadSettings(storage)).engines).toEqual(engines)
    expect(JSON.parse((await storage.read(".scispark/settings.json"))!).untouched).toEqual({ data: true })
  })
  it("selects tools-off and isolated configuration flags", () => {
    const args = completionArguments(engine, "model", request, "/tmp/schema")
    expect(args).not.toContain("--dangerously-skip-permissions")
    expect(args).not.toContain("--dangerously-bypass-approvals-and-sandbox")
    expect(args).toContain(engine === "codex" ? "--ignore-user-config" : "--safe-mode")
    expect(args).toContain(engine === "codex" ? "features.shell_tool=false" : "--tools")
  })
})
