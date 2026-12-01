// Validation-constraint keywords that Anthropic structured outputs and some
// OpenAI-compatible backends reject as "extra inputs" (live-verified against
// Anthropic /v1/messages output_config.format and GMI Cloud's Anthropic
// passthrough). Stripping them on the wire is safe: the harness re-validates
// every structured result client-side with the full Zod schema.
const UNSUPPORTED_CONSTRAINT_KEYWORDS = new Set([
  "minItems", "maxItems", "minLength", "maxLength",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "multipleOf", "pattern", "minProperties", "maxProperties", "format",
])

// Keys whose value is a map of NAMES -> subschemas. Keyword filtering must not
// apply to the names themselves (a property legitimately named "pattern" or
// "maxLength" is data, not a constraint keyword) — only to schema nodes.
const NAME_MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties"])

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode)
  if (node === null || typeof node !== "object") return node
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$schema") continue
    if (UNSUPPORTED_CONSTRAINT_KEYWORDS.has(key)) continue
    if (NAME_MAP_KEYS.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const map: Record<string, unknown> = {}
      for (const [name, subschema] of Object.entries(value as Record<string, unknown>)) {
        map[name] = sanitizeSchemaNode(subschema)
      }
      out[key] = map
      continue
    }
    out[key] = sanitizeSchemaNode(value)
  }
  return out
}

/** Prepares a Zod-emitted JSON Schema for Anthropic and OpenAI-compatible wire
 * contracts by dropping `$schema` and unsupported constraint keywords. Pure. */
export function sanitizeJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return sanitizeSchemaNode(schema) as Record<string, unknown>
}
