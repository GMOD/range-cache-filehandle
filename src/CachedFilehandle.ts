import { RemoteFileWithRangeCache } from './RemoteFileWithRangeCache.ts'
import { clearCount, getCachedRange, recordSize } from './extentCache.ts'
import { assertReadArgs } from './util.ts'

import type {
  FilehandleOptions,
  GenericFilehandle,
  ReadFileOptions,
  ReadFileTextOptions,
  Stats,
} from 'generic-filehandle2'

/**
 * The same cache, in front of any filehandle.
 *
 * {@link RemoteFileWithRangeCache} gets its cache by *being* a `RemoteFile`, so
 * for as long as that was the only entry point, local paths and blobs got no
 * caching at all. Nothing in the cache is about HTTP, so this wraps whatever it
 * is given instead.
 *
 * `key` namespaces this file's bytes in the module-global cache, so it has to
 * identify the underlying bytes: a path or a URL for something with a stable
 * name, and something instance-unique for a Blob, which has no name to key on.
 * Two wrappers sharing a key share bytes, which is right for two handles on
 * one path and wrong for two unrelated blobs.
 */
export class CachedFilehandle implements GenericFilehandle {
  // explicit fields rather than constructor parameter properties, which node's
  // type stripper cannot erase — `erasableSyntaxOnly` bans them
  private inner: GenericFilehandle
  private key: string

  /**
   * The wrapped handle's address, **not** `key`. The two differ exactly where it
   * matters: `key` has to be unique per file and so is invented for a Blob
   * (`blob://<some id>`), which is not an address anyone can go and look at.
   * Delegating means a wrapper is as honest as what it wraps — a Blob's is
   * undefined, and a caller naming a stuck read says nothing rather than showing
   * an id it made up. See {@link GenericFilehandle.source}.
   */
  public get source() {
    return this.inner.source
  }

  constructor(inner: GenericFilehandle, key: string) {
    // the inner read would plan against the request the outer one is waiting
    // on it to answer, and wait on itself, however many wrappers down it is
    let wrapped = inner
    while (wrapped instanceof CachedFilehandle && wrapped.key !== key) {
      wrapped = wrapped.inner
    }
    if (
      wrapped instanceof CachedFilehandle ||
      (wrapped instanceof RemoteFileWithRangeCache && wrapped.source === key)
    ) {
      throw new TypeError(
        `CachedFilehandle cannot wrap a handle that caches under the same key, ${key}`,
      )
    }
    this.inner = inner
    this.key = key
  }

  async read(
    length: number,
    position: number,
    opts: FilehandleOptions = {},
  ): Promise<Uint8Array<ArrayBuffer>> {
    assertReadArgs(this.key, length, position)
    if (length === 0) {
      return new Uint8Array(0)
    }
    return getCachedRange(
      this.key,
      position,
      length,
      opts.signal,
      // everything the caller passed reaches the inner handle, since it may
      // be a filehandle for which `headers` and `overrides` mean something —
      // a RemoteFile, or one of its subclasses. Only the signal is replaced:
      // the request is shared, and outlives any one reader of it
      async (start, end, signal) => ({
        bytes: await this.inner.read(end - start + 1, start, {
          ...opts,
          signal,
        }),
      }),
      // an inner handle with a cache takes a slot for its own requests, and
      // twenty reads holding one here would leave none for it to take
      this.inner instanceof CachedFilehandle ||
        this.inner instanceof RemoteFileWithRangeCache
        ? () => undefined
        : undefined,
    )
  }

  // Whole-file reads bypass the cache: they are one pass over bytes the caller
  // is about to hold in full anyway, so caching them would double the peak for
  // no reuse. This is what `RemoteFile.readFile` does too.
  readFile(options?: ReadFileOptions): Promise<Uint8Array<ArrayBuffer>>
  readFile(options: ReadFileTextOptions): Promise<string>
  readFile(
    options?: ReadFileOptions | ReadFileTextOptions,
  ): Promise<Uint8Array<ArrayBuffer> | string> {
    return typeof options === 'string'
      ? this.inner.readFile(options)
      : this.inner.readFile(options)
  }

  // annotated rather than inferred: the `--module commonjs` pass cannot name
  // `Stats` from the inferred type and fails the build (TS2883)
  async stat(): Promise<Stats> {
    const before = clearCount()
    const stats = await this.inner.stat()
    // A `RemoteFile` answers `{ size: 0 }` when it cannot see Content-Range,
    // and recording that would empty every read. Nor is a size from before a
    // clear recorded: it may be of the file the clear was called to forget
    if (
      clearCount() === before &&
      (stats.size > 0 || stats.mtimeMs !== undefined)
    ) {
      recordSize(this.key, stats.size)
    }
    return stats
  }

  close() {
    return this.inner.close()
  }
}
