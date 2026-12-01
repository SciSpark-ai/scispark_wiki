import type { VaultStorage } from "../vault/storage"
import type { Bundle } from "../vault/bundle"
import { loadBundle } from "../vault/bundle"
import { RESERVED_FILES, type Changeset, type FileChange, type WikiPage } from "../vault/types"
import { applyChangeset, makeChangesetId } from "../vault/changesets"
import { appendLog, writeIndex } from "../vault/index-builder"

/**
 * Wiki-root ids of the three user-model pages (`profile.md`/`interests.md`/`feedback.md` —
 * see `src/lib/usermodel/pages.ts`). Never deletable via the wiki delete action: they're
 * app-seeded at onboarding and read by the Feed/Trending/Companion skills on every run.
 */
export const PROTECTED_PAGE_IDS = ["profile", "interests", "feedback"] as const

const RESERVED_BASENAMES = new Set<string>(RESERVED_FILES)
const PROTECTED_BASENAMES = new Set<string>(PROTECTED_PAGE_IDS.map((id) => `${id}.md`))

function stripLeadingSlashes(value: string): string {
  return value.replace(/^\/+/, "")
}

/**
 * Whether a wiki page may be deleted via `deletePage`. False for the app-maintained
 * reserved root files (`index.md`/`log.md`/`purpose.md`/`schema.md`, deterministically
 * rebuilt/appended by the app — never hand-edited or deleted) and the root user-model
 * pages (`profile`/`interests`/`feedback`, bare or directly under `wiki/`). Nested
 * pages in subdirectories (e.g. `wiki/concepts/feedback.md`, `wiki/concepts/index.md`)
 * are ordinary user content and remain deletable.
 */
export function isDeletablePage(page: WikiPage): boolean {
  const barePath = stripLeadingSlashes(page.path).replace(/^wiki\//, "")
  if (!barePath.includes("/") && (RESERVED_BASENAMES.has(barePath) || PROTECTED_BASENAMES.has(barePath))) {
    return false
  }

  const bareId = stripLeadingSlashes(page.id).replace(/^wiki\//, "")
  if (
    !bareId.includes("/") &&
    ((PROTECTED_PAGE_IDS as readonly string[]).includes(bareId) || RESERVED_BASENAMES.has(`${bareId}.md`))
  ) {
    return false
  }

  return true
}

/**
 * Count of distinct pages linking to `id` — dedupes multiple wikilinks from the same
 * source page down to one (a page linking to the same target three times is one backlink,
 * not three).
 */
export function backlinkCount(bundle: Bundle, id: string): number {
  const froms = new Set<string>()
  for (const link of bundle.links) {
    if (link.to === id) froms.add(link.from)
  }
  return froms.size
}

/**
 * Deletes a wiki page as an undoable one-change changeset: builds
 * `{skill: "delete", model: "none", changes: [{path, before: raw, after: null}]}` and
 * applies it — `applyChangeset` persists the changeset's own audit record at
 * `.scispark/changesets/<id>.json` as part of applying. That record makes the delete
 * revertable for free via the generic revert path / `undoIngest` (and it is listed by
 * `listIngests`), so recovery needs no new revert code. NOTE: as of SP3 there is no
 * user-facing UI that surfaces a one-click undo for a delete — `listIngests` has no
 * production renderer yet, and the review inbox shows only lint/generation items. A
 * deleted page is recoverable (the changeset is on disk) but only by invoking the revert
 * route directly; a general undo/History surface is SP6. Then rebuilds `index.md` over
 * the post-delete bundle and appends a `delete` log entry. Returns the changeset id.
 */
export async function deletePage(storage: VaultStorage, page: WikiPage): Promise<string> {
  if (!isDeletablePage(page)) {
    throw new Error(`page is not deletable: ${page.id}`)
  }

  const raw = await storage.read(page.path)
  if (raw === null) {
    throw new Error(`page not found (nothing to delete): ${page.path}`)
  }
  const change: FileChange = { path: page.path, before: raw, after: null }
  const changeset: Changeset = {
    id: makeChangesetId(),
    skill: "delete",
    model: "none",
    timestamp: new Date().toISOString(),
    changes: [change],
  }

  await applyChangeset(storage, changeset)
  await writeIndex(storage, await loadBundle(storage))
  await appendLog(storage, {
    date: new Date().toISOString().slice(0, 10),
    op: "delete",
    summary: page.id,
  })

  return changeset.id
}
