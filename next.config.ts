import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/api/tools{,/**}": ["./src/lib/extensions/catalog/opencite/**", "./scripts/tool-command-worker.mjs", "./node_modules/@anthropic-ai/sandbox-runtime/**", "./node_modules/@pondwader/socks5-server/**", "./node_modules/node-forge/**", "./node_modules/commander/**", "./node_modules/zod/**"],
    "/api/reviews/*/pdf": ["./scripts/review-pdf-worker.mjs", "./node_modules/pdfjs-dist/**", "./node_modules/@napi-rs/canvas*/**"],
    "/api/reviews/*": ["./scripts/review-pdf-worker.mjs", "./node_modules/pdfjs-dist/**", "./node_modules/@napi-rs/canvas*/**"],
    "/api/skills/chat": ["./scripts/review-pdf-worker.mjs", "./node_modules/pdfjs-dist/**", "./node_modules/@napi-rs/canvas*/**"],
    "/api/skills/digest": ["./scripts/review-pdf-worker.mjs", "./node_modules/pdfjs-dist/**", "./node_modules/@napi-rs/canvas*/**"],
  },
  // Raise the proxy body buffer ceiling above the 10 MB default so large PDF
  // uploads routed through src/proxy.ts to /api/vault/file are not truncated.
  experimental: {
    proxyClientMaxBodySize: "50mb",
  },
  // The local app is also the human-test preview. Do not cover its controls
  // with the development badge; compile/runtime error overlays remain enabled.
  devIndicators: false,
  // Lets scripts/live-local-runtime.mjs (M11 Task 12) spawn a second, fully
  // isolated `next dev` instance for the same project directory alongside a
  // developer's own dev server: Next's dev-server lockfile lives under
  // `distDir` (default `.next`), so two servers sharing the default distDir
  // collide ("Another next dev server is already running") regardless of
  // port. Unset in normal runs — this only takes effect when the live gate
  // sets SCISPARK_LIVE_GATE_DIST_DIR.
  ...(process.env.SCISPARK_LIVE_GATE_DIST_DIR
    ? { distDir: process.env.SCISPARK_LIVE_GATE_DIST_DIR }
    : {}),
};

export default nextConfig;
