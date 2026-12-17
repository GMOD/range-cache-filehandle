import { Readable } from 'node:stream'

import { afterEach, describe, expect, test, vi } from 'vitest'

import { getSize, recordSize } from '../src/extentCache.ts'
import {
  CACHE_LIMIT,
  CachedFilehandle,
  MAX_CONCURRENT,
  RESPONSE_TIMEOUT_MS,
  RemoteFileWithRangeCache,
  clearCache,
  clearCacheFor,
  setCacheLimit,
} from '../src/index.ts'
import { fakeReadFile } from './fakeFilehandle.ts'

import type { GenericFilehandle } from 'generic-filehandle2'

afterEach(() => {
  clearCache()
  setCacheLimit(CACHE_LIMIT)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** a server whose file is `size()` bytes of `fill()`, as they are on arrival */
function serve({
  size = () => 10_000_000,
  fill = () => 1,
  before = () => wait(5),
}: {
  size?: () => number
  fill?: () => number
  before?: (start: number) => Promise<unknown>
} = {}) {
  const counts = { active: 0, max: 0, requests: 0 }
  const fetch = async (_url: unknown, init?: RequestInit) => {
    const [start = 0, asked = 0] =
      /bytes=(\d+)-(\d+)/
        .exec(new Headers(init?.headers).get('range') ?? '')
        ?.slice(1)
        .map(Number) ?? []
    const total = size()
    const byte = fill()
    counts.requests++
    counts.active++
    counts.max = Math.max(counts.max, counts.active)
    try {
      await before(start)
    } finally {
      counts.active--
    }
    init?.signal?.throwIfAborted()
    const end = Math.min(asked, total - 1)
    return new Response(new Uint8Array(end - start + 1).fill(byte), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${total}` },
    })
  }
  return { fetch, counts }
}

function gate() {
  let open = () => {}
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  return { open, opened }
}

describe('a cached handle around another', () => {
  test('a full pool of outer reads leaves slots for the inner ones', async () => {
    const url = 'https://nested.example.com/a.bam'
    const { fetch, counts } = serve()
    const file = new CachedFilehandle(
      new CachedFilehandle(
        new RemoteFileWithRangeCache(url, { fetch }),
        `${url}#1`,
      ),
      `${url}#2`,
    )
    const reads = await Promise.all(
      Array.from({ length: MAX_CONCURRENT * 2 }, (_, i) =>
        file.read(10, i * 200_000),
      ),
    )
    expect(reads.every(bytes => bytes.length === 10)).toBe(true)
    expect(counts.max).toBe(MAX_CONCURRENT)
  })

  test('cannot reuse a key from any depth', () => {
    const url = 'https://nested.example.com/b.bam'
    const middle = new CachedFilehandle(
      new CachedFilehandle(new RemoteFileWithRangeCache(url), 'k1'),
      'k2',
    )
    expect(() => new CachedFilehandle(middle, url)).toThrow(/same key/)
    expect(() => new CachedFilehandle(middle, 'k1')).toThrow(/same key/)
    expect(() => new CachedFilehandle(middle, 'k3')).not.toThrow()
  })
})

