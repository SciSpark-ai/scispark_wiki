import type { ReactNode } from "react"
import { cn } from "./cn"

export function StickyPageTop({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("sticky top-0 z-30 bg-page-bg/95 py-2 backdrop-blur-sm", className)}>{children}</div>
}
