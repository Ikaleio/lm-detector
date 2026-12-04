import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { Sparkles } from 'lucide-react'
import { BrandIcon } from '@/components/brand-icon'
import { ModelChip } from '@/components/model-chip'
import { useI18n } from '@/i18n'
import { useLoadedBank } from '@/lib/bank-context'
import { brandLogos } from '@/lib/brand-logos'
import { cn } from '@/lib/utils'
import type { BankModel } from '@fingerpoint/shared/types'

const RECENT_DAYS = 7
const LIMIT = 5
/** OpenAI, Anthropic, DeepSeek, Gemini and GLM models go first; each group lists the newest first. */
const PINNED_FAMILIES: Record<string, true> = { gpt: true, claude: true, deepseek: true, gemini: true, glm: true }

function recentModels(models: BankModel[], now: number) {
  const since = now - RECENT_DAYS * 24 * 60 * 60 * 1000
  return models
    .map(model => ({ model, addedAt: Date.parse(model.added_at ?? ''), pinned: model.family in PINNED_FAMILIES }))
    .filter(entry => entry.addedAt >= since)
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.addedAt - a.addedAt)
    .slice(0, LIMIT)
}

/** How many items of a wrapping list sit on its first line; it follows the list and item sizes. */
function useFirstLineCount(list: RefObject<HTMLUListElement | null>, count: number) {
  const [fit, setFit] = useState(count)
  useLayoutEffect(() => {
    const ul = list.current
    if (!ul) return
    const items = [...ul.children] as HTMLElement[]
    const measure = () => setFit(items.filter(item => item.offsetTop === items[0].offsetTop).length)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(ul)
    for (const item of items) observer.observe(item)
    return () => observer.disconnect()
  }, [list, count])
  return fit
}

/** The models added to the library in the last week on one line; it renders nothing when there are none. */
export function RecentModels({ className }: { className?: string }) {
  const bank = useLoadedBank()
  const { t, date, daysAgo } = useI18n()
  const entries = useMemo(() => recentModels(bank.models, Date.now()), [bank])
  const list = useRef<HTMLUListElement>(null)
  const fit = useFirstLineCount(list, entries.length)
  if (!entries.length) return null
  return (
    <aside aria-label={t('detect.recentTitle')} className={cn('flex min-w-0 items-center gap-3', className)}>
      <span className="inline-flex shrink-0 items-center gap-1.5 text-body font-medium" title={t('detect.recentDescription', { days: RECENT_DAYS })}>
        <Sparkles className="size-4 text-primary" aria-hidden="true" />
        {t('detect.recentTitle')}
      </span>
      {/* Chips that do not fit wrap onto lines the fixed height clips; they turn invisible so focus skips them.
          The 4px padding, offset by the negative margin, keeps the focus ring inside the clip. */}
      <ul ref={list} className="-m-1 flex h-10 min-w-0 flex-1 flex-wrap gap-2 overflow-hidden p-1">
        {entries.map(({ model, addedAt }, i) => (
          <li key={model.id} className={cn('min-w-0', i >= fit && 'invisible')}>
            <ModelChip id={model.id} title={date(addedAt)}>
              {model.family in brandLogos && <BrandIcon family={model.family} className="size-3.5" />}
              <span className="truncate">{model.display_name}</span>
              <span className="shrink-0 text-meta text-muted-foreground">{daysAgo(addedAt)}</span>
            </ModelChip>
          </li>
        ))}
      </ul>
    </aside>
  )
}