describe('a clear while the file is being replaced', () => {
  test('a read from before it gets its bytes, whatever the new copy’s size', async () => {
    const url = 'https://replaced.example.com/a'
    const { open, opened } = gate()
    let version = 1
    const { fetch } = serve({
      size: () => version * 1_000_000,
      fill: () => version,
      before: () => (version === 1 ? opened : wait(1)),
    })
    const file = new RemoteFileWithRangeCache(url, { fetch })
    const old = file.read(4, 0)
    await wait(5)
    version = 2
    clearCacheFor(url)
    expect([...(await file.read(4, 0))]).toEqual([2, 2, 2, 2])
    open()
    expect([...(await old)]).toEqual([1, 1, 1, 1])
    expect([...(await file.read(4, 0))]).toEqual([2, 2, 2, 2])
    expect(await file.stat()).toEqual({ size: 2_000_000 })
  })

  test('a read that spans the two copies starts again on the new one', async () => {
    const url = 'https://replaced.example.com/b'
    const { open, opened } = gate()
    let version = 1
    const { fetch } = serve({
      size: () => version * 1_000_000,
      fill: () => version,
      before: () => opened,
    })
    const warm = new RemoteFileWithRangeCache(url, {
      fetch: serve({ size: () => 1_000_000 }).fetch,
    })
    await warm.read(65_536, 0)
    version = 2
    const spanning = new RemoteFileWithRangeCache(url, { fetch }).read(
      131_072,
      0,
    )
    await wait(5)
    clearCacheFor(url)
    open()
    expect(await spanning).toEqual(new Uint8Array(131_072).fill(2))
  })

  test('a read whose tail waited for another request starts again', async () => {
    const url = 'https://replaced.example.com/c'
    const { open, opened } = gate()
    let version = 1
    const { fetch } = serve({
      size: () => version * 1_000_000,
      fill: () => version,
      before: () => (version === 1 ? opened : wait(1)),
    })
    const file = new RemoteFileWithRangeCache(url, { fetch })
    const a = file.read(100_000, 0)
    await wait(2)
    const b = file.read(100_000, 50_000)
    await wait(2)
    version = 2
    clearCacheFor(url)
    open()
    expect(await a).toEqual(new Uint8Array(100_000).fill(1))
    expect(await b).toEqual(new Uint8Array(100_000).fill(2))
  })

  test.each([
    ['', Infinity],
    [' with nothing cached', 0],
  ])(
    'a read whose tail is in flight starts again whole%s',
    async (_name, cacheLimit) => {
      setCacheLimit(cacheLimit)
      const url = 'https://replaced.example.com/e'
      const gates = [gate(), gate()]
      const sent: number[] = []
      let version = 1
      const fetch = async (_url: unknown, init?: RequestInit) => {
        const [start = 0, end = 0] =
          /bytes=(\d+)-(\d+)/
            .exec(new Headers(init?.headers).get('range') ?? '')
            ?.slice(1)
            .map(Number) ?? []
        sent.push(start)
        await gates[sent.length - 1]?.opened
        // served from whichever copy is there once the gate opens
        return new Response(new Uint8Array(end - start + 1).fill(version), {
          status: 206,
          headers: {
            'content-range': `bytes ${start}-${end}/${version * 1_000_000}`,
          },
        })
      }
      const file = new RemoteFileWithRangeCache(url, { fetch })
      const first = file.read(100_000, 0)
      await wait(2)
      const read = file.read(150_000, 50_000)
      await wait(2)
      gates[0]!.open()
      await first
      await wait(2)
      expect(sent).toEqual([0, 100_000])

      version = 2
      clearCacheFor(url)
      gates[1]!.open()
      expect(await read).toEqual(new Uint8Array(150_000).fill(2))
    },
  )

  test.each([
    ['in the same tick', 0],
    ['in flight', 5],
  ])(
    'a read %s as it is not cut short at the old size',
    async (_name, delay) => {
      const url = 'https://replaced.example.com/d'
      let version = 1
      const { fetch } = serve({
        size: () => version * 1_000_000,
        fill: () => version,
        before: () => wait(10),
      })
      const file = new RemoteFileWithRangeCache(url, { fetch })
      await file.read(4, 0)
      version = 2
      const read = file.read(100, 999_950)
      if (delay > 0) {
        await wait(delay)
      }
      clearCacheFor(url)
      expect(await read).toEqual(new Uint8Array(100).fill(2))
    },
  )

  test('a wrapped stat from before it does not put the old size back', async () => {
    const { open, opened } = gate()
    let data = new Uint8Array(100)
    const inner: GenericFilehandle = {
      read: async (length, position) => data.slice(position, position + length),
      readFile: fakeReadFile(),
      stat: async () => {
        const size = data.length
        await opened
        return { size, mtimeMs: 1 }
      },
      close: async () => {},
    }
    const file = new CachedFilehandle(inner, 'file:///grew')
    const stat = file.stat()
    data = new Uint8Array(500)
    clearCacheFor('file:///grew')
    open()
    expect((await stat).size).toBe(100)
    expect(getSize('file:///grew')).toBeUndefined()
    expect(await file.read(50, 200)).toHaveLength(50)
  })
})

