/**
 * Transcript helpers for conversation turns
 */

interface TimedTurn {
  speaker: string
  duration: number
  createdAt: Date | string
}

/**
 * Seconds from the start of the conversation at which each turn began.
 *
 * Uses the real save time. The stored `startTime` only adds up estimated
 * speaking times without any pauses, so it falls further behind the longer the
 * conversation gets (and makes a complete transcript look cut off).
 */
export function getTurnStartTimes(
  turns: Array<TimedTurn>,
  session: { createdAt: Date | string; totalUserSpeakingTime: number },
): Array<number> {
  const sessionStart = new Date(session.createdAt).getTime()
  let previous = 0
  return turns.map((turn) => {
    const savedAt = (new Date(turn.createdAt).getTime() - sessionStart) / 1000
    // User turns are saved when they finish speaking, AI turns when the reply
    // starts playing
    const start = turn.speaker === 'user' ? savedAt - turn.duration : savedAt
    previous = Math.max(
      previous,
      Math.min(start, session.totalUserSpeakingTime),
    )
    return previous
  })
}

export interface UnsavedMessage {
  /** Client-generated turn id, so a message is never saved twice */
  id: string
  text: string
  /** How long ago it was said */
  ageMs: number
}

interface SavedTurn {
  id: string
  speaker: string
  order: number
  startTime: number
  duration: number
  createdAt: Date
}

/**
 * Turns to add for user messages the browser never got a confirmation for
 * (failed or interrupted request, or said just before the session ended).
 * Messages that did reach the database are skipped.
 */
export function buildMissingUserTurns(
  savedTurns: Array<SavedTurn>,
  messages: Array<UnsavedMessage>,
  now: number = Date.now(),
) {
  const turns = [...savedTurns]
  const missing = messages
    .filter((m) => m.text.trim() && !savedTurns.some((t) => t.id === m.id))
    .sort((a, b) => b.ageMs - a.ageMs)

  return missing.map((message) => {
    const createdAt = new Date(now - message.ageMs)
    const text = message.text.trim()
    const earlier = turns.filter((t) => t.createdAt <= createdAt)
    const previous = earlier.reduce<SavedTurn | undefined>(
      (last, t) => (!last || t.order >= last.order ? t : last),
      undefined,
    )
    const isLast = earlier.length === turns.length
    const turn = {
      id: message.id,
      speaker: 'user',
      text,
      startTime: previous ? previous.startTime + previous.duration + 0.5 : 0,
      duration: Math.ceil(text.split(/\s+/).length / 2.5),
      // In the middle: same order as the turn before it, createdAt decides.
      // At the end, after an unanswered user turn: leave a slot for the AI
      // reply that may still be streaming (see api/stream/conversation.ts).
      order: !previous
        ? 0
        : !isLast
          ? previous.order
          : previous.order + (previous.speaker === 'user' ? 2 : 1),
      createdAt,
    }
    turns.push(turn)
    return turn
  })
}
