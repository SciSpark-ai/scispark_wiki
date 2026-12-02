// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const api = vi.hoisted(() => ({ list: vi.fn(), metadata: vi.fn(), mutate: vi.fn(), profile: vi.fn(), discovery: vi.fn(), preview: vi.fn(), details: vi.fn(), binding: vi.fn(), confirm: vi.fn() }))
vi.mock('@/lib/extensions/client', () => ({ confirmToolImportRemote: api.confirm, listToolsRemote: api.list, checkToolMetadataRemote: api.metadata, updateToolVersionRemote: api.mutate, updateToolsProfileRemote: api.profile, discoverAgentSkillsRemote: api.discovery, previewToolImportRemote: api.preview, getToolDetailsRemote: api.details, updateToolBindingRemote: api.binding, toolHref: () => '/chat?tool=fixture' }))
vi.mock('@/lib/llm/settings-client', () => ({ loadRedactedSettings: async () => ({ tierModels: { strong: { provider: "openai", model: "gpt-5.4-mini" }, fast: { provider: "openai", model: "gpt-5.4-mini" } }, keys: { openai: { present: true } } }) }))
import { ToolsLibrary } from '../ToolsLibrary'
const ref = { packageId: 'scispark.builtin', skillId: 'trending', version: '1', digest: 'a'.repeat(64) }
const fixture = { tools: [{ ref, name: 'Trending', description: 'Discover field trends.', kind: 'native', enabled: false, installed: false, pinned: false, capabilities: [], readiness: { status: 'ready', reasons: [] } }], discoveryDismissed: false, catalog: [] }
let root: Root, node: HTMLDivElement
beforeEach(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true; sessionStorage.clear(); vi.clearAllMocks(); api.list.mockResolvedValue(fixture); api.metadata.mockImplementation(() => new Promise(() => {})); api.mutate.mockResolvedValue({ updated: true }); api.details.mockResolvedValue({ versions: [], update: null, pendingUpdate: null }); api.profile.mockResolvedValue({ updated: true }); node = document.createElement('div'); document.body.append(node); root = createRoot(node) })
afterEach(async () => { await act(async () => root.unmount()); node.remove() })
async function render() { await act(async () => root.render(<ToolsLibrary />)) }
async function click(text: string) { const b = [...node.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === text); expect(b).toBeTruthy(); await act(async () => b!.click()) }
describe('Tools library', () => {
  it('keeps optional and imported choices in Add tools instead of a separate view', async () => { await render(); expect(node.textContent).toContain('No tools installed'); expect(node.textContent).not.toContain('Available'); await click('Add tools'); expect(node.textContent).toContain('SciSpark tools'); expect(node.textContent).toContain('Trending'); expect(node.textContent).toContain('Installed agents'); expect(node.textContent).toContain('OpenCite'); await click('Add tool'); expect(api.mutate).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action: 'enable', enabled: true })); })
  it('groups installed tools in research-pipeline order', async () => {
    api.list.mockResolvedValue({ ...fixture, tools: [
      { ...fixture.tools[0], installed: true, enabled: true, capabilities: ['field-trends'] },
      { ...fixture.tools[0], ref: { ...ref, packageId: 'import.review', digest: 'b'.repeat(64) }, name: 'Citation audit', description: 'Verify references before submission.', installed: true, enabled: true },
      { ...fixture.tools[0], ref: { ...ref, packageId: 'import.write', digest: 'c'.repeat(64) }, name: 'Paper writing', description: 'Draft a manuscript.', installed: true, enabled: true },
    ] })
    await render()
    expect([...node.querySelectorAll('section > div > h2')].map(heading => heading.textContent)).toEqual(['Find papers', 'Write papers', 'Review & revise'])
  })
  it('jumps smoothly from the category navigator to a research stage', async () => {
    api.list.mockResolvedValue({ ...fixture, tools: [
      { ...fixture.tools[0], installed: true, enabled: true, capabilities: ['field-trends'] },
      { ...fixture.tools[0], ref: { ...ref, packageId: 'import.write', digest: 'c'.repeat(64) }, name: 'Paper writing', description: 'Draft a manuscript.', installed: true, enabled: true },
    ] })
    const scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView })
    await render()
    const navigator = node.querySelector<HTMLElement>('nav[aria-label="Jump to research stage"]')!
    expect([...navigator.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Find papers', 'Write papers'])
    await act(async () => navigator.querySelectorAll('button')[1].click())
    expect(scrollIntoView).toHaveBeenCalledOnce()
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
    expect(scrollIntoView.mock.instances[0]).toBe(document.getElementById('tool-stage-write'))
  })
  it('finds standard Codex skills from Add tools without asking for a path and requires permission before discovery', async () => { await render(); await click('Add tools'); await click('Installed agents'); expect(api.discovery).not.toHaveBeenCalled(); expect(node.textContent).toContain('Codex installed skills'); expect(node.textContent).toContain('skills and plugins Codex already uses'); expect(node.textContent).not.toContain('Folder path'); expect(node.textContent).toContain('Allow SciSpark'); })
  it('keeps usable tools visible when metadata fails', async () => { api.metadata.mockRejectedValue(new Error('Unavailable')); api.list.mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], enabled: true, installed: true, pinned: true }] }); await render(); expect(node.textContent).toContain('Trending'); expect(node.querySelector('a[href="/chat?tool=fixture"]')).toBeTruthy(); })
})