test('aborting one handle leaves another waiting on the same size', async () => {
  const url = 'https://stat.example.com/a'
  const { fetch, counts } = serve({ before: () => wait(20) })
  const controller = new AbortController()
  const a = new RemoteFileWithRangeCache(url, {
    fetch,
    signal: controller.signal,
  }).stat()
  const b = new RemoteFileWithRangeCache(url, { fetch }).stat()
  controller.abort(new Error('closed'))
  await expect(a).rejects.toThrow('closed')
  await expect(b).resolves.toEqual({ size: 10_000_000 })
  expect(counts.requests).toBe(1)
})

test('a size probe every caller gave up on is cancelled', async () => {
  const url = 'https://stat.example.com/b'
  const controller = new AbortController()
  let cancelled = false
  // the headers arrive and the body never does
  const wedged = async (_url: unknown, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener('abort', () => {
            cancelled = true
            stream.error(init.signal?.reason)
          })
        },
      }),
      { status: 206, headers: { 'content-range': 'bytes 0-0/10' } },
    )
  const stat = new RemoteFileWithRangeCache(url, {
    fetch: wedged,
    signal: controller.signal,
  }).stat()
  await wait(5)
  controller.abort(new Error('closed'))
  // in the same tick, before the cancelled probe has settled
  const next = new RemoteFileWithRangeCache(url, {
    fetch: serve().fetch,
  }).stat()
  await expect(stat).rejects.toThrow('closed')
  expect(cancelled).toBe(true)
  await expect(next).resolves.toEqual({ size: 10_000_000 })
})

test('relative URLs share the page’s pool', async () => {
  vi.stubGlobal('location', {
    href: 'https://page.example.com/app/',
    protocol: 'https:',
  })
  const { fetch, counts } = serve()
  await Promise.all(
    Array.from({ length: MAX_CONCURRENT * 2 }, (_, i) =>
      new RemoteFileWithRangeCache(`data/${i}.bam`, { fetch }).read(10, 0),
    ),
  )
  expect(counts.max).toBe(MAX_CONCURRENT)
})

describe('a fetch whose body is a node stream', () => {
  const bytes = new Uint8Array(10).fill(7)
  const nodeStreamed = (status: number, body: Readable) => async () => {
    const res = new Response(bytes, {
      status,
      headers: { 'content-range': 'bytes 0-9/10' },
    })
    Object.defineProperty(res, 'body', { value: body })
    return res
  }

  test('is read', async () => {
    const file = new RemoteFileWithRangeCache('https://node.example.com/a', {
      fetch: nodeStreamed(206, Readable.from([bytes])),
    })
    expect([...(await file.read(4, 0))]).toEqual([7, 7, 7, 7])
  })

  test('reports its status and is released when refused', async () => {
    const body = Readable.from([bytes])
    const file = new RemoteFileWithRangeCache('https://node.example.com/b', {
      fetch: nodeStreamed(404, body),
    })
    await expect(file.read(4, 0)).rejects.toThrow(/HTTP 404/)
    expect(body.destroyed).toBe(true)
  })
})

test('a size learned and cleared as a read is planned does not move it', async () => {
  const key = 'file:///moved'
  const data = new Uint8Array(1000).map((_, i) => i % 251)
  const inner: GenericFilehandle = {
    read: async (length, position) => data.slice(position, position + length),
    readFile: fakeReadFile(),
    stat: async () => ({ size: data.length }),
    close: async () => {},
  }
  const read = new CachedFilehandle(inner, key).read(100, 400)
  // the read's flush is queued already, so these land either side of it
  recordSize(key, 100)
  queueMicrotask(() => {
    clearCacheFor(key)
  })
  expect(await read).toHaveLength(0)
})

