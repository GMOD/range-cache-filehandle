import { afterEach, expect, test } from 'vitest'

import {
  RemoteFileWithRangeCache,
  clearCache,
  clearCacheFor,
} from '../src/index.ts'

afterEach(() => {
  clearCache()
})

const url = 'https://changed.example.com/data.bin'

// a file the server replaces, partway through, with a longer one of other bytes
function fetchOf(served: { version: number }) {
  return (_url: unknown, init?: RequestInit) => {
    const [start = 0, asked = 0] =
      /bytes=(\d+)-(\d+)/
        .exec(new Headers(init?.headers).get('range') ?? '')
        ?.slice(1)
        .map(Number) ?? []
    const size = served.version * 1_000_000
    const end = Math.min(asked, size - 1)
    return Promise.resolve(
      new Response(new Uint8Array(end - start + 1).fill(served.version), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${size}` },
      }),
    )
  }
}

function replacedFile() {
  const served = { version: 1 }
  return {
    served,
    file: new RemoteFileWithRangeCache(url, { fetch: fetchOf(served) }),
  }
}

test('a file that changed size while open is refused, not spliced', async () => {
  const { served, file } = replacedFile()
  expect([...(await file.read(4, 0))]).toEqual([1, 1, 1, 1])
  served.version = 2
  await expect(file.read(4, 500_000)).rejects.toThrow(
    /changed on the server while it was open \(1000000 bytes when first read, 2000000 bytes now\)/,
  )
  // the old bytes are gone, and the new ones are refused for as long as
  // anything may still hold what was read before
  await expect(file.read(4, 0)).rejects.toThrow(/changed on the server/)
})

test('clearCacheFor lets the new copy be read', async () => {
  const { served, file } = replacedFile()
  await file.read(4, 0)
  served.version = 2
  await expect(file.read(4, 500_000)).rejects.toThrow(/changed on the server/)
  clearCacheFor(url)
  expect([...(await file.read(4, 1_500_000))]).toEqual([2, 2, 2, 2])
  expect(await file.stat()).toEqual({ size: 2_000_000 })
})

test('an old response landing after clearCacheFor leaves the new copy cached', async () => {
  const { served, file } = replacedFile()
  let release = () => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  const slowFetch = async (u: unknown, init?: RequestInit) => {
    const res = await fetchOf(served)(u, init)
    await gate
    return res
  }
  const old = new RemoteFileWithRangeCache(url, { fetch: slowFetch })
  const first = old.read(4, 0)
  await new Promise(resolve => setTimeout(resolve, 10))
  clearCacheFor(url)
  served.version = 2
  expect([...(await file.read(4, 0))]).toEqual([2, 2, 2, 2])
  release()
  await first.catch(() => undefined)
  served.version = 3
  expect([...(await file.read(4, 0))]).toEqual([2, 2, 2, 2])
})
