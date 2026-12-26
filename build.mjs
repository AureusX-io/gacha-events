// Collects current game events from community wikis, adds the hand-kept ones in extras.json,
// and writes one events.json for the app. No dependencies: Node 20 or later.
//
//   node build.mjs [output file]
//
// Times are stored as written, "2026-12-28 03:59", with a zone: a number of hours from UTC, or
// null for "server time", which the app turns into a moment using the player's region.

import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** wiki.gg asks for an honest name with a way to get in touch. */
const AGENT = 'gacha-events/1.0 (+https://github.com/AureusX-io/gacha-events)'

const WIKIS = [
  { game: 'genshin', name: 'Genshin Impact Wiki (Fandom)', host: 'genshin-impact.fandom.com', path: '' },
  { game: 'hsr', name: 'Honkai: Star Rail Wiki (Fandom)', host: 'honkai-star-rail.fandom.com', path: '' },
  { game: 'zzz', name: 'Zenless Zone Zero Wiki (Fandom)', host: 'zenless-zone-zero.fandom.com', path: '' },
  { game: 'wuwa', name: 'Wuthering Waves Wiki (wiki.gg)', host: 'wutheringwaves.wiki.gg', path: '' },
  // NTE announces event times in UTC+8 for every server, and its wiki often leaves the zone out.
  // The other games' bare times are server time. (NTE's few server-time events go in extras.json.)
  { game: 'nte', name: 'Neverness to Everness Wiki (Fandom)', host: 'neverness-to-everness.fandom.com', path: '', bareZone: 8 },
]

const DAY = 86_400_000
/** Longer than this is a permanent or yearly thing, not an event to keep an eye on. */
const LONGEST = 120 * DAY
/** How far ahead an event may start and still be listed. */
const AHEAD = 60 * DAY

const pause = (ms) => new Promise((done) => setTimeout(done, ms))

async function ask(host, params) {
  const url = `https://${host}/api.php?${new URLSearchParams({ format: 'json', formatversion: '2', ...params })}`
  await pause(600)
  const res = await fetch(url, { headers: { 'User-Agent': AGENT }, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`${host} answered ${res.status}`)
  const body = await res.json()
  if (body.error) throw new Error(`${host}: ${body.error.info}`)
  return body
}

/** Pages with their source text. Follows "continue" a few times, never without end. */
async function pagesFrom(host, generator, rounds) {
  const pages = new Map()
  let more = {}
  for (let i = 0; more && i < rounds; i++) {
    const body = await ask(host, { action: 'query', prop: 'revisions', rvprop: 'content', rvslots: 'main', ...generator, ...more })
    for (const page of body.query?.pages ?? []) {
      const text = page.revisions?.[0]?.slots?.main?.content
      if (text) pages.set(page.title, text)
    }
    more = body.continue
  }
  return pages
}

/** The newest pages in Category:Events, plus pages that mention this month or the next two. */
async function eventPages(host, now) {
  const month = (n) => {
    const d = new Date(now)
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 7)
  }
  const found = await pagesFrom(host, { generator: 'categorymembers', gcmtitle: 'Category:Events', gcmsort: 'timestamp', gcmdir: 'desc', gcmlimit: '50', gcmtype: 'page' }, 6)
  for (const n of [0, 1, 2]) {
    for (const [title, text] of await pagesFrom(host, { generator: 'search', gsrsearch: month(n), gsrlimit: '50' }, 3)) found.set(title, text)
  }
  return found
}

/** The value of "|key = value" in a page's infobox. */
const field = (text, key) =>
  (text.match(new RegExp(`\\|\\s*${key}\\s*=[ \\t]*([^\\r\\n|}]*)`))?.[1] ?? '').replace(/<!--.*?(-->|$)/g, '').replace(/-->/g, '').trim()

const WALL = /^(\d{4})-(\d\d)-(\d\d)[ T](\d{1,2}):(\d\d)/

/** "2026-12-28 03:59", or undefined. */
function wall(value) {
  const m = WALL.exec(value)
  return m ? `${m[1]}-${m[2]}-${m[3]} ${m[4].padStart(2, '0')}:${m[5]}` : undefined
}

/** null for server time, a number for "GMT+8", undefined for anything else, which is not guessed at. */
function zone(value) {
  if (!value) return null
  const m = /^(?:GMT|UTC)\s*([+-]\d{1,2})$/i.exec(value)
  return m ? Number(m[1]) : undefined
}

/** A name with the punctuation and case taken out, to tell whether two are the same. */
const plain = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

/** A line such as: "Some Other Name" check-in event will be available. Log in for 7 days. */
const aboutAnother = (line, name) => [...line.matchAll(/"([^"]+)"\s+(?:(?:check|log|sign)[ -]?in\s+)?event\b/gi)].some((m) => plain(m[1]) !== plain(name))

/**
 * Whether a page is about a sign-in event, and for how many days: undefined when it is not one,
 * 0 when it is but the page does not say how many.
 */