async function enter(input: HTMLInputElement, value: string) { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true })) }) }
it('discovers standard Codex skill locations only after consent', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  api.discovery.mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }, { agent: 'codex', layout: 'skills', path: '/Users/researcher/.agents/skills' }, { agent: 'codex', layout: 'plugin-cache', path: '/Users/researcher/.codex/plugins/cache' }], createdAt: 1, expiresAt: 9999999999999, revoked: false }).mockResolvedValueOnce([])
  await render(); await click('Add tools'); await click('Installed agents')
  expect(api.discovery).not.toHaveBeenCalled()
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills')
  expect(api.discovery.mock.calls.map(c => c[0].action)).toEqual(['grant', 'discover'])
  expect(api.discovery.mock.calls[0][0].roots).toEqual([{ agent: 'codex', preset: 'installed-skills' }])
})
it('shows live discovery progress and makes a large installed collection searchable', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  let finishDiscovery!: (value: unknown[]) => void
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }], createdAt: 1, expiresAt: 9999999999999, revoked: false })
    .mockImplementationOnce(() => new Promise(resolve => { finishDiscovery = resolve }))
  await render(); await click('Add tools'); await click('Installed agents')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills')
  expect(node.textContent).toContain('Searching your Codex skills')
  const candidates = [
    { id: '22222222-2222-4222-8222-222222222222', name: 'Literature map', description: 'Map research papers and citations.', identity: 'b'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } },
    { id: '33333333-3333-4333-8333-333333333333', name: 'Release helper', description: 'Prepare a software release.', identity: 'c'.repeat(64), researchScore: 0, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } },
  ]
  await act(async () => finishDiscovery(candidates))
  expect(node.textContent).toContain('1 research skill')
  expect(node.textContent).toContain('2 installed skills scanned')
  expect(node.textContent).toContain('Literature map')
  expect([...node.querySelectorAll('button')].some(button => button.textContent === 'Add to SciSpark')).toBe(true)
  expect(node.textContent).not.toContain('Release helper')
  const search = node.querySelector<HTMLInputElement>('input[placeholder="Search all installed skills"]')!
  await enter(search, 'release')
  expect(node.textContent).toContain('Release helper')
  expect(node.textContent).not.toContain('Literature map')
})
it('reopens the consented discovery session after the dialog is closed', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  const candidate = { id: '22222222-2222-4222-8222-222222222222', name: 'Literature map', description: 'Map research papers and citations.', identity: 'b'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } }
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }], createdAt: Date.now(), expiresAt: Date.now() + 60_000, revoked: false })
    .mockResolvedValueOnce([candidate])
    .mockResolvedValueOnce([candidate])
  await render(); await click('Add tools'); await click('Installed agents')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills'); expect(node.textContent).toContain('Literature map')
  await click('Close'); await click('Add tools'); await click('Installed agents')
  await act(async () => {})
  expect(node.textContent).toContain('Literature map')
  expect(api.discovery.mock.calls.map(call => call[0].action)).toEqual(['grant', 'discover', 'discover'])
  expect(api.discovery.mock.calls[2][0].operationId).toBe(api.discovery.mock.calls[1][0].operationId)
})
it('returns to the discovered skills after adding one so another can be selected', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  const literatureId = '22222222-2222-4222-8222-222222222222'
  const candidates = [
    { id: literatureId, name: 'Literature map', description: 'Map research papers and citations.', identity: 'b'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } },
    { id: '33333333-3333-4333-8333-333333333333', name: 'Citation audit', description: 'Verify references.', identity: 'c'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } },
  ]
  const tool = { packageId: 'fixture.skills', skillId: 'literature-map', version: '1.0.0', digest: 'd'.repeat(64) }
  const proposal = { skillId: tool.skillId, name: 'Literature map', description: 'Map research papers and citations.', kind: 'instructions', entrypoint: 'SKILL.md', capabilities: [], resources: [], dependencies: [], dependencySlots: [], connections: [], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], setup: { commands: [], runtimes: [], unsupported: [] } }
  const preview = { schemaVersion: 1, id: '44444444-4444-4444-8444-444444444444', stageId: '55555555-5555-4555-8555-555555555555', tools: [{ manifest: { ref: tool, name: proposal.name, description: proposal.description, capabilities: [], kind: 'instructions', entrypoint: 'SKILL.md', dependencies: [], resources: [], connections: [], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], provenance: { source: 'agent', locator: 'codex-skill', revision: '1' } }, proposal, inferred: false, reviewed: true, hostUnsupported: [], compatibility: { status: 'ready', reasons: [] }, requirements: { commands: [], runtimes: [], unsupported: [] }, files: [] }], recognizedMetadata: [], warnings: [] }
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }], createdAt: Date.now(), expiresAt: Date.now() + 60_000, revoked: false })
    .mockResolvedValueOnce(candidates)
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce([{ ...candidates[0], installed: true }, candidates[1]])
  api.confirm.mockResolvedValue({ preview, tools: [{ tool, readiness: { status: 'ready', reasons: [] }, connectionRequirements: [] }] })
  await render(); await click('Add tools'); await click('Installed agents')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills'); await click('Add to SciSpark')
  await act(async () => [...node.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].at(-1)!.click())
  await click('Add to SciSpark')
  await act(async () => {})
  expect(node.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('Add tools')
  expect(node.textContent).toContain('Literature map added to Tools')
  expect(node.textContent).toContain('Citation audit')
  expect([...node.querySelectorAll('button')].filter(button => button.textContent === 'Add to SciSpark')).toHaveLength(1)
  expect([...node.querySelectorAll('button')].some(button => button.textContent === 'Added')).toBe(true)
  await click('Close'); await click('Add tools'); await click('Installed agents'); await act(async () => {})
  expect([...node.querySelectorAll('button')].filter(button => button.textContent === 'Add to SciSpark')).toHaveLength(1)
  expect([...node.querySelectorAll('button')].some(button => button.textContent === 'Added')).toBe(true)
})
it('keeps an explicit folder available as an advanced choice', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  api.discovery.mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/disposable/skills' }], createdAt: 1, expiresAt: 9999999999999, revoked: false }).mockResolvedValueOnce([])
  await render(); await click('Add tools'); await click('Installed agents')
  await click('Choose another folder')
  await enter([...node.querySelectorAll<HTMLInputElement>('input')].find(input => input.getAttribute('type') !== 'checkbox')!, '/disposable/skills')
  expect(api.discovery).not.toHaveBeenCalled()
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills')
  expect(api.discovery.mock.calls.map(c => c[0].action)).toEqual(['grant', 'discover'])
  expect(api.discovery.mock.calls[0][0].roots).toEqual([{ agent: 'codex', layout: 'skills', path: '/disposable/skills' }])
})
it('previews GitHub and explicit local folders only on selection', async () => {
  api.preview.mockRejectedValue(new Error('Fixture unavailable'))
  await render(); await click('Add tools'); await click('GitHub')
  expect(api.preview).not.toHaveBeenCalled()
  await enter(node.querySelector('input')!, 'https://github.com/fixture/research')
  await click('Preview import')
  expect(api.preview).toHaveBeenLastCalledWith({ source: { kind: 'github', url: 'https://github.com/fixture/research' } })
  await click('Close'); await click('Add tools'); await click('Local files or folder')
  await enter(node.querySelector('input')!, '/disposable/package')
  await click('Preview selected folder')
  expect(api.preview).toHaveBeenLastCalledWith({ source: { kind: 'local-folder', path: '/disposable/package' } })
})
it('pins only an enabled profile binding and preserves keyboard return focus', async () => {
  api.list.mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], installed: true, enabled: true }] })
  await render(); await click('Pin to sidebar')
  expect(api.profile).toHaveBeenCalledWith(expect.objectContaining({ action: 'pin', pinned: true, key: JSON.stringify([ref.packageId, ref.skillId]) }))
  const add = [...node.querySelectorAll('button')].find(b => b.textContent === 'Add tools')!; add.focus(); await click('Add tools')
  expect(document.activeElement?.getAttribute('role')).toBe('dialog')
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.activeElement).toBe(add)
})
it('shows affected tasks and keeps cancellation pending until durable completion', async () => {
  api.list.mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], installed: true, enabled: true }] })
  const runId = '22222222-2222-4222-8222-222222222222'
  api.mutate.mockResolvedValueOnce({ status: 'decision-required', runIds: [runId] }).mockResolvedValueOnce({ status: 'cancellation-pending', runIds: [runId] })
  await render(); await click('Manage'); await click('Disable tool')
  expect(node.textContent).toContain('Let tasks finish'); expect(node.querySelector(`a[href="/tools/runs/${runId}"]`)).toBeTruthy()
  await click('Cancel tasks'); expect(node.textContent).toContain('Cancellation must be acknowledged')
  expect(api.mutate.mock.calls[1][1]).toMatchObject({ activeRunDisposition: 'cancel', operationId: api.mutate.mock.calls[0][1].operationId })
})
it('reopens an exact saved update without source checking and requires explicit apply', async () => {
  api.list.mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], kind: 'instructions', installed: true, enabled: true }] })
  const previewId = '33333333-3333-4333-8333-333333333333'
  api.details.mockResolvedValue({ versions: [], update: null, pendingUpdate: { consent: 'not-required', preview: { id: previewId, kind: 'staged', changedResources: ['SKILL.md'], dependencies: [], addedCapabilities: ['read'], addedConnections: [] } } })
  await render(); await click('Manage'); expect(node.textContent).toContain('Changed resources: SKILL.md')
  expect(api.mutate).not.toHaveBeenCalled(); await click('Apply reviewed update')
  expect(api.mutate).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action: 'apply-update', previewId }))
})
it('exposes uncertain setup acknowledgement without resetting it on reopen', async () => {
  api.list.mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], kind: 'command', installed: true, enabled: true, setup: { tool: ref, setupId: '44444444-4444-4444-8444-444444444444', state: 'needs-reconciliation', reason: 'Uncertain setup; previous usage remains charged.' } }] })
  await render(); await click('Manage'); expect(api.mutate).not.toHaveBeenCalled()
  expect([...node.querySelectorAll('button')].find(b => b.textContent === 'Prepare environment')!.disabled).toBe(true)
  await click('Acknowledge and discard staging')
  expect(api.mutate).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action: 'acknowledge-and-discard-setup', tool: ref }))
})

