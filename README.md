# @gmod/range-cache-filehandle

[![NPM version](https://img.shields.io/npm/v/@gmod/range-cache-filehandle.svg?style=flat-square)](https://npmjs.org/package/@gmod/range-cache-filehandle)
![Build Status](https://img.shields.io/github/actions/workflow/status/GMOD/range-cache-filehandle/publish.yml?branch=main)

A filehandle that caches the byte ranges it reads from a remote file and merges
nearby reads, so a parser's many small reads become a few HTTP requests.

Parsers for indexed genomics formats such as BAM, CRAM, tabix and bigWig make
many small reads close to each other, and each one is normally a separate
request. `RemoteFileWithRangeCache` replaces the `RemoteFile` a parser reads
from. It merges nearby reads into one request and keeps the bytes for the next
query.

We fetched all of chr1 from a 69 GB `.hic` file over the public internet with
each filehandle:

| filehandle                 | time   | HTTP requests |
| -------------------------- | ------ | ------------- |
| `RemoteFile`               | 24.0 s | 225           |
| `RemoteFileWithRangeCache` | 1.8 s  | 45            |

[docs/optimizations.md](docs/optimizations.md) has the details of this
measurement and results for other formats.

## Install

```sh
npm install @gmod/range-cache-filehandle
```

## Usage

`RemoteFileWithRangeCache` takes the same arguments as `RemoteFile` from
[generic-filehandle2](https://github.com/GMOD/generic-filehandle2). Pass one to
a parser for the data file and another for its index:

```js
import { RemoteFileWithRangeCache } from '@gmod/range-cache-filehandle'
import { TabixIndexedFile } from '@gmod/tabix'

const url = 'https://example.com/file.vcf.gz'
const vcf = new TabixIndexedFile({
  filehandle: new RemoteFileWithRangeCache(url),
  tbiFilehandle: new RemoteFileWithRangeCache(`${url}.tbi`),
})
```

You can also read from it directly:

```js
const file = new RemoteFileWithRangeCache(url)
const bytes = await file.read(1000, 5000) // length, then position
```

### Local files and Blobs

`CachedFilehandle` puts the same cache in front of any other filehandle. Its
second argument is a cache key that must be different for each file, because
handles with the same key share bytes:

```js
import { CachedFilehandle } from '@gmod/range-cache-filehandle'
import { LocalFile } from 'generic-filehandle2'

const path = '/data/file.bam'
const file = new CachedFilehandle(new LocalFile(path), `file://${path}`)
```

A local file has no HTTP requests to save, so the cache only helps there when
the same regions are read again.

## How reads become requests

<img src="docs/img/extents.svg" alt="Six reads issued together become two requests. Nearby reads share one request, a cached read sends none, a partly cached read requests only the missing bytes, and a read whose bytes are already on their way waits for that request." width="848">

- **Merging.** When reads are issued without an `await` between them, missing
  ranges within 64 KiB of each other share one request.
- **Reading ahead.** A missing range shorter than 64 KiB is extended to 64 KiB,
  because a parser usually reads the next block soon.
- **Sharing.** Reads that need the same bytes at the same time wait on one
  request.
- **Eviction.** The cache holds up to 256 MiB. It drops the least recently used
  bytes when full, and any bytes unread for 15 minutes.
- **Limiting.** At most 20 requests run at a time per origin, and the rest
  queue.

[docs/dataflow.md](docs/dataflow.md) follows one read through each step, and
[docs/tuning.md](docs/tuning.md) gives the measurements behind the numbers.

## Server requirements

- The server must support range requests. A `200` response to a range request is
  an error, because it contains the whole file.
- A cross-origin server must send `Access-Control-Allow-Origin`. It must also
  send `Access-Control-Expose-Headers: Content-Range`. Without that header the
  browser hides the file size, and `stat()` throws.

## Cache scope, errors and aborts

- **All filehandles in a page share one cache.** Each worker has a separate
  cache with a separate 256 MiB limit.
- **The URL is the cache key.** Two handles on one URL share bytes even if their
  headers or `fetch` differ. If a file changes in place, call
  `clearCacheFor(url)` before reading it again.
- **Failed requests are not retried.** The error message gives the likely cause,
  such as CORS, mixed content or missing range support.
- **A request fails if the server sends no response for 30 seconds.** A download
  that has started can take any length of time.
- **A shared request is cancelled once all of its readers abort.** To make a
  read cancellable, pass an `AbortSignal` as `opts.signal`. One reader without a
  signal keeps the request running.
- **`readFile()` skips the cache.** The caller receives the whole file, so
  caching it would double the peak memory.

## Managing the cache

| function               | effect                                                          |
| ---------------------- | --------------------------------------------------------------- |
| `setCacheLimit(bytes)` | changes the 256 MiB limit                                       |
| `cachedBytes()`        | returns the number of bytes the cache holds                     |
| `sweepIdleCache()`     | drops bytes unread for 15 minutes without waiting for the timer |
| `clearCacheFor(key)`   | drops one file, by its URL or `CachedFilehandle` key            |
| `clearCache()`         | drops every file                                                |

The other limits are exported as read-only constants, listed in
[docs/tuning.md](docs/tuning.md).

## Documentation

- [docs/api.md](docs/api.md): every export
- [docs/dataflow.md](docs/dataflow.md): how a read flows through the cache
- [docs/optimizations.md](docs/optimizations.md): what reduces the request
  count, with benchmarks
- [docs/sharing.md](docs/sharing.md): shared requests, aborts and cache keys
- [docs/tuning.md](docs/tuning.md): the constants and their measurements
- [docs/errors.md](docs/errors.md): what each failure reports

The parsers also cache what they parse, in memory separate from this cache:
[@gmod/bam](https://github.com/GMOD/bam-js/blob/main/docs/caching.md),
[@gmod/cram](https://github.com/GMOD/cram-js/blob/main/docs/memory.md),
[@gmod/tabix](https://github.com/GMOD/tabix-js/blob/main/docs/caching.md),
[@gmod/bbi](https://github.com/GMOD/bbi-js/blob/main/docs/concurrency.md).

## Upgrading from 1.x

- `setChunkCacheLimit(bytes)` is now `setCacheLimit(bytes)`, and the limit is
  exact bytes rather than whole 256 KiB chunks.
- `CHUNK_SIZE` and `MAX_CACHE_ENTRIES` are gone; `MIN_REQUEST`, `PIECE_SIZE` and
  `CACHE_LIMIT` replace them.
- A `200` to a range request is an error even when the request started at byte
  0, and a 416 with no readable length bounds the file at the start of its
  range. Both assume a server that supports ranges.
- `CachedFilehandle` refuses an inner handle that caches under the same key.
- A request goes out one microtask after the read that needs it.

## Background

JBrowse 2 contained this code as
`@jbrowse/core/util/io/RemoteFileWithRangeCache`. We extracted it so that
parsers can use it without depending on `@jbrowse/core`.

The package replaces
[http-range-fetcher](https://github.com/rbuels/http-range-fetcher), which merges
the requests made in the last 100 ms. This package merges the reads issued in
one microtask turn, so no read waits on a timer, and it passes an `AbortSignal`
through to the network request.

## License

MIT
