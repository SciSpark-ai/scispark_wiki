"use client"

import { Suspense, useCallback, useEffect, useRef, useState } from "react"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import { getOpenVault } from "@/lib/vault/get-vault"
import { isOnboarded, readUserModel } from "@/lib/usermodel/pages"
import { isValidFeedProjectId, loadFeed, type FeedResult } from "@/lib/skills/feed-cache"
import { loadRecommendationFeedback } from "@/lib/recommendation/client"
import { profileSection } from "@/lib/recommendation/contract"
import { splitTopics } from "@/lib/trending/fields"
import { listProjectsRemote } from "@/lib/projects/client"
import type { ProjectSummary } from "@/lib/projects/types"
import { paperKey } from "@/lib/papers/types"
import { loadBundle } from "@/lib/vault/bundle"
import { paperRecordFromFrontmatter } from "@/lib/papers/resolve"
import { useUserStore } from "@/stores/user-store"
import type { VaultStorage } from "@/lib/vault/storage"
import { RealFeedCard } from "@/components/feed/RealFeedCard"
import { FeedRefreshBar } from "@/components/feed/FeedRefreshBar"
import { FeedRunSummary } from "@/components/feed/FeedRunSummary"
import { COMPANION_CLEARANCE } from "@/components/layout/companion-clearance"
import { StickyPageTop } from "@/components/ui/StickyPageTop"

type PageState =
  | { status: "checking" }
  | { status: "not-onboarded" }
  | { status: "ready"; feed: FeedResult | null; loadedProjectId: string | null }
  | { status: "error"; message: string }

function getGreeting(): string {
  const h = new Date().getHours()
  if (h < 12) return "Good morning"
  if (h < 17) return "Good afternoon"
  return "Good evening"
}

