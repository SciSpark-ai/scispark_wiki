"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Home,
  BookOpen,
  Network,
  FolderOpen,
  Wrench,
  MessageSquarePlus,
  Clock,
  PanelLeftClose,
  X,
  type LucideIcon,
} from "lucide-react";
import { useUserStore } from "@/stores/user-store";
import { useUIStore } from "@/stores/ui-store";
import { getOpenVault } from "@/lib/vault/get-vault";
import { reviewCount } from "@/lib/wiki/review-queue";
import { listSessions } from "@/lib/chat/session";
import type { ChatSession } from "@/lib/chat/session";
import { Chip } from "@/components/ui/Chip";
import { ThemeToggle } from "./ThemeToggle";
import { BrandLogo } from "@/components/brand/BrandLogo";
import { listToolsRemote, toolHref } from "@/lib/extensions/client";
import { toolKey } from "@/lib/extensions/contracts";
import type { LibraryTool } from "@/lib/extensions/ui-contract";
import { logoutLocalProfile } from "@/lib/local-profile-client";

/** A nav aid, not a second inbox — just enough recent conversations to jump
 * back into one, no badges/counts. */
const RECENT_CHATS_LIMIT = 5;

function UserAvatar() {
  const user = useUserStore((s) => s.user);
  const initial = user?.name?.charAt(0).toUpperCase() ?? "U";
  return (
    <div className="w-9 h-9 rounded-full bg-orange text-on-accent flex items-center justify-center text-[14px] font-medium flex-shrink-0 overflow-hidden">
      {user?.avatar ? (
        // The image is a validated local data URL loaded from the user's vault.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={user.avatar} alt="" className="h-full w-full object-cover" />
      ) : initial}
    </div>
  );
}

interface NavItem {
  key: string;
  label: string;
  href: string;
  icon: LucideIcon;
}

interface NavGroup {
  heading: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    heading: "Discover",
    items: [
      { key: "home", label: "Home", href: "/", icon: Home },
      { key: "chat", label: "Sparky", href: "/chat", icon: MessageSquarePlus },
    ],
  },
  {
    heading: "Knowledge",
    items: [
      { key: "wiki", label: "Wiki", href: "/wiki", icon: BookOpen },
      { key: "graph", label: "Graph", href: "/viz", icon: Network },
      { key: "projects", label: "Projects", href: "/projects", icon: FolderOpen },
    ],
  },
];

const TOOLS_ITEM: NavItem = { key: "tools", label: "Tools", href: "/tools", icon: Wrench };
const HISTORY_ITEM: NavItem = { key: "history", label: "History", href: "/history", icon: Clock };

interface SidebarProps {
  collapsed?: boolean;
  /** Present only in the mobile drawer. */
  onNavigate?: () => void;
}

