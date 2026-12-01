import { describe, it, expect, vi, beforeEach } from "vitest"
import { NextRequest } from "next/server"

const { handleFetchRelayMock } = vi.hoisted(() => ({
  handleFetchRelayMock: vi.fn(),
}))

vi.mock("@/lib/server/fetch-relay", () => ({
  handleFetchRelay: handleFetchRelayMock,
}))

import { GET } from "../route"

describe("GET /api/fetch route", () => {
  beforeEach(() => {
    handleFetchRelayMock.mockReset().mockResolvedValue(new Response("ok", { status: 200 }))
  })

  it("ignores spoofed X-Forwarded-For headers and always uses the fixed 'local' rate-limit key", async () => {
    const req1 = new NextRequest("http://127.0.0.1:3000/api/fetch?url=https%3A%2F%2Farxiv.org%2Fabs%2F2401.00001", {
      headers: { "x-forwarded-for": "203.0.113.10, 198.51.100.2" },
    })
    const req2 = new NextRequest("http://127.0.0.1:3000/api/fetch?url=https%3A%2F%2Farxiv.org%2Fabs%2F2401.00002", {
      headers: { "x-forwarded-for": "198.51.100.99" },
    })

    const res1 = await GET(req1)
    const res2 = await GET(req2)

    expect(res1.status).toBe(200)
    expect(res2.status).toBe(200)
    expect(handleFetchRelayMock).toHaveBeenNthCalledWith(1, "https://arxiv.org/abs/2401.00001", "local")
    expect(handleFetchRelayMock).toHaveBeenNthCalledWith(2, "https://arxiv.org/abs/2401.00002", "local")
  })
})
