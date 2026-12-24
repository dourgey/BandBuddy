import { useEffect, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import type { LibraryPageInput, LibraryPageResult, PlaybackSong } from '@shared/domain.js'
import type { Room } from './navigation.js'

const PAGE_SIZE = 50
// Always return [current, next, previous]. Only fetch an extra row at the
// wrap-around boundary, never load the entire library for the carousel.
export async function recentWindow(index: number): Promise<LibraryPageResult> {
  const read = (offset: number, limit: number) =>
    window.bandbuddy.library.listPage({ query: '', filter: 'recent', offset, limit })
  const page = await read(Math.max(0, index - 1), 3)
  // The current record may have been removed while this window was cached.
  if (index > 0 && index >= page.total) return recentWindow(0)
  if (page.total <= 3) {
    return page.offset ? read(0, 3) : page
  }
  const [first, second, third] = page.items
  if (!first || !second) return page
  const ordered = index === 0
    ? [first, second, (await read(page.total - 1, 1)).items[0]]
    : [second, third ?? (await read(0, 1)).items[0], first]
  const items = ordered.filter(item => !!item).filter((item, slot, all) => all.findIndex(t => t.id === item.id) === slot)
  return { ...page, offset: index, items }
}
type Filter = NonNullable<LibraryPageInput['filter']>

function lastOffset(total: number, limit: number): number {
  return Math.max(0, Math.floor((total - 1) / limit) * limit)
}

/** All library reads go to local SQLite, including while the OS reports offline. */
export function useLibraryQueries(view: Room, fixtureMode: boolean) {
  const client = useQueryClient()
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [recentOffset, setRecentOffset] = useState(0)
  const [filter, setFilter] = useState<Filter>('all')
  const [layout, setLayout] = useState<'list' | 'grid'>('list')
  const [queueOpen, setQueueOpen] = useState(false)
  const songsQuery = useQuery({
    queryKey: ['songs', 'page', query, filter, offset, fixtureMode],
    queryFn: () => window.bandbuddy.library.listPage({ query, filter, offset, limit: PAGE_SIZE }),
    networkMode: 'always',
    enabled: view === 'library'
  })
  const practiceSongsQuery = useQuery({
    queryKey: ['practice-songs', fixtureMode],
    enabled: queueOpen && (view === 'practice' || view === 'library'),
    networkMode: 'always',
    queryFn: () => window.bandbuddy.library.listPlaybackSongs()
  })
  const recentQuery = useQuery({
    queryKey: ['songs', 'recent', recentOffset, fixtureMode],
    queryFn: () => recentWindow(recentOffset),
    placeholderData: keepPreviousData,
    enabled: view === 'library' && filter === 'all',
    networkMode: 'always'
  })
  useEffect(() => {
    if (songsQuery.data && offset >= songsQuery.data.total && offset > 0) setOffset(lastOffset(songsQuery.data.total, PAGE_SIZE))
  }, [songsQuery.data, offset])
  useEffect(() => {
    if (recentQuery.data && recentOffset > 0 && (recentQuery.data.total <= 3 || recentOffset >= recentQuery.data.total)) setRecentOffset(0)
  }, [recentQuery.data, recentOffset])

  useEffect(() => window.bandbuddy.library.onUpdated(update => {
    const summary = update.song
    if (update.kind !== 'updated' || !summary) {
      void client.invalidateQueries({ queryKey: ['practice-songs'] })
    } else {
      client.setQueryData<PlaybackSong[]>(['practice-songs', fixtureMode], songs => {
        if (!songs) return songs
        const index = songs.findIndex(item => item.id === update.songId)
        if (index < 0) return songs
        const next = songs.slice()
        next[index] = summary
        if (index > 0) next.sort((a, b) => (b.lastPracticedAt ?? b.updatedAt).localeCompare(a.lastPracticedAt ?? a.updatedAt) || a.id.localeCompare(b.id))
        return next
      })
    }
    // A practice save can move the song across pages and change the recent total.
    // Only visible pages are reread. Inactive queries stay stale until opened.
    void client.invalidateQueries({ queryKey: ['songs'] })
  }), [client, fixtureMode])

  return {
    songsQuery, practiceSongsQuery, recentQuery, setQueueOpen,
    controls: {
      query, filter, layout, offset, recentOffset: recentQuery.data?.offset ?? 0, pageSize: PAGE_SIZE,
      onPage: setOffset, onRecentPage: setRecentOffset, onLayout: setLayout,
      onQuery(value: string) { setQuery(value); setOffset(0) },
      onFilter(value: Filter) { setFilter(value); setOffset(0) }
    }
  }
}
