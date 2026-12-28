import { RemoteFileWithRangeCache } from '../../src/RemoteFileWithRangeCache.ts'
import { clearCache } from '../../src/extentCache.ts'

const URL_KEY = 'https://example.com/reads.bam'
const KiB = 1024
const SIZE = 1024 * KiB

interface Range {
  start: number
  end: number
}

interface Scenario {
  /** lines under the column, saying what the cache did */
  outcome: string[]
  reads: Range[]
  /** what an earlier read left in the cache, or has in flight */
  held?: Range & { inFlight?: boolean }
}

const range = (start: number, length: number): Range => ({
  start: start * KiB,
  end: (start + length) * KiB,
})

const COLUMN = 176 * KiB

// One column each, side by side in one file and more than MIN_REQUEST apart, so
// no request spans two columns
const SCENARIOS: Scenario[] = [
  {
    outcome: ['Nearby reads share', 'one request that', 'also reads ahead'],
    reads: [range(16, 20), range(48, 20), range(80, 20)],
  },
  {
    outcome: ['A cached read', 'sends no request'],
    held: range(192, 144),
    reads: [range(228, 72)],
  },
  {
    outcome: ['A partly cached read', 'requests the part', 'that is missing'],
    held: range(368, 72),
    reads: [range(400, 112)],
  },
  {
    outcome: ['A read of bytes already', 'requested waits for', 'that request'],
    held: { ...range(544, 144), inFlight: true },
    reads: [range(580, 72)],
  },
]

/**
 * Run the reads the diagram draws, and report the range headers the cache
 * sent for them, so the drawing shows what the cache does.
 */
async function observeReads() {
  clearCache()
  const requests: Range[] = []
  const releases: (() => void)[] = []
  let stall = false

  const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
    const header = new Headers(init?.headers).get('range')
    const match = header ? /bytes=(\d+)-(\d+)/.exec(header) : null
    if (!match) {
      throw new Error(`the diagram's read sent no range header: ${header}`)
    }
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), SIZE - 1)
    requests.push({ start, end: end + 1 })
    if (stall) {
      await new Promise<void>(resolve => {
        releases.push(resolve)
      })
    }
    return new Response(new Uint8Array(end - start + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${SIZE}` },
    })
  }

  const file = new RemoteFileWithRangeCache(URL_KEY, { fetch })
  const read = ({ start, end }: Range) => file.read(end - start, start)
  const turn = () => new Promise(resolve => setTimeout(resolve, 0))
  const held = SCENARIOS.flatMap(s => s.held ?? [])

  await Promise.all(held.filter(h => !h.inFlight).map(read))
  stall = true
  const others = held.filter(h => h.inFlight).map(read)
  await turn()
  if (releases.length !== others.length) {
    throw new Error('the other read was meant to still be in flight')
  }
  stall = false

  const before = requests.length
  const reads = SCENARIOS.flatMap(s => s.reads).map(read)
  await turn()
  const sent = requests.slice(before)
  for (const release of releases) {
    release()
  }
  await Promise.all([...reads, ...others])
  return sent
}

const LABELS = 132
const WIDTH = LABELS + (COLUMN * SCENARIOS.length) / KiB + 12
const HEIGHT = 324
const TOP = 52
const BAR = 30
const READS_Y = 78
const HELD_Y = 136
const SENT_Y = 194
const OUTCOME_Y = 262

const INK = '#24292f'
const MUTED = '#57606a'
const BLUE = { fill: '#ddf4ff', stroke: '#0969da' }
const YELLOW = { fill: '#fff8c5', stroke: '#9a6700' }
const GREEN = { fill: '#dafbe1', stroke: '#1a7f37' }
const AHEAD = { fill: 'white', stroke: GREEN.stroke }

const at = (position: number) => LABELS + position / KiB

export async function buildExtentsSvg() {
  const requests = await observeReads()
  const readCount = SCENARIOS.flatMap(s => s.reads).length
  const headline = `${readCount} reads, ${requests.length} requests`
  const parts: string[] = []
  const add = (...lines: string[]) => parts.push(...lines)

  const text = (
    x: number,
    y: number,
    content: string,
    { size = 13, fill = INK, anchor = 'start', weight = 'normal' } = {},
  ) => {
    add(
      `  <text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-weight="${weight}">${content}</text>`,
    )
  }
  const bar = (
    { start, end }: Range,
    y: number,
    { fill, stroke }: typeof BLUE,
    label = '',
    dashed = false,
  ) => {
    const width = at(end) - at(start)
    add(
      `  <rect x="${at(start)}" y="${y}" width="${width}" height="${BAR}" rx="3" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${dashed ? ' stroke-dasharray="5 3"' : ''}/>`,
    )
    if (label) {
      text(at(start) + width / 2, y + 20, label, {
        fill: stroke,
        anchor: 'middle',
      })
    }
  }
  const rowLabel = (y: number, title: string, detail: string) => {
    text(12, y + 13, title, { weight: 'bold' })
    text(12, y + 29, detail, { size: 12, fill: MUTED })
  }

  add(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}"`,
    '     font-family="Helvetica, Arial, sans-serif" role="img"',
    `     aria-label="${headline}: ${SCENARIOS.map(s => s.outcome.join(' ')).join('; ')}">`,
    '  <!-- Generated by scripts/diagrams/extents.ts — do not edit. Every request',
    '       here was observed by running the real cache. Regenerate: pnpm diagrams -->',
    `  <rect width="${WIDTH}" height="${HEIGHT}" rx="6" fill="white"/>`,
  )
  text(12, 30, headline, { size: 18, weight: 'bold' })
  text(WIDTH - 12, 30, 'position in the file →', {
    size: 12,
    fill: MUTED,
    anchor: 'end',
  })

  SCENARIOS.forEach(({ outcome, reads, held }, i) => {
    const left = i * COLUMN
    const column = { start: left, end: left + COLUMN }
    const middle = at(left + COLUMN / 2)
    add(
      `  <rect x="${at(left) + 4}" y="${TOP}" width="${COLUMN / KiB - 8}" height="${HEIGHT - TOP - 12}" rx="6" fill="#f6f8fa"/>`,
    )
    for (const read of reads) {
      bar(read, READS_Y, BLUE, reads.length === 1 ? 'read' : '')
    }
    if (held) {
      bar(
        held,
        HELD_Y,
        YELLOW,
        held.inFlight ? 'requested' : 'cached',
        held.inFlight,
      )
    }
    const sent = requests.filter(
      r => r.start >= column.start && r.end <= column.end,
    )
    const wantedEnd = Math.max(...reads.map(r => r.end))
    for (const request of sent) {
      const wanted = { ...request, end: Math.min(request.end, wantedEnd) }
      bar(wanted, SENT_Y, GREEN, 'request')
      if (request.end > wantedEnd) {
        bar({ start: wantedEnd, end: request.end }, SENT_Y, AHEAD, 'ahead')
      }
    }
    if (sent.length === 0) {
      text(middle, SENT_Y + 20, 'none', { fill: MUTED, anchor: 'middle' })
    }
    outcome.forEach((line, n) => {
      text(middle, OUTCOME_Y + n * 17, line, { anchor: 'middle' })
    })
  })

  rowLabel(READS_Y, 'Your reads', 'issued together')
  rowLabel(HELD_Y, 'Earlier reads', 'cached or requested')
  rowLabel(SENT_Y, 'New requests', 'sent to the server')
  add('</svg>', '')
  return parts.join('\n')
}
