// Decides whether a proposed extras.json can be taken without a person looking at it.
// The weekly check reads web pages, so what it proposes is treated as untrusted: it may only
// add well-formed, plausible events. Anything else is left for a person.
//
//   node accept.mjs extras.json proposed.json     writes extras.json, or exits 1 saying why not

import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const GAMES = ['genshin', 'hsr', 'zzz', 'wuwa', 'nte']
const KEYS = ['game', 'name', 'place', 'signIn', 'start', 'startZone', 'end', 'endZone', 'url']
const WALL = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01]) ([01]\d|2[0-3]):[0-5]\d$/
const DAY = 86_400_000
/** More than this at once is not an ordinary week. */
const MOST_ADDED = 40
/** No event is announced to end further off than this. */
const FURTHEST = 200 * DAY

const isZone = (z) => z === null || (Number.isInteger(z) && z >= -12 && z <= 14)
const when = (wall, zone) => Date.parse(`${wall.replace(' ', 'T')}:00Z`) - (zone ?? 1) * 3_600_000
/** The same entry, whatever order its fields are written in. */
const print = (e) => JSON.stringify(KEYS.map((k) => e[k]))
const same = (e) => `${e.game}|${String(e.name).toLowerCase().replace(/s$/, '')}|${String(e.end).slice(0, 10)}`

function problemWith(e, now) {
  if (typeof e !== 'object' || e === null || Array.isArray(e)) return 'not an entry'
  const extra = Object.keys(e).filter((k) => !KEYS.includes(k))
  if (extra.length) return `unknown field ${extra.join(', ')}`
  if (!GAMES.includes(e.game)) return 'unknown game'
  if (typeof e.name !== 'string' || !e.name.trim() || e.name.length > 80 || /[\u0000-\u001f<>]/.test(e.name)) return 'bad name'
  if (e.place !== undefined && e.place !== 'web' && e.place !== 'irl') return 'bad place'
  if (e.signIn !== undefined && !(Number.isInteger(e.signIn) && e.signIn >= 0 && e.signIn <= 99)) return 'bad signIn'
  if (typeof e.end !== 'string' || !WALL.test(e.end) || !isZone(e.endZone)) return 'bad end'
  if (e.start !== undefined && !(typeof e.start === 'string' && WALL.test(e.start) && isZone(e.startZone))) return 'bad start'
  if (typeof e.url !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(e.url)) return 'the source must be an https link'
  const ends = when(e.end, e.endZone)
  if (!(ends > now)) return 'already over'
  if (ends > now + FURTHEST) return 'ends too far off'
  if (e.start !== undefined && !(when(e.start, e.startZone) < ends)) return 'starts after it ends'
}

/** The new list, or a thrown Error naming every problem. */
export function accept(current, proposed, now) {
  if (!Array.isArray(proposed)) throw new Error('the file is not a list')
  const problems = []
  const offered = new Set(proposed.map(print))
  // What is still running stays exactly as it was. Ended entries may be tidied away.
  for (const e of current) {
    if (when(e.end, e.endZone) > now - DAY && !offered.has(print(e))) problems.push(`"${e.name}" was changed or removed`)
  }
  const known = new Set(current.map(print))
  const added = proposed.filter((e) => !known.has(print(e)))
  if (added.length > MOST_ADDED) problems.push(`${added.length} new entries is too many at once`)
  const taken = new Set(current.map(same))
  for (const e of added) {
    const problem = problemWith(e, now)
    if (problem) problems.push(`"${e?.name}": ${problem}`)
    else if (taken.has(same(e))) problems.push(`"${e.name}" is already listed`)
    else taken.add(same(e))
  }
  if (problems.length) throw new Error(problems.slice(0, 20).join('\n'))
  return proposed
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [currentFile, proposedFile] = process.argv.slice(2)
  try {
    const current = JSON.parse(await readFile(currentFile, 'utf8'))
    const proposed = JSON.parse(await readFile(proposedFile, 'utf8'))
    await writeFile(currentFile, `${JSON.stringify(accept(current, proposed, Date.now()), null, 2)}\n`)
    console.log('accepted')
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
