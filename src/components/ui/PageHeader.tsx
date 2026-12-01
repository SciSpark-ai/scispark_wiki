import type { ReactNode } from "react"
import { StickyPageTop } from "./StickyPageTop"

export interface PageHeaderProps {
  title: string
  description?: string
  actions?: ReactNode
  sticky?: boolean
}

export function PageHeader({ title, description, actions, sticky = true }: PageHeaderProps) {
  const content = <>
      <div className="min-w-0">
        <h1 className="font-heading text-[28px] text-espresso tracking-heading">{title}</h1>
        {description && <p className="mt-1 text-[13px] text-muted-text tracking-body">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </>
  const layoutClass = "mb-6 flex flex-wrap items-start justify-between gap-4"
  return sticky
    ? <StickyPageTop className={layoutClass}>{content}</StickyPageTop>
    : <div className={layoutClass}>{content}</div>
}
