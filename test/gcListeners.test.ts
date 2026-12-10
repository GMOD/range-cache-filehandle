import { getEventListeners } from 'node:events'

import { expect, test } from 'vitest'

import { CachedFilehandle } from '../src/index.ts'
import { fakeReadFile } from './fakeFilehandle.ts'

import type { GenericFilehandle } from 'generic-filehandle2'

const SIZE = 1024 * 1024
const data = new Uint8Array(SIZE).map((_, i) => i % 251)

function tick() {
  return new Promise(resolve => setTimeout(resolve, 1))
}

// Fails only on Node 22, which holds a `{ signal }` option's removal hook
// weakly, one per target; Node 24 keeps every one
test('a GC mid-read does not orphan a listener on the reader signal', async () => {
  const held: (() => void)[] = []
  const inner: GenericFilehandle = {
    read: (length: number, position: number) =>
      new Promise(resolve => {
        held.push(() => {
          resolve(data.slice(position, position + length))
        })
      }),
    readFile: fakeReadFile(data),
    stat: () => Promise.resolve({ size: SIZE }),
    close: () => Promise.resolve(),
  }
  const file = new CachedFilehandle(inner, 'file:///gc-listeners.bin')
  const { signal } = new AbortController()

  const read = file.read(100, 0, { signal })
  await tick()
  expect(getEventListeners(signal, 'abort').length).toBeGreaterThan(1)

  for (let i = 0; i < 10; i++) {
    globalThis.gc!()
    await tick()
  }
  for (const release of held) {
    release()
  }
  await read
  await tick()
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})