it('hands blocked supporting setup from import to root Manage with an explicit connection target', async () => {
  const rootRef = { ...ref, packageId: 'fixture.root' }, helper = { ...ref, packageId: 'fixture.helper', digest: 'b'.repeat(64) }
  const observation = { readiness: { status: 'needs-setup', reasons: ['Review required setup in Manage.'] }, blockedTool: { tool: helper, name: 'Literature helper' }, connectionRequirements: [{ tool: helper, name: 'Literature helper', service: 'semantic-scholar' }] }
  const preview = { id: 'preview', warnings: [], tools: [{ manifest: { ref: rootRef, name: 'Research root', description: 'Compare supplied sources.' }, proposal: { capabilities: [], connections: [], dependencies: [helper] }, compatibility: { status: 'needs-review', reasons: [] } }] }
  api.preview.mockResolvedValue(preview)
  api.confirm.mockResolvedValue({ preview, tools: [{ tool: rootRef, ...observation }] })
  api.list.mockResolvedValueOnce(fixture).mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], ref: rootRef, name: 'Research root', kind: 'instructions', installed: true, enabled: true, ...observation }] })
  await render(); await click('Add tools'); await click('Local files or folder')
  await enter(node.querySelector('input')!, '/disposable/package'); await click('Preview selected folder')
  await act(async () => [...node.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].at(-1)!.click())
  await click('Add to SciSpark')
  const dialog = node.querySelector('[role=dialog]')!
  expect(dialog.textContent).toContain('Needs setup'); expect(dialog.textContent).toContain('Supporting tool needing setupLiterature helper')
  expect(dialog.textContent).not.toContain('Ready:'); expect(dialog.textContent).not.toContain('Prepare environment')
  await click('Manage setup')
  expect(node.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('Research root')
  expect(document.activeElement?.getAttribute('role')).toBe('dialog')
  await click('Connect Semantic Scholar for Literature helper')
  expect(api.mutate).toHaveBeenCalledWith(JSON.stringify([rootRef.packageId, rootRef.skillId]), expect.objectContaining({ action: 'bind-connection', target: helper, service: 'semantic-scholar' }))
  expect(api.confirm).toHaveBeenCalledTimes(1)
})