function signInDays(text, name) {
  // A page can also describe a different event's sign-in, which says nothing about this one.
  const own = text.split('\n').filter((line) => !aboutAnother(line, name)).join('\n')
  const stated = /(?:log(?:ging)?[ -]?in|check[ -]?in|sign[ -]?in)[^.\n]{0,40}?\b(?:total of (\d+|seven)|for (\d+|seven)) days/i.exec(own)
  const marked = /\|\s*(?:type2|group2?)\s*=\s*(?:log-?in|check-?in)\b/i.test(text) || /\bis an? (?:\[\[)?(?:log-?in|check-?in|sign-?in)(?: event)?(?:\]\])? (?:\[\[)?event/i.test(text)
  if (!stated && !marked) return
  const word = stated?.[1] ?? stated?.[2]
  // Without a sentence that says so, the last day in the page's reward table.
  const rows = [...text.matchAll(/(?:caption:Day |\n\|\s*)(\d{1,2})(?=\}|\s*\|\|)/g)].map((m) => Number(m[1]))
  return word ? (word.toLowerCase() === 'seven' ? 7 : Number(word)) : marked && rows.length ? Math.max(...rows) : 0
}

/** A moment close enough for filtering. Server time is counted as UTC+1. */
const near = (at, z) => Date.parse(`${at.replace(' ', 'T')}:00Z`) - (z ?? 1) * 3_600_000

function toEvent(wiki, title, text, now) {
  const end = wall(field(text, 'time_end'))
  const start = wall(field(text, 'time_start'))
  const bare = (z) => (z === null ? (wiki.bareZone ?? null) : z)
  const startZone = bare(zone(field(text, 'time_start_offset')))
  const endZone = bare(zone(field(text, 'time_end_offset')))
  if (!end || endZone === undefined) return
  const ends = near(end, endZone)
  const starts = start && startZone !== undefined ? near(start, startZone) : undefined
  if (ends < now - DAY || (starts !== undefined && (starts > now + AHEAD || ends - starts > LONGEST || ends <= starts))) return
  if (starts === undefined && ends > now + LONGEST) return
  // "Spiral Abyss/2026-12-16" is one run of a repeating page.
  const name = title.replace(/\/\d{4}-\d\d-\d\d.*$/, '').replaceAll('/', ' - ').slice(0, 80)
  const type = field(text, 'type')
  const place = /\bweb\b/i.test(type) ? 'web' : /\b(irl|offline|real[- ]life)\b/i.test(type) ? 'irl' : undefined
  return {
    id: `${wiki.game}/${title}`,
    game: wiki.game,
    name,
    ...(starts !== undefined && { start, startZone }),
    end,
    endZone,
    ...(place && { place }),
    ...(signInDays(text, name) !== undefined && { signIn: signInDays(text, name) }),
    url: `https://${wiki.host}/wiki/${encodeURI(title.replaceAll(' ', '_')).replaceAll('?', '%3F').replaceAll('#', '%23')}`,
  }
}

const here = (file) => fileURLToPath(new URL(file, import.meta.url))
const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fallback
  }
}

async function main() {
  const out = process.argv[2] ?? here('events.json')
  const now = Date.now()
  const before = await readJson(out, { events: [] })
  const events = []
  let failed = 0

  for (const wiki of WIKIS) {
    let found = []
    try {
      found = [...(await eventPages(wiki.host, now))].map(([title, text]) => toEvent(wiki, title, text, now)).filter(Boolean)
    } catch (error) {
      console.error(`${wiki.game}: ${error.message}`)
    }
    // A wiki that cannot be read, or suddenly has nothing, keeps what was collected last time.
    if (!found.length) {
      failed++
      found = before.events.filter((e) => e.id.startsWith(`${wiki.game}/`) && near(e.end, e.endZone) > now - DAY)
    }
    console.log(`${wiki.game}: ${found.length} events (${found.filter((e) => e.place === 'web').length} web)`)
    events.push(...found)
  }

  const extras = await readJson(here('extras.json'), null)
  if (!extras) throw new Error('extras.json could not be read')
  // Last, so that a hand-kept entry wins over the wiki's page for the same thing.
  events.push(...extras.filter((e) => near(e.end, e.endZone) > now - DAY).map((e) => ({ id: `extra/${e.game}/${e.name}`, ...e })))

  if (failed === WIKIS.length) throw new Error('no wiki could be read, nothing written')

  // Two pages for one thing (a banner and its twin, or a wiki page for a hand-kept entry) would
  // show as two identical bars. "Circle Gift" and "Circle Gifts" ending the same day are one.
  const same = new Map(events.map((e) => [`${e.game}|${e.name.toLowerCase().replace(/s$/, '')}|${e.end.slice(0, 10)}`, e]))
  events.splice(0, events.length, ...same.values())
  events.sort((a, b) => a.game.localeCompare(b.game) || a.end.localeCompare(b.end) || a.id.localeCompare(b.id))
  // An unchanged list is not rewritten, so the repository only gets a commit when something is new.
  if (JSON.stringify(before.events) === JSON.stringify(events)) return console.log('no change')
  const sources = WIKIS.map((w) => ({ name: w.name, url: `https://${w.host}` }))
  const file = { version: 1, updated: now, license: 'Wiki data: CC BY-SA, https://creativecommons.org/licenses/by-sa/4.0/', sources, events }
  await writeFile(out, `${JSON.stringify(file, null, 1)}\n`)
  console.log(`wrote ${events.length} events to ${out}`)
}

await main()