describe('a custom fetch that never settles', () => {
  const url = 'https://signed.example.com/a'
  const stalled = () => new Promise<Response>(() => {})

  test('is given up on at the deadline, and gives its slots back', async () => {
    vi.useFakeTimers()
    const file = new RemoteFileWithRangeCache(url, { fetch: stalled })
    const reads = Promise.allSettled(
      Array.from({ length: MAX_CONCURRENT }, (_, i) =>
        file.read(10, i * 200_000),
      ),
    )
    await vi.advanceTimersByTimeAsync(RESPONSE_TIMEOUT_MS)
    for (const read of await reads) {
      expect(read).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringMatching(/^No response from/) },
      })
    }
    vi.useRealTimers()
    const { fetch } = serve()
    const next = new RemoteFileWithRangeCache(url, { fetch }).read(10, 0)
    expect(await next).toHaveLength(10)
  })

  test('does not lose the body of an answer that beats an abort', async () => {
    // every order of the two within a few microtasks of each other
    for (let lead = 0; lead < 8; lead++) {
      for (let lag = 0; lag < 8; lag++) {
        clearCache()
        const { open, opened } = gate()
        const controller = new AbortController()
        const file = new RemoteFileWithRangeCache(url, {
          fetch: async () => {
            await opened
            return new Response(new Uint8Array(65_536).fill(1), { status: 206 })
          },
        })
        const read = file
          .read(10, 0, { signal: controller.signal })
          .catch(() => undefined)
        await wait(0)
        const after = async (ticks: number, then: () => void) => {
          for (let i = 0; i < ticks; i++) {
            await Promise.resolve()
          }
          then()
        }
        void after(lead, open)
        void after(lag, () => {
          controller.abort()
        })
        await read
        await wait(0)
        // an empty body would have bounded the file at 0
        expect(getSize(url)).toBeUndefined()
      }
    }
  })

  test('gives its slots back when its readers abort', async () => {
    const file = new RemoteFileWithRangeCache(url, { fetch: stalled })
    const controller = new AbortController()
    const reads = Promise.allSettled(
      Array.from({ length: MAX_CONCURRENT }, (_, i) =>
        file.read(10, i * 200_000, { signal: controller.signal }),
      ),
    )
    await wait(2)
    controller.abort()
    await reads
    const { fetch } = serve()
    const next = new RemoteFileWithRangeCache(url, { fetch }).read(10, 0)
    expect(await next).toHaveLength(10)
  })
})

describe('an answer that stops short of a known size', () => {
  const url = 'https://proxy.example.com/a'
  const size = 1_000_000

  // a server behind a proxy that answers one request badly
  function proxied(bad: () => Response) {
    const { fetch } = serve({ size: () => size })
    const state = { bad: false }
    const file = new RemoteFileWithRangeCache(url, {
      fetch: async (input: unknown, init?: RequestInit) => {
        if (state.bad) {
          state.bad = false
          return bad()
        }
        return fetch(input, init)
      },
    })
    return { file, state }
  }

  test.each([
    ['a 416 with no length', () => new Response(null, { status: 416 })],
    [
      'a short 206 with no Content-Range',
      () => new Response(new Uint8Array(100), { status: 206 }),
    ],
  ])('%s fails its read and no other', async (_name, bad) => {
    const { file, state } = proxied(bad)
    await file.read(10, 0)
    state.bad = true
    await expect(file.read(1000, 500_000)).rejects.toThrow(
      /of a file known to be 1000000 bytes/,
    )
    expect(getSize(url)).toBe(size)
    expect(await file.read(10, 700_000)).toHaveLength(10)
    expect(await file.read(1000, 500_000)).toHaveLength(1000)
    expect(await file.read(1000, size - 10)).toHaveLength(10)
  })

  test('a size learned while a read past the end was in flight is not contradicted', async () => {
    const { open, opened } = gate()
    const file = new RemoteFileWithRangeCache(url, {
      fetch: async () => {
        await opened
        return new Response(new Uint8Array(100), { status: 206 })
      },
    })
    const read = file.read(1000, 0)
    await wait(2)
    recordSize(url, 100)
    open()
    expect(await read).toHaveLength(100)
  })
})