it('offers literature review explicitly and an actionable OpenCite prerequisite', async () => {
  api.preview.mockRejectedValue(new Error('Import the pinned OpenCite supporting tool first.'))
  await render(); await click('Add tools'); await click('Literature review')
  expect(api.preview).not.toHaveBeenCalled()
  await click('Preview literature review')
  expect(api.preview).toHaveBeenCalledWith({ catalogId: 'literature-review' })
  expect(node.textContent).toContain('pinned OpenCite')
  await click('Review OpenCite'); await click('Preview OpenCite')
  expect(api.preview).toHaveBeenLastCalledWith({ catalogId: 'opencite' })
})

it('provides Back navigation from sub-flows and previews so users are never trapped', async () => {
  const tool = { packageId: 'fixture.github', skillId: 'gh-skill', version: '1.0.0', digest: 'e'.repeat(64) }
  const proposal = { skillId: tool.skillId, name: 'GitHub skill', description: 'Imported from GitHub.', kind: 'instructions', entrypoint: 'SKILL.md', capabilities: [], resources: [], dependencies: [], dependencySlots: [], connections: [], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], setup: { commands: [], runtimes: [], unsupported: [] } }
  const preview = { schemaVersion: 1, id: '44444444-4444-4444-8444-444444444444', stageId: '55555555-5555-4555-8555-555555555555', tools: [{ manifest: { ref: tool, name: proposal.name, description: proposal.description, capabilities: [], kind: 'instructions', entrypoint: 'SKILL.md', dependencies: [], resources: [], connections: [], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], provenance: { source: 'github', locator: 'https://github.com/fixture/research', revision: 'main' } }, proposal, inferred: false, reviewed: true, hostUnsupported: [], compatibility: { status: 'ready', reasons: [] }, requirements: { commands: [], runtimes: [], unsupported: [] }, files: [] }], recognizedMetadata: [], warnings: [] }
  api.preview.mockResolvedValue(preview)
  await render(); await click('Add tools')
  expect([...node.querySelectorAll('button')].some(b => b.textContent === 'Back')).toBe(false)

  await click('GitHub')
  await enter(node.querySelector('input')!, 'https://github.com/fixture/research')
  await click('Preview import')
  expect(node.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('Add GitHub skill')
  await click('Back')
  expect(node.querySelector('[role=dialog]')?.getAttribute('aria-label')).toBe('Add tools')
  expect(node.querySelector<HTMLInputElement>('input')?.value).toBe('https://github.com/fixture/research')
  await click('Back')
  expect(node.textContent).toContain('Import from')

  await click('Literature review')
  await click('Review OpenCite')
  expect(node.textContent).toContain('bundled OpenCite adapter')
  await click('Back')
  expect(node.textContent).toContain('Review literature across two strands')
  await click('Back')
  expect(node.textContent).toContain('Import from')
})

