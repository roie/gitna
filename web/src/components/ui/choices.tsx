import { IconCheck } from '@pierre/icons'
import { useLayoutEffect, useRef, type ReactNode } from 'react'

import { DropdownMenuBackItem, DropdownMenuItem } from './dropdown-menu'

interface ChoicesProps<T extends string> {
  header: ReactNode
  choices: readonly { id: T; name: string }[]
  current: T
  onBack: () => void
  onPick: (id: T) => void
  children?: ReactNode
}

export function Choices<T extends string>({
  header,
  choices,
  current,
  onBack,
  onPick,
  children,
}: ChoicesProps<T>) {
  const loaded = choices.length > 0
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const selectedItemRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const container = scrollContainerRef.current
    const selected = selectedItemRef.current
    if (container == null || selected == null) return
    const containerTop = container.getBoundingClientRect().top
    const selectedTop = selected.getBoundingClientRect().top
    const offsetWithinScroll = selectedTop - containerTop + container.scrollTop
    container.scrollTop = Math.max(0, offsetWithinScroll - selected.offsetHeight)
  }, [loaded])
  return (
    <>
      <DropdownMenuBackItem onBack={onBack}>{header}</DropdownMenuBackItem>
      {children}
      {loaded && (
        <div
          ref={scrollContainerRef}
          className="list-scrollbar [scrollbar-gutter:auto]! mt-1 max-h-[min(320px,calc(var(--radix-dropdown-menu-content-available-height)-4rem))] overflow-y-auto overscroll-contain"
        >
          {choices.map((choice) => (
            <DropdownMenuItem
              key={choice.id}
              ref={current === choice.id ? selectedItemRef : undefined}
              role="menuitemradio"
              aria-checked={current === choice.id}
              onSelect={(event) => {
                event.preventDefault()
                onPick(choice.id)
              }}
              selected={current === choice.id}
            >
              <span className="flex-1 truncate">{choice.name}</span>
              {current === choice.id ? (
                <IconCheck className="ml-auto" />
              ) : (
                <div className="ml-2 h-4 w-4" />
              )}
            </DropdownMenuItem>
          ))}
        </div>
      )}
    </>
  )
}
