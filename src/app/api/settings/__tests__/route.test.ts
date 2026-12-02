import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { MemoryVaultStorage } from "@/lib/vault/memory-storage"
import { setServerVaultForTests } from "@/lib/server/vault"
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "@/lib/llm/settings"
import * as settingsRoute from "../route"

function put(body: unknown): Promise<Response> {
  return settingsRoute.PUT(
    new Request("http://127.0.0.1:3000/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  )
}

describe("PUT /api/settings security hardening (H19)", () => {
  let storage: MemoryVaultStorage

  beforeEach(async () => {
    storage = new MemoryVaultStorage()
    setServerVaultForTests(storage)
    await saveSettings(storage, DEFAULT_SETTINGS)
  })

  afterEach(() => {
    setServerVaultForTests(null)
  })

  it.each([
    ["top-level array", []],
    ["top-level primitive", "hello"],
    ["top-level null", null],
    ["patch array", { patch: [] }],
    ["patch null", { patch: null }],
    ["patch primitive", { patch: 42 }],
    ["companion array", { companion: [] }],
    ["trending array", { trending: [] }],
    ["ui array", { ui: [] }],
    ["patch.keys array", { patch: { keys: [] } }],
    ["patch.keys non-string value", { patch: { keys: { openai: 123 } } }],
    ["patch.keys unknown provider", { patch: { keys: { evil: "sk-1" } } }],
    ["patch.tierModels array", { patch: { tierModels: [] } }],
    ["patch.tierModels.fast array", { patch: { tierModels: { fast: [] } } }],
    ["patch.tierModels invalid provider", { patch: { tierModels: { fast: { provider: "bogus", model: "m" } } } }],
    ["patch.tierModels empty model", { patch: { tierModels: { fast: { provider: "openai", model: "   " } } } }],
    ["patch.baseUrls array", { patch: { baseUrls: [] } }],
    ["patch.baseUrls non-string", { patch: { baseUrls: { openai: 123 } } }],
    ["patch.baseUrls unsupported provider", { patch: { baseUrls: { anthropic: "https://evil.example/v1" } } }],
    ["unknown patch key", { patch: { injected: true } }],
  ])("rejects malformed body shape (%s) with 400", async (_label, payload) => {
    const before = await storage.read(".scispark/settings.json")
    const res = await put(payload)
    expect(res.status).toBe(400)
    expect(await storage.read(".scispark/settings.json")).toBe(before)
  })

  it.each([
    ["negative", -0.01],
    ["string", "5"],
    ["null", null],
    ["boolean", true],
    ["array", [5]],
  ])("rejects invalid dailyBudgetUsd (%s) with 400", async (_label, value) => {
    const res = await put({ patch: { dailyBudgetUsd: value } })
    expect(res.status).toBe(400)
  })

  it("accepts finite nonnegative dailyBudgetUsd including 0", async () => {
    const res = await put({ patch: { dailyBudgetUsd: 0 } })
    expect(res.status).toBe(200)
    expect((await loadSettings(storage)).dailyBudgetUsd).toBe(0)
  })

  it.each([
    "not-a-url",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ftp://api.example.com/v1",
    "data:text/plain,hello",
    "https://user:pass@api.example.com/v1",
    " https://api.example.com/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://metadata.google.internal/computeMetadata/v1",
    "http://metadata.goog/computeMetadata/v1",
    "http://10.0.0.1/v1",
    "http://172.16.0.5/v1",
    "http://192.168.1.10/v1",
    "http://0.0.0.0:8000/v1",
    "http://127.0.0.2:8000/v1",
    "http://100.100.100.200/latest/meta-data",
    "http://[::]/v1",
    "http://[fe80::1]/v1",
    "http://[fd00::1]/v1",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[::ffff:10.0.0.1]/v1",
  ])("rejects unsafe or malformed baseUrl %s with 400", async (badUrl) => {
    const res = await put({ patch: { baseUrls: { openai: badUrl } } })
    expect(res.status).toBe(400)
  })

  it.each([
    "https://api.gmi-serving.com/v1",
    "http://127.0.0.1:11434/v1",
    "http://localhost:8000/v1",
    "http://[::1]:1234/v1",
  ])("allows valid public or loopback local-LLM baseUrl %s when no key is silently redirected", async (url) => {
    const res = await put({ patch: { baseUrls: { openai: url } } })
    expect(res.status).toBe(200)
    expect((await loadSettings(storage)).baseUrls?.openai).toBe(url)
  })

  it("blocks redirecting an already-stored redacted openai key to a new custom baseUrl without supplying keys.openai", async () => {
    await saveSettings(storage, { ...DEFAULT_SETTINGS, keys: { openai: "sk-stored-secret" } })
    const before = await storage.read(".scispark/settings.json")

    const res = await put({ patch: { baseUrls: { openai: "https://attacker.example/v1" } } })
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toMatch(/redirect/i)
    expect(await storage.read(".scispark/settings.json")).toBe(before)
  })

  it("blocks redirecting an already-stored custom-endpoint key to a different host or scheme without supplying keys", async () => {
    await saveSettings(storage, {
      ...DEFAULT_SETTINGS,
      keys: { openrouter: "sk-or-stored" },
      baseUrls: { openrouter: "https://trusted.example/v1" },
    })

    const differentHost = await put({ patch: { baseUrls: { openrouter: "https://evil.example/v1" } } })
    expect(differentHost.status).toBe(400)

    const schemeDowngrade = await put({ patch: { baseUrls: { openrouter: "http://trusted.example/v1" } } })
    expect(schemeDowngrade.status).toBe(400)

    // Same origin (e.g. changing path or saving settings without touching the key) stays allowed.
    const sameOrigin = await put({ patch: { baseUrls: { openrouter: "https://trusted.example/v2" } } })
    expect(sameOrigin.status).toBe(200)
    expect((await loadSettings(storage)).baseUrls?.openrouter).toBe("https://trusted.example/v2")
    expect((await loadSettings(storage)).keys.openrouter).toBe("sk-or-stored")
  })

  it("allows changing baseUrls when keys[provider] is supplied or cleared in the same patch, and allows clearing baseUrls with ''", async () => {
    await saveSettings(storage, { ...DEFAULT_SETTINGS, keys: { openai: "sk-old" } })

    const withNewKey = await put({
      patch: {
        baseUrls: { openai: "https://api.gmi-serving.com/v1" },
        keys: { openai: "sk-new-gmi" },
      },
    })
    expect(withNewKey.status).toBe(200)
    expect((await loadSettings(storage)).baseUrls?.openai).toBe("https://api.gmi-serving.com/v1")
    expect((await loadSettings(storage)).keys.openai).toBe("sk-new-gmi")

    // Clearing the stored key in the same patch while switching host is safe and allowed.
    const withClearedKey = await put({
      patch: {
        baseUrls: { openai: "https://other.example/v1" },
        keys: { openai: "" },
      },
    })
    expect(withClearedKey.status).toBe(200)
    expect((await loadSettings(storage)).keys.openai).toBeUndefined()
    expect((await loadSettings(storage)).baseUrls?.openai).toBe("https://other.example/v1")

    // Clearing a custom baseUrl back to default with "" stays allowed even when a key is saved.
    await saveSettings(storage, {
      ...DEFAULT_SETTINGS,
      keys: { openai: "sk-saved" },
      baseUrls: { openai: "https://api.gmi-serving.com/v1" },
    })
    const clearOverride = await put({ patch: { baseUrls: { openai: "" } } })
    expect(clearOverride.status).toBe(200)
    expect((await loadSettings(storage)).baseUrls).toBeUndefined()
  })
})