it('shows accurate searching copy for Claude Code and custom folders instead of Codex', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  let finishClaude!: (value: unknown[]) => void
  let finishCustom!: (value: unknown[]) => void
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'claude', layout: 'skills', path: '/disposable/claude' }], createdAt: 1, expiresAt: 9999999999999, revoked: false })
    .mockImplementationOnce(() => new Promise(resolve => { finishClaude = resolve }))
    .mockResolvedValueOnce({ updated: true })
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'custom', layout: 'skills', path: '/disposable/custom' }], createdAt: 1, expiresAt: 9999999999999, revoked: false })
    .mockImplementationOnce(() => new Promise(resolve => { finishCustom = resolve }))
  await render(); await click('Add tools'); await click('Installed agents')
  const agentSelect = node.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(agentSelect, 'claude')
    agentSelect.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await enter([...node.querySelectorAll<HTMLInputElement>('input')].find(input => input.getAttribute('type') !== 'checkbox')!, '/disposable/claude')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills')
  expect(node.textContent).toContain('Searching your Claude Code folder')
  expect(node.textContent).not.toContain('Searching your Codex skills')
  await act(async () => finishClaude([]))
  await click('Stop skill access')

  const selectAgain = node.querySelector<HTMLSelectElement>('select')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(selectAgain, 'custom')
    selectAgain.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await enter([...node.querySelectorAll<HTMLInputElement>('input')].find(input => input.getAttribute('type') !== 'checkbox')!, '/disposable/custom')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills')
  expect(node.textContent).toContain('Searching the selected folder')
  expect(node.textContent).not.toContain('Searching your Codex skills')
  await act(async () => finishCustom([]))
})

