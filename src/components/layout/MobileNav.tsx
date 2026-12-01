"use client";

import { Menu } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUIStore } from "@/stores/ui-store";
import { Sidebar } from "./Sidebar";
import { ThemeToggle } from "./ThemeToggle";
import { BrandLogo } from "@/components/brand/BrandLogo";
import { useModalFocus } from "@/components/ui/useModalFocus";

const DRAWER_CLOSE_MS = 300;

export function MobileNav() {
  const { sidebarOpen, setSidebarOpen } = useUIStore();
  const [renderSidebar, setRenderSidebar] = useState(sidebarOpen);
  if (sidebarOpen && !renderSidebar) {
    setRenderSidebar(true);
  }
  const panel = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setSidebarOpen(false), [setSidebarOpen]);
  useModalFocus(panel, sidebarOpen, close);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 1024px)");
    const dismissOnDesktop = () => { if (desktop.matches) close(); };
    dismissOnDesktop();
    desktop.addEventListener("change", dismissOnDesktop);
    return () => desktop.removeEventListener("change", dismissOnDesktop);
  }, [close]);

  useEffect(() => {
    if (sidebarOpen || !renderSidebar) return;
    const reducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setRenderSidebar(false), reducedMotion ? 0 : DRAWER_CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [sidebarOpen, renderSidebar]);

  const drawerVisible = sidebarOpen || renderSidebar;

  return (
    <>
      {/* Top bar — mobile only */}
      <div className="lg:hidden fixed top-0 left-0 right-0 z-40 h-[50px] bg-page-bg border-b border-border-warm/20 flex items-center px-4">
        <button
          onClick={() => setSidebarOpen(true)}
          className="p-2 text-espresso"
          aria-label="Open menu"
        >
          <Menu size={22} strokeWidth={1.8} />
        </button>
        <span className="flex-1 flex items-center justify-center">
          <BrandLogo />
        </span>
        <ThemeToggle />
      </div>

      {/* Slide-over sidebar: keeps content visible and mounted until the slide-out
          transition completes; `inert` immediately removes a closing/closed drawer
          from the tab order and screen readers. */}
      <div
        ref={panel}
        role="dialog"
        aria-label="Navigation menu"
        aria-modal={sidebarOpen ? true : undefined}
        tabIndex={-1}
        inert={!sidebarOpen}
        className={`lg:hidden fixed inset-0 z-50 ${drawerVisible ? "visible" : "invisible"} ${sidebarOpen ? "pointer-events-auto" : "pointer-events-none"}`}
      >
        <div
          onClick={close}
          className={`absolute inset-0 bg-espresso/30 backdrop-blur-sm transition-opacity duration-200 motion-reduce:transition-none ${sidebarOpen ? "opacity-100" : "opacity-0"}`}
        />
        <div
          onTransitionEnd={(event) => {
            if (!sidebarOpen && event.target === event.currentTarget && event.propertyName === "transform") {
              setRenderSidebar(false);
            }
          }}
          className={`relative h-full w-[240px] transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${sidebarOpen ? "translate-x-0" : "-translate-x-full"}`}
        >
          {renderSidebar && <Sidebar onNavigate={close} />}
        </div>
      </div>
    </>
  );
}