function formatUpdatedAt(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

function countUserInterests(profile: string | null, interests: string | null): number {
  const topics = new Set([
    ...splitTopics(profileSection(interests, "Active topics").replace(/^\s*[-*]\s+/gm, "")),
    ...splitTopics(profileSection(profile, "Research fields")),
  ].map((topic) => topic.trim().toLowerCase()).filter(Boolean))
  return topics.size
}

function filterHiddenItems(feed: FeedResult | null, hiddenKeys: Set<string>): FeedResult | null {
  if (!feed) return null
  return { ...feed, items: feed.items.filter((item) => !hiddenKeys.has(paperKey(item.paper))) }
}

function HomePageContent() {
  const user = useUserStore((state) => state.user)
  const router = useRouter()
  const searchParams = useSearchParams()
  const rawProjectParam = searchParams.get("project")
  const urlProjectId = rawProjectParam && isValidFeedProjectId(rawProjectParam) ? rawProjectParam : null

  const [storage, setStorage] = useState<VaultStorage | null>(null)
  const [onboarded, setOnboarded] = useState(false)
  const [state, setState] = useState<PageState>({ status: "checking" })
  const [savedKeys, setSavedKeys] = useState<Set<string>>(new Set())
  const [hiddenKeys, setHiddenKeys] = useState<Set<string>>(new Set())
  const [feedbackWarning, setFeedbackWarning] = useState<string | null>(null)
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectsLoaded, setProjectsLoaded] = useState(false)
  const [interestCount, setInterestCount] = useState(0)
  const [trackHintDismissed, setTrackHintDismissed] = useState(false)

  const [lastUrlProject, setLastUrlProject] = useState<string | null>(urlProjectId)
  const [activeProjectId, setActiveProjectId] = useState<string | null>(urlProjectId)
  if (urlProjectId !== lastUrlProject) {
    setLastUrlProject(urlProjectId)
    setActiveProjectId(urlProjectId)
  }

  const activeProjectIdRef = useRef<string | null>(activeProjectId)
  useEffect(() => { activeProjectIdRef.current = activeProjectId }, [activeProjectId])
  const initialLoadedProjectRef = useRef<string | null | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    const requestedProjectId = activeProjectIdRef.current
    ;(async () => {
      try {
        const vault = await getOpenVault()
        if (cancelled) return
        setStorage(vault)
        if (!(await isOnboarded(vault))) {
          setState({ status: "not-onboarded" })
          return
        }
        const [rawFeed, bundle, feedback, userModel, loadedProjects] = await Promise.all([
          loadFeed(vault, requestedProjectId),
          loadBundle(vault),
          loadRecommendationFeedback().catch(() => ({ entries: [], warning: "Saved feedback could not be loaded." })),
          readUserModel(vault).catch(() => ({ profile: null, interests: null, feedback: null })),
          listProjectsRemote().catch(() => [] as ProjectSummary[]),
        ])
        if (cancelled) return
        const persistedSavedKeys = new Set(
          [...bundle.pages.values()]
            .filter((page) => page.frontmatter.type === "paper")
            .map((page) => paperKey(paperRecordFromFrontmatter(page.frontmatter))),
        )
        // Keep rated papers in the existing feed, including after a reload.
        const dismissed = new Set(
          feedback.entries.filter((entry) => entry.reason === "dismiss").map((entry) => entry.paperKey),
        )
        initialLoadedProjectRef.current = requestedProjectId
        setFeedbackWarning(feedback.warning)
        setSavedKeys(persistedSavedKeys)
        setHiddenKeys(dismissed)
        setInterestCount(countUserInterests(userModel.profile, userModel.interests))
        setProjects(loadedProjects)
        setProjectsLoaded(true)
        setOnboarded(true)
        setState({ status: "ready", feed: filterHiddenItems(rawFeed, dismissed), loadedProjectId: requestedProjectId })
      } catch (err) {
        if (!cancelled) setState({ status: "error", message: err instanceof Error ? err.message : String(err) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!storage || !onboarded) return
    if (initialLoadedProjectRef.current === activeProjectId) {
      initialLoadedProjectRef.current = undefined
      return
    }
    let cancelled = false
    const requestedProjectId = activeProjectId
    ;(async () => {
      try {
        const rawFeed = await loadFeed(storage, requestedProjectId)
        if (cancelled) return
        setState({ status: "ready", feed: filterHiddenItems(rawFeed, hiddenKeys), loadedProjectId: requestedProjectId })
      } catch (err) {
        if (!cancelled) setState({ status: "error", message: err instanceof Error ? err.message : String(err) })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [storage, onboarded, activeProjectId, hiddenKeys])

  const handleSelectTrack = useCallback(
    (nextProjectId: string | null) => {
      setActiveProjectId(nextProjectId)
      router.replace(nextProjectId ? `/?project=${encodeURIComponent(nextProjectId)}` : "/", { scroll: false })
    },
    [router],
  )

  const handleFeedUpdated = useCallback((feed: FeedResult) => {
    const targetProjectId = feed.projectId ?? null
    if (targetProjectId !== activeProjectIdRef.current) return
    setState({ status: "ready", feed, loadedProjectId: targetProjectId })
  }, [])

  const handleSave = useCallback((key: string) => {
    setSavedKeys((prev) => {
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [])

  const handleDismiss = useCallback(
    (key: string, notice?: string) => {
      if (!storage) return
      if (notice) setFeedbackWarning(notice)
      setState((prev) => {
        if (prev.status !== "ready" || !prev.feed) return prev
        const nextFeed: FeedResult = { ...prev.feed, items: prev.feed.items.filter((it) => paperKey(it.paper) !== key) }
        // The server has persisted undoable feedback. Keep the generated cache
        // intact so History Undo can reveal the paper again on reload.
        return { status: "ready", feed: nextFeed, loadedProjectId: prev.loadedProjectId }
      })
    },
    [storage],
  )

  const activeProject = activeProjectId ? projects.find((project) => project.id === activeProjectId) ?? null : null
  const trackLoaded = state.status === "ready" && state.loadedProjectId === activeProjectId
  const activeFeed = trackLoaded ? state.feed : null
  const showMultiTrackHint =
    state.status === "ready" && projectsLoaded && projects.length === 0 && interestCount >= 2 && !trackHintDismissed

  return (
    <div className={state.status === "not-onboarded"
      ? "flex min-h-full flex-col items-center justify-center px-5 py-16 text-center sm:px-8"
      : `p-7 ${COMPANION_CLEARANCE}`}>
      {state.status === "not-onboarded" ? <h1 className="font-heading text-[28px] text-espresso tracking-heading">{getGreeting()}{user?.name ? `, ${user.name}` : ""}</h1> : <StickyPageTop>
        <h1 className="font-heading text-[28px] text-espresso tracking-heading">{getGreeting()}{user?.name ? `, ${user.name}` : ""}</h1>
        {state.status === "ready" && storage && <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="text-[13px] text-muted-text tracking-body">
            {!trackLoaded
              ? "Loading track…"
              : activeFeed
                ? `Updated ${formatUpdatedAt(activeFeed.generatedAt)}`
                : activeProject
                  ? `No feed generated for ${activeProject.title} yet.`
                  : "No feed generated yet."}
          </div>
          {trackLoaded && (
            <FeedRefreshBar
              key={activeProjectId ?? "all"}
              storage={storage}
              onUpdated={handleFeedUpdated}
              feedGeneratedAt={activeFeed?.generatedAt}
              projectId={activeProjectId}
            />
          )}
        </div>}
        {state.status === "ready" && projects.length > 0 && (
          <nav aria-label="Research tracks" className="mt-3 flex flex-wrap items-center gap-2 border-t border-border-warm/60 pt-3">
            <button
              type="button"
              aria-pressed={activeProjectId === null}
              onClick={() => handleSelectTrack(null)}
              className={`rounded-pill px-3 py-1 text-[12px] font-medium transition-colors ${
                activeProjectId === null
                  ? "bg-orange text-on-accent"
                  : "border border-border-warm bg-light-surface text-espresso hover:border-orange/50"
              }`}
            >
              All
            </button>
            {projects.map((project) => {
              const active = activeProjectId === project.id
              return (
                <button
                  key={project.id}
                  type="button"
                  aria-pressed={active}
                  title={project.title}
                  onClick={() => handleSelectTrack(project.id)}
                  className={`max-w-[220px] truncate rounded-pill px-3 py-1 text-[12px] font-medium transition-colors ${
                    active
                      ? "bg-orange text-on-accent"
                      : "border border-border-warm bg-light-surface text-espresso hover:border-orange/50"
                  }`}
                >
                  {project.title}
                </button>
              )
            })}
            <Link
              href="/projects"
              className="ml-auto text-[12px] text-muted-text underline-offset-4 hover:text-espresso hover:underline"
            >
              + Manage tracks
            </Link>
          </nav>
        )}
      </StickyPageTop>}

      {state.status === "checking" && <p className="mt-6 text-[14px] text-muted-text">Loading…</p>}

      {state.status === "error" && <p role="alert" className="mt-6 text-[13px] text-accent-ink">Error: {state.message}</p>}

      {state.status === "not-onboarded" && (
        <div className="mt-6 w-full max-w-lg rounded-card border border-border-warm bg-light-surface px-5 py-6 sm:px-8 sm:py-8">
          <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">
            Set up your research profile to get a personalized feed
          </h2>
          <p className="mt-2 text-[13px] text-muted-text tracking-body">
            A short conversational setup tells SciSpark what you work on, so your feed can be tailored to you from
            the first refresh.
          </p>
          <Link
            href="/setup"
            className="mt-4 inline-block text-[13px] text-on-accent bg-orange hover:bg-orange/90 rounded-pill px-4 py-1.5 font-medium"
          >
            Set up my profile →
          </Link>
        </div>
      )}

      {state.status === "ready" && storage && (
        <>
          {showMultiTrackHint && (
            <div className="mt-4 flex items-center justify-between gap-3 rounded-card border border-border-warm/80 bg-light-surface px-4 py-2.5 text-[12px] text-muted-text">
              <Link href="/projects" className="text-espresso underline-offset-4 hover:text-accent-ink hover:underline">
                Tracking multiple directions? Create a Project to keep feeds and graphs separate →
              </Link>
              <button
                type="button"
                aria-label="Dismiss tip"
                onClick={() => setTrackHintDismissed(true)}
                className="shrink-0 text-muted-text hover:text-espresso"
              >
                ×
              </button>
            </div>
          )}
          {feedbackWarning && <p role="status" className="mt-4 text-[13px] text-muted-text">{feedbackWarning}</p>}
          {activeFeed?.recommendation && <FeedRunSummary run={activeFeed.recommendation} generatedAt={activeFeed.generatedAt} />}
          {activeFeed?.recommendation && <p className="mt-2 text-[13px] text-muted-text">
            {activeFeed.items.length} papers shown · {activeFeed.items.filter(item => item.ranking?.dateStatus === "recent").length} recent · {activeFeed.items.filter(item => item.ranking?.dateStatus === "older").length} older
            {activeFeed.items.some(item => item.ranking?.dateStatus === "unknown") && ` · ${activeFeed.items.filter(item => item.ranking?.dateStatus === "unknown").length} with unknown dates`}
          </p>}

          {!trackLoaded ? (
            <p className="mt-6 text-[14px] text-muted-text">Loading track…</p>
          ) : !activeFeed || activeFeed.items.length === 0 ? (
            <div className="mt-8 border border-border-warm rounded-card px-5 py-6 bg-light-surface max-w-lg">
              <h2 className="font-heading text-[18px] text-espresso tracking-heading-card">
                {activeProject ? `No feed papers for ${activeProject.title} yet` : "Your feed is empty"}
              </h2>
              <p className="mt-2 text-[13px] text-muted-text tracking-body">
                {activeProject
                  ? "Refresh to have the agent search for papers focused on this research track."
                  : "Refresh to have the agent search for papers matching your profile and interests."}
              </p>
            </div>
          ) : (
            <div className="mt-6 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
              {activeFeed.items.map((item, index) => (
                <div key={paperKey(item.paper)} className="contents">
                {item.ranking && (index === 0 || activeFeed.items[index - 1].ranking?.dateStatus !== item.ranking.dateStatus) && <h2 className="col-span-full mt-2 font-heading text-[20px] text-espresso">{item.ranking.dateStatus === "recent" ? "Recent papers" : item.ranking.dateStatus === "older" ? "Older papers you may have missed" : "Papers with unknown publication dates"}</h2>}
                <RealFeedCard
                  key={paperKey(item.paper)}
                  item={item}
                  storage={storage}
                  saved={savedKeys.has(paperKey(item.paper))}
                  onSave={handleSave}
                  onDismiss={handleDismiss}
                />
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

export default function HomePage() {
  return (
    <Suspense fallback={<div className="p-7"><p className="mt-6 text-[14px] text-muted-text">Loading…</p></div>}>
      <HomePageContent />
    </Suspense>
  )
}