it('shows post-import setup guidance for agent skills that need setup and lets users manage or go back', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  const candidateId = '22222222-2222-4222-8222-222222222222'
  const candidates = [
    { id: candidateId, name: 'Evidence synth', description: 'Synthesize papers with Semantic Scholar.', identity: 'b'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'needs-setup', reasons: ['Connect Semantic Scholar.'] } },
    { id: '33333333-3333-4333-8333-333333333333', name: 'Citation audit', description: 'Verify references.', identity: 'c'.repeat(64), researchScore: 30, origins: [{ rootIndex: 0, agent: 'codex', label: 'skills' }], compatibility: { status: 'ready', reasons: [] } },
  ]
  const tool = { packageId: 'fixture.agent', skillId: 'evidence-synth', version: '1.0.0', digest: 'd'.repeat(64) }
  const proposal = { skillId: tool.skillId, name: 'Evidence synth', description: 'Synthesize papers with Semantic Scholar.', kind: 'instructions', entrypoint: 'SKILL.md', capabilities: [], resources: [], dependencies: [], dependencySlots: [], connections: ['semantic-scholar'], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], setup: { commands: [], runtimes: [], unsupported: [] } }
  const preview = { schemaVersion: 1, id: '44444444-4444-4444-8444-444444444444', stageId: '55555555-5555-4555-8555-555555555555', tools: [{ manifest: { ref: tool, name: proposal.name, description: proposal.description, capabilities: [], kind: 'instructions', entrypoint: 'SKILL.md', dependencies: [], resources: [], connections: ['semantic-scholar'], engines: ['codex'], inputSchema: { type: 'object' }, outputKinds: ['markdown'], provenance: { source: 'agent', locator: 'codex-skill', revision: '1' } }, proposal, inferred: false, reviewed: true, hostUnsupported: [], compatibility: { status: 'needs-setup', reasons: ['Connect Semantic Scholar.'] }, requirements: { commands: [], runtimes: [], unsupported: [] }, files: [] }], recognizedMetadata: [], warnings: [] }
  const observation = { readiness: { status: 'needs-setup' as const, reasons: ['Connect Semantic Scholar in Manage.'] }, blockedTool: { tool, name: 'Evidence synth' }, connectionRequirements: [{ tool, name: 'Evidence synth', service: 'semantic-scholar' as const }] }
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }], createdAt: Date.now(), expiresAt: Date.now() + 60_000, revoked: false })
    .mockResolvedValueOnce(candidates)
    .mockResolvedValueOnce(preview)
  api.confirm.mockResolvedValue({ preview, tools: [{ tool, ...observation }] })
  api.list
    .mockResolvedValueOnce(fixture)
    .mockResolvedValue({ ...fixture, tools: [{ ...fixture.tools[0], ref: tool, name: 'Evidence synth', kind: 'instructions', installed: true, enabled: true, ...observation }] })

  await render(); await click('Add tools'); await click('Installed agents')
  await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Discover skills'); await click('Add to SciSpark')
  await act(async () => [...node.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].at(-1)!.click())
  await click('Add to SciSpark')

  expect(node.textContent).toContain('Needs setup: Connect Semantic Scholar in Manage.')
  expect(node.textContent).toContain('Continue in Manage to connect services or review environment setup.')
  expect([...node.querySelectorAll('button')].some(b => b.textContent === 'Manage setup')).toBe(true)
  expect([...node.querySelectorAll('button')].some(b => b.textContent === 'Back to discovered skills')).toBe(true)

  await click('Back to discovered skills')
  expect(node.textContent).toContain('Citation audit')
  expect([...node.querySelectorAll('button')].some(b => b.textContent === 'Added')).toBe(true)
})