function isItemActive(pathname: string, href: string): boolean {
  if (href === "/chat" && pathname.startsWith("/papers")) return true;
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

export function Sidebar({ collapsed = false, onNavigate }: SidebarProps) {
  const pathname = usePathname();
  const user = useUserStore((s) => s.user);
  const onboardingComplete = useUserStore((s) => s.onboardingComplete);
  const toggleDesktopSidebar = useUIStore((s) => s.toggleDesktopSidebar);
  const openSettingsModal = useUIStore((s) => s.openSettingsModal);
  const isFirstRun = pathname === "/onboarding" || pathname === "/setup";
  const disabled = isFirstRun && !onboardingComplete;

  const [pinnedTools, setPinnedTools] = useState<LibraryTool[]>([]);
  useEffect(() => {
    let alive = true;
    const refresh = () => { void listToolsRemote().then(library => { if (alive) setPinnedTools(library.tools.filter(tool => tool.enabled && tool.pinned)); }, () => {}); };
    refresh();
    window.addEventListener("scispark-tools-changed", refresh);
    return () => { alive = false; window.removeEventListener("scispark-tools-changed", refresh); };
  }, []);
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const isMenuOpen = menuOpen && !collapsed && !disabled;

  useEffect(() => {
    if (!isMenuOpen) return;
    function onDown(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        menuTriggerRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isMenuOpen]);

  // Review-inbox count and recent chat sessions loaded in a single lightweight
  // request per pathname change so navigation never triggers an N+1 vault
  // waterfall or transfers full chat transcripts. Falls back to the vault
  // helpers if `/api/sidebar/summary` is unavailable (e.g. unit-test mocks).
  const [inboxCount, setInboxCount] = useState(0);
  const [recentSessions, setRecentSessions] = useState<
    Array<{ id: string; title: string; createdAt?: string; preview?: string }>
  >([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/sidebar/summary", { cache: "no-store" });
        if (res.ok) {
          const data = (await res.json()) as {
            inboxCount?: unknown;
            recentSessions?: unknown;
          };
          if (!cancelled) {
            setInboxCount(typeof data.inboxCount === "number" ? data.inboxCount : 0);
            setRecentSessions(
              Array.isArray(data.recentSessions)
                ? (data.recentSessions as Array<{
                    id: string;
                    title: string;
                    createdAt?: string;
                    preview?: string;
                  }>).slice(0, RECENT_CHATS_LIMIT)
                : [],
            );
          }
          return;
        }
      } catch {
        // Fall through to direct vault helpers (used by isolated component tests).
      }

      try {
        const vault = await getOpenVault();
        const [count, sessions] = await Promise.all([
          reviewCount(vault).catch(() => 0),
          listSessions(vault).catch(() => [] as ChatSession[]),
        ]);
        if (!cancelled) {
          setInboxCount(count);
          setRecentSessions(
            sessions.slice(0, RECENT_CHATS_LIMIT).map((session) => ({
              id: session.id,
              title: session.title,
              createdAt: session.createdAt,
              preview: session.messages?.find((message) => message.role === "user")?.content,
            })),
          );
        }
      } catch {
        if (!cancelled) {
          setInboxCount(0);
          setRecentSessions([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const fadeLabel = `whitespace-nowrap transition-opacity duration-150 ${
    collapsed ? "opacity-0" : "opacity-100"
  }`;
  const fadeBlock = `transition-opacity duration-150 ${
    collapsed ? "opacity-0 pointer-events-none" : "opacity-100"
  }`;

  function renderItem(item: NavItem) {
    const isActive = isItemActive(pathname, item.href);
    const Icon = item.icon;
    // Review-inbox badge is Wiki-only; attached here rather than in
    // NAV_GROUPS to keep the item data generic.
    const badge = item.key === "wiki" && !collapsed && inboxCount > 0 ? inboxCount : null;

    return (
      <Link
        key={item.key}
        href={item.href}
        onClick={onNavigate}
        title={collapsed ? item.label : undefined}
        className={`flex items-center gap-3 px-3 py-2.5 rounded-[10px] text-[15px] tracking-body transition-colors ${
          isActive
            ? "bg-card-surface text-espresso font-medium"
            : "text-muted-text hover:bg-card-surface/50"
        }`}
      >
        <Icon size={18} strokeWidth={1.8} className="flex-shrink-0" />
        <span className={fadeLabel}>{item.label}</span>
        {badge !== null && (
          <Chip tone="accent" className="ml-auto flex-shrink-0">
            {badge}
          </Chip>
        )}
      </Link>
    );
  }

  return (
    <aside className="w-[240px] bg-page-warm flex flex-col h-full p-3 flex-shrink-0">
      {/* Toggle + logo — toggle at x=24 in both states, label fades */}
      <div className="mb-3 flex items-center gap-3 flex-shrink-0">
        {!onNavigate && <button
          onClick={() => { setMenuOpen(false); toggleDesktopSidebar(); }}
          className="px-3 py-2.5 text-muted-text hover:text-espresso transition-colors rounded-[10px] hover:bg-card-surface/50 flex items-center flex-shrink-0"
          aria-label={collapsed ? "Open sidebar" : "Close sidebar"}
          title={collapsed ? "Open sidebar" : "Close sidebar"}
        >
          <PanelLeftClose size={18} strokeWidth={1.8} />
        </button>}
        <BrandLogo className={fadeLabel} />
        {onNavigate ? <button type="button" onClick={onNavigate} aria-label="Close menu" className="ml-auto flex h-11 w-11 items-center justify-center rounded-btn text-muted-text hover:bg-card-surface hover:text-espresso"><X size={20} /></button>
          : <ThemeToggle inert={collapsed} className={collapsed ? "invisible" : "ml-auto"} />}
      </div>

      {/* Grouped nav — icons always at same position */}
      <nav inert={disabled} className={`flex-1 min-h-0 overflow-y-auto ${disabled ? "opacity-40 pointer-events-none" : ""}`}>
        {NAV_GROUPS.map((group) => (
          <div key={group.heading}>
            <div
              className={`px-3 pt-4 pb-1 text-[10px] uppercase tracking-wide text-muted-text ${collapsed ? "hidden" : ""}`}
            >
              {group.heading}
            </div>
            {group.items.map(renderItem)}
          </div>
        ))}
        <hr className="border-border-warm mx-[10px] my-[14px]" />
        {renderItem(TOOLS_ITEM)}
        {pinnedTools.map(tool => renderItem({ key: toolKey(tool.ref), label: tool.name, href: toolHref(tool.ref), icon: Wrench }))}
        {renderItem(HISTORY_ITEM)}
        {!collapsed && recentSessions.length > 0 && (
          <ul aria-label="Recent chats">
            {recentSessions.map((session) => (
              <li key={session.id}>
                <Link
                  href={`/chat/${session.id}`}
                  onClick={onNavigate}
                  title={session.preview ?? session.title}
                  className="block rounded-[10px] py-1.5 pl-[42px] pr-3 text-[13px] text-muted-text tracking-body transition-colors hover:bg-card-surface/50 hover:text-espresso"
                >
                  <span className="block truncate">{session.title}</span>
                  {session.createdAt && <time dateTime={session.createdAt} className="block text-[11px]">{new Date(session.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" })}</time>}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </nav>

      {/* Account menu — hidden when collapsed */}
      <div inert={collapsed || disabled} className={`${fadeBlock} ${disabled ? "opacity-40 pointer-events-none" : ""}`}>
        <hr className="border-border-warm mx-[10px] my-[14px]" />
        <div ref={menuRef} className="relative">
          {isMenuOpen && (
            <div className="absolute bottom-full left-0 mb-2 w-48 overflow-hidden rounded-card border border-border-warm bg-light-surface py-1 shadow-lg">
              <Link
                href="/profile"
                className="block px-4 py-2 text-[13px] text-espresso hover:bg-card-surface focus-visible:bg-card-surface focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-ink"
                onClick={() => { setMenuOpen(false); onNavigate?.(); }}
              >
                Profile
              </Link>
              <button
                type="button"
                className="block w-full px-4 py-2 text-left text-[13px] text-espresso hover:bg-card-surface focus-visible:bg-card-surface focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-ink"
                onClick={() => {
                  setMenuOpen(false);
                  onNavigate?.();
                  openSettingsModal("ai");
                }}
              >
                Settings
              </button>
              <button
                type="button"
                disabled={loggingOut}
                className="block w-full border-t border-border-warm px-4 py-2 text-left text-[13px] text-espresso hover:bg-card-surface disabled:opacity-50 focus-visible:outline-accent-ink"
                onClick={() => {
                  setLoggingOut(true);
                  setLogoutError(null);
                  void logoutLocalProfile().catch((error) => {
                    setLogoutError(error instanceof Error ? error.message : "Could not log out.");
                    setLoggingOut(false);
                  });
                }}
              >
                {loggingOut ? "Logging out…" : "Log out"}
              </button>
              {logoutError && <p role="alert" className="px-4 py-2 text-xs text-accent-ink">{logoutError}</p>}
            </div>
          )}
          <button
            ref={menuTriggerRef}
            type="button"
            onClick={() => setMenuOpen((open) => !open)}
            aria-label="Profile menu"
            aria-expanded={isMenuOpen}
            className="flex items-center gap-3 px-3 py-2.5 rounded-[10px] transition-colors hover:bg-card-surface/50 w-full text-left"
          >
            <UserAvatar />
            <div className="flex-1 min-w-0">
              <p className="text-[14px] text-espresso font-medium truncate tracking-body">
                {user?.name ?? "Set up profile"}
              </p>
              <p className="text-[12px] text-muted-text truncate tracking-body">
                {user ? "Local profile" : ""}
              </p>
            </div>
          </button>
        </div>
      </div>
    </aside>
  );
}
