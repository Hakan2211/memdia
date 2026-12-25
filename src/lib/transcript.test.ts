import { describe, expect, it } from 'vitest'
import { buildMissingUserTurns, getTurnStartTimes } from './transcript'

const start = new Date('2026-12-23T10:00:00Z')
const at = (seconds: number) => new Date(start.getTime() + seconds * 1000)
const turn = (id: string, speaker: string, order: number, seconds: number) => ({
  id,
  speaker,
  order,
  startTime: 0,
  duration: 4,
  createdAt: at(seconds),
})

describe('getTurnStartTimes', () => {
  const session = { createdAt: start, totalUserSpeakingTime: 900 }

  it('uses real times, not accumulated estimates', () => {
    const turns = [turn('a', 'ai', 0, 0), turn('b', 'user', 1, 860)]
    turns.push(turn('c', 'ai', 2, 874))
    expect(getTurnStartTimes(turns, session)).toEqual([0, 856, 874])
  })

  it('never goes backwards or past the end of the conversation', () => {
    const turns = [
      turn('a', 'ai', 0, 10),
      turn('b', 'user', 1, 11),
      turn('c', 'user', 2, 950),
    ]
    expect(getTurnStartTimes(turns, session)).toEqual([10, 10, 900])
  })
})

describe('buildMissingUserTurns', () => {
  const now = at(900).getTime()
  const saved = [turn('g', 'ai', 0, 0), turn('u1', 'user', 1, 20)]

  it('skips messages that were saved after all', () => {
    const messages = [{ id: 'u1', text: 'hello', ageMs: 880_000 }]
    expect(buildMissingUserTurns(saved, messages, now)).toEqual([])
  })

  it('leaves room for a pending AI reply before the last words', () => {
    const messages = [{ id: 'last', text: ' bye now ', ageMs: 0 }]
    const [added] = buildMissingUserTurns(saved, messages, now)
    expect(added).toMatchObject({ id: 'last', text: 'bye now', order: 3 })
  })

  it('puts a failed message where it was said', () => {
    const turns = [...saved, turn('a1', 'ai', 2, 25), turn('u2', 'user', 3, 90)]
    const added = buildMissingUserTurns(
      turns,
      [
        { id: 'last', text: 'the end', ageMs: 0 },
        { id: 'lost', text: 'lost one', ageMs: 850_000 },
      ],
      now,
    )
    const sorted = [...turns, ...added].sort(
      (a, b) => a.order - b.order || +a.createdAt - +b.createdAt,
    )
    expect(sorted.map((t) => t.id)).toEqual([
      'g',
      'u1',
      'a1',
      'lost',
      'u2',
      'last',
    ])
  })
})
