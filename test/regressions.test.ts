import { afterEach, expect, test } from 'vitest'

import {
  CachedFilehandle,
  RemoteFileWithRangeCache,
  clearCache,
} from '../src/index.ts'
import { fakeReadFile } from './fakeFilehandle.ts'

import type { FilehandleOptions, GenericFilehandle } from 'generic-filehandle2'

afterEach(() => {
  clearCache()
})

function slow(fill = 1) {
  const inner: GenericFilehandle = {
    async read(length: number, _p: number, opts: FilehandleOptions = {}) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 5)
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve(undefined)
        })
      })
      opts.signal?.throwIfAborted()
      return new Uint8Array(length).fill(fill)
    },
    readFile: fakeReadFile(),
    stat: async () => ({ size: 1e9 }),
    close: async () => {},
  }
  return inner
}

test('a read aborted in its own turn does not cancel the others of that turn', async () => {
  // a pan: the old block is aborted and the new ones requested in one tick
  const file = new CachedFilehandle(slow(), 'regress://abort')
  const a = new AbortController()
  const pa = file.read(100, 0, { signal: a.signal })
  a.abort(new Error('A'))
  const pb = file.read(100, 0, { signal: new AbortController().signal })
  const pc = file.read(100, 0)
  await expect(pa).rejects.toThrow('A')
  await expect(pb).resolves.toHaveLength(100)
  await expect(pc).resolves.toHaveLength(100)
})

test('a caller mutating its result does not change the cache', async () => {
  // a node Buffer's `slice` is a view, so a piece cut with it aliases the body
  const inner: GenericFilehandle = {
    read: async (length: number) => Buffer.alloc(length, 7),
    readFile: fakeReadFile(),
    stat: async () => ({ size: 1e6 }),
    close: async () => {},
  }
  const file = new CachedFilehandle(inner, 'regress://buffer')
  ;(await file.read(65_536, 0)).fill(0)
  expect([...(await file.read(4, 0))]).toEqual([7, 7, 7, 7])
})

test('a cached handle cannot wrap one caching under the same key', () => {
  const inner = new CachedFilehandle(slow(), 'regress://nested')
  expect(() => new CachedFilehandle(inner, 'regress://nested')).toThrow(
    /same key/,
  )
  const remote = new RemoteFileWithRangeCache('https://example.com/a.bin')
  expect(
    () => new CachedFilehandle(remote, 'https://example.com/a.bin'),
  ).toThrow(/same key/)
  expect(() => new CachedFilehandle(inner, 'regress://other')).not.toThrow()
})

test('a cached handle cannot reuse a cache key deeper in its wrapper chain', () => {
  const inner = new CachedFilehandle(slow(), 'regress://inner')
  const middle = new CachedFilehandle(inner, 'regress://middle')

  expect(() => new CachedFilehandle(middle, 'regress://inner')).toThrow(
    /same key/,
  )
})

test('nested cached handles with distinct keys can still read', async () => {
  const inner = new CachedFilehandle(slow(7), 'regress://inner')
  const middle = new CachedFilehandle(inner, 'regress://middle')
  const outer = new CachedFilehandle(middle, 'regress://outer')

  expect([...(await outer.read(4, 0))]).toEqual([7, 7, 7, 7])
})
