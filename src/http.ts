// Every request this service and its scripts make goes through here.
//
// fetch() has no overall deadline of its own, and a peer that accepts a
// connection and then says nothing holds it for minutes. The worst place for that was
// startup: the exclude lists are read before the firehose is connected.

export const PUBLIC_API = 'https://public.api.bsky.app'
export const REQUEST_TIMEOUT_MS = 20_000

// The deadline covers the body too: the signal stays attached to the response.
export const request = (
  url: string | URL | Request,
  init: RequestInit = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<Response> => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })

// 100 accounts a page, so this is a list of 50,000.
const MAX_LIST_PAGES = 500

// All or nothing: a list cut short would quietly let the rest of it back into
// the feed, so any failed page fails the whole read and the caller keeps what
// it had.
export const fetchListMembers = async (
  listUri: string,
  opts: { api?: string; maxPages?: number } = {},
): Promise<Set<string>> => {
  const dids = new Set<string>()
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < (opts.maxPages ?? MAX_LIST_PAGES); page++) {
    const params = new URLSearchParams({ list: listUri, limit: '100' })
    if (cursor) params.set('cursor', cursor)
    const res = await request(
      `${opts.api ?? PUBLIC_API}/xrpc/app.bsky.graph.getList?${params}`,
    )
    if (!res.ok) throw new Error(`getList: HTTP ${res.status}`)
    const data = (await res.json()) as {
      cursor?: string
      items?: { subject?: { did?: string } | null }[]
    }
    for (const item of data.items ?? []) {
      if (item?.subject?.did) dids.add(item.subject.did)
    }
    if (!data.cursor) return dids
    if (seen.has(data.cursor)) throw new Error(`getList: the cursor repeats (${listUri})`)
    seen.add(data.cursor)
    cursor = data.cursor
  }
  throw new Error(`getList: more pages than expected (${listUri})`)
}