it('handles restricted sessionStorage without throwing during agent discovery', async () => {
  const grantId = '11111111-1111-4111-8111-111111111111'
  api.discovery
    .mockResolvedValueOnce({ id: grantId, roots: [{ agent: 'codex', layout: 'skills', path: '/Users/researcher/.codex/skills' }], createdAt: 1, expiresAt: 9999999999999, revoked: false })
    .mockResolvedValueOnce([])
  const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError') })
  const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError') })
  const removeSpy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new DOMException('Denied', 'SecurityError') })
  try {
    await render(); await click('Add tools'); await click('Installed agents')
    await act(async () => node.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
    await click('Discover skills')
    expect(node.textContent).toContain('No skills found in this location.')
  } finally {
    getSpy.mockRestore(); setSpy.mockRestore(); removeSpy.mockRestore()
  }
})

it('sets scroll-mt-36 on stage sections and jump targets to clear StickyPageTop', async () => {
  api.list.mockResolvedValue({ ...fixture, tools: [
    { ...fixture.tools[0], installed: true, enabled: true, capabilities: ['field-trends'] },
    { ...fixture.tools[0], ref: { ...ref, packageId: 'import.write', digest: 'c'.repeat(64) }, name: 'Paper writing', description: 'Draft a manuscript.', installed: true, enabled: true },
  ] })
  await render()
  const sections = [...node.querySelectorAll('section[aria-labelledby^="tool-stage-"]')]
  expect(sections).toHaveLength(2)
  for (const section of sections) {
    expect(section.className).toContain('scroll-mt-36')
    expect(section.className).not.toContain('scroll-mt-6')
    const heading = section.querySelector('h2')!
    expect(heading.className).toContain('scroll-mt-36')
  }
})

it('preserves unsaved ToolSettings model edits on refresh and avoids redundant double refresh', async () => {
  const makeList = () => ({
    ...fixture,
    tools: [{
      ...fixture.tools[0],
      installed: true,
      enabled: true,
      override: {
        toolKey: JSON.stringify([ref.packageId, ref.skillId]),
        tierModels: {
          fast: { provider: 'openai', model: 'gpt-5.4-mini' },
          strong: { provider: 'openai', model: 'gpt-5.4' },
        },
      },
    }],
  })
  api.list.mockImplementation(async () => makeList())
  api.binding.mockResolvedValue({ updated: true })

  await render()
  await click('Manage')
  expect(api.details).toHaveBeenCalledTimes(1)
  expect(api.list).toHaveBeenCalledTimes(1)

  const fastInput = [...node.querySelectorAll<HTMLInputElement>('input')].find(input => input.value === 'gpt-5.4-mini')!
  expect(fastInput).toBeTruthy()
  await enter(fastInput, 'gpt-5.4-unsaved')
  expect(fastInput.value).toBe('gpt-5.4-unsaved')

  // Trigger a refresh via Save allowances; listToolsRemote returns a fresh override object.
  await click('Save allowances')
  expect(api.binding).toHaveBeenCalledTimes(1)
  // Exactly one refresh() per action (initial mount + 1 refresh = 2), never doubled.
  expect(api.details).toHaveBeenCalledTimes(2)
  expect(api.list).toHaveBeenCalledTimes(2)
  // Unsaved model edit must still be preserved after refresh!
  const fastAfterRefresh = [...node.querySelectorAll<HTMLInputElement>('input')].find(input => input.value === 'gpt-5.4-unsaved')
  expect(fastAfterRefresh).toBeTruthy()

  // Mutate action also triggers exactly one refresh (not double).
  await click('Disable tool')
  expect(api.details).toHaveBeenCalledTimes(3)
  expect(api.list).toHaveBeenCalledTimes(3)
  expect([...node.querySelectorAll<HTMLInputElement>('input')].some(input => input.value === 'gpt-5.4-unsaved')).toBe(true)
})
