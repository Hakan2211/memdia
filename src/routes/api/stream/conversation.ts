/**
 * SSE Streaming Conversation Endpoint
 * Streams AI responses with audio chunks for real-time voice conversation
 */

import { createFileRoute } from '@tanstack/react-router'
import { auth } from '../../../lib/auth'
import { prisma } from '../../../db'
import { streamChatCompletion } from '../../../server/services/openrouter.service'
import { streamSpeech } from '../../../server/services/falai-streaming.service'
import { resolveVoice } from '../../../lib/voices'
import {
  buildReflectionContext,
  buildReflectionSystemPrompt,
} from '../../../lib/prompts/reflection'
import {
  createAudioTagStreamFilter,
  stripAudioTags,
  toTtsLanguageCode,
} from '../../../lib/audio-tags'
import {
  getRecallBlock,
  scheduleRecallSearch,
} from '../../../server/recall.internal'
import { getGeneration, setGeneration } from './cancel'
import type { ChatMessage } from '../../../server/services/openrouter.service'
import type { AIPersonality, Language } from '../../../types/voice-session'

// ==========================================
// Sentence Detection
// ==========================================

const SENTENCE_ENDINGS = /[.!?]+(?:\s|$)/

function extractSentences(text: string): [Array<string>, string] {
  const sentences: Array<string> = []
  let remaining = text

  let match: RegExpExecArray | null
  while ((match = SENTENCE_ENDINGS.exec(remaining)) !== null) {
    const sentenceEnd = match.index + match[0].length
    const sentence = remaining.slice(0, sentenceEnd).trim()
    if (sentence.length > 0) {
      sentences.push(sentence)
    }
    remaining = remaining.slice(sentenceEnd)
    SENTENCE_ENDINGS.lastIndex = 0
  }

  return [sentences, remaining.trim()]
}

// ==========================================
// SSE Route Handler
// ==========================================

export const Route = createFileRoute('/api/stream/conversation')({
  server: {
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        const startTime = Date.now()

        // Authenticate user
        const session = await auth.api.getSession({ headers: request.headers })
        if (!session?.user) {
          return new Response('Unauthorized', { status: 401 })
        }

        // Parse request body
        let body: {
          sessionId: string
          userMessage: string
          userTurnId?: string
        }
        try {
          body = await request.json()
        } catch {
          return new Response('Invalid JSON body', { status: 400 })
        }

        const { sessionId, userMessage, userTurnId } = body

        if (!sessionId || !userMessage) {
          return new Response('Missing sessionId or userMessage', {
            status: 400,
          })
        }

        // Conversations are stored as ReflectionSession rows. (Legacy 3-minute
        // VoiceSessions are read-only archives and never stream.)
        const activeSession = await prisma.reflectionSession.findFirst({
          where: {
            id: sessionId,
            userId: session.user.id,
            status: 'active',
          },
          include: {
            turns: {
              orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
            },
          },
        })

        if (!activeSession) {
          return new Response('Session not found', { status: 404 })
        }

        // Get user preferences
        const preferences = await prisma.userPreferences.findUnique({
          where: { userId: session.user.id },
        })

        const personality = (preferences?.aiPersonality ||
          'empathetic') as AIPersonality
        const userLanguage = (preferences?.language || 'en') as Language
        // Voice snapshotted at session start (fallback: current preference)
        const ttsVoice = resolveVoice(
          userLanguage,
          activeSession.ttsVoice ?? preferences?.voice,
        )

        const sessionTurns = activeSession.turns.map((t) => ({
          speaker: t.speaker as 'user' | 'ai',
          text: t.text,
        }))

        // System prompt enriched with the memory brief built from past
        // conversations at session start (null for first-timers).
        const systemPrompt = buildReflectionSystemPrompt(
          personality,
          session.user.name || undefined,
          userLanguage,
          activeSession.contextBrief ?? null,
        )
        const conversationHistory = buildReflectionContext(sessionTurns)

        // Mid-conversation recall: past moments related to what they've been
        // saying, found by searches triggered on EARLIER turns (so this reply
        // never waits on an embedding call). Placed right before the latest
        // message so the system prompt + history prefix stays stable.
        const recallBlock = getRecallBlock(activeSession.id, session.user.id)

        const messages: Array<ChatMessage> = [
          { role: 'system', content: systemPrompt },
          ...conversationHistory,
          ...(recallBlock
            ? [{ role: 'system' as const, content: recallBlock }]
            : []),
          { role: 'user', content: userMessage },
        ]

        // Search for the NEXT reply in the background.
        const previousUserMessage = [...sessionTurns]
          .reverse()
          .find((t) => t.speaker === 'user')?.text
        scheduleRecallSearch({
          sessionId: activeSession.id,
          userId: session.user.id,
          userMessage,
          previousUserMessage,
        })

        // Save user turn first
        const lastTurn = activeSession.turns[activeSession.turns.length - 1]
        const userStartTime = lastTurn
          ? lastTurn.startTime + lastTurn.duration + 0.5
          : 0

        const userTurn = await prisma.reflectionTurn.create({
          data: {
            // Chosen by the browser, so it can tell whether this was saved
            ...(typeof userTurnId === 'string' && { id: userTurnId }),
            sessionId: activeSession.id,
            speaker: 'user',
            text: userMessage,
            audioUrl: null,
            startTime: userStartTime,
            duration: Math.ceil(userMessage.split(' ').length / 2.5),
            order: activeSession.turns.length,
          },
        })

        // Create SSE response stream
        const encoder = new TextEncoder()

        const stream = new ReadableStream({
          async start(controller) {
            // Track controller lifecycle to prevent "Controller is already closed" errors
            let isClosed = false

            const send = (event: string, data: object) => {
              if (isClosed) {
                console.warn(
                  `[SSE Stream] Attempted to send "${event}" after controller closed`,
                )
                return
              }
              try {
                const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
                controller.enqueue(encoder.encode(message))
              } catch (error) {
                console.error(`[SSE Stream] Failed to send "${event}":`, error)
                isClosed = true
              }
            }

            const closeController = () => {
              if (!isClosed) {
                isClosed = true
                try {
                  controller.close()
                } catch (error) {
                  console.warn('[SSE Stream] Controller already closed:', error)
                }
              }
            }

            try {
              console.log(
                `[SSE Stream] Starting for session ${sessionId}, message: "${userMessage.slice(0, 50)}..."`,
              )

              // Set generation ID for this stream (for barge-in cancellation)
              const currentGeneration = getGeneration(sessionId) + 1
              setGeneration(sessionId, currentGeneration)
              console.log(
                `[SSE Stream] Set generation to ${currentGeneration} for session ${sessionId}`,
              )

              send('started', {
                userTurnId: userTurn.id,
                timestamp: Date.now(),
              })

              let accumulatedText = ''
              let processedSentenceCount = 0
              let audioSent = false
              // Raw LLM output, may contain audio tags like [softly]
              let rawText = ''
              // Strips audio tags from live-displayed tokens
              const displayFilter = createAudioTagStreamFilter()
              const ttsLanguageCode = toTtsLanguageCode(userLanguage)
              const audioPromises: Array<Promise<void>> = []

              // Check if this stream has been cancelled (barge-in)
              const isCancelled = () =>
                getGeneration(sessionId) !== currentGeneration

              // Process a complete sentence - generate TTS and stream audio
              const processSentence = async (
                sentence: string,
                index: number,
              ) => {
                // Check for cancellation before starting TTS
                if (isCancelled()) {
                  console.log(
                    `[SSE Stream] Sentence ${index} skipped - cancelled by barge-in`,
                  )
                  return
                }

                const sentenceStart = Date.now()
                console.log(
                  `[SSE Stream] Processing sentence ${index}: "${sentence.slice(0, 40)}..."`,
                )

                try {
                  // Stream TTS for this sentence
                  // Sentence keeps its audio tags - v4 interprets them
                  for await (const chunk of streamSpeech(sentence, {
                    languageCode: ttsLanguageCode,
                    voiceId: ttsVoice.elevenLabsVoice,
                    stability: ttsVoice.stability,
                    similarityBoost: ttsVoice.similarityBoost,
                  })) {
                    // Check for cancellation during TTS streaming
                    if (isCancelled()) {
                      console.log(
                        `[SSE Stream] Sentence ${index} TTS cancelled by barge-in`,
                      )
                      break
                    }

                    if (chunk.type === 'audio_chunk') {
                      audioSent = true
                      send('audio', {
                        sentenceIndex: index,
                        audioBase64: chunk.audioBase64,
                        audioUrl: chunk.audioUrl,
                        contentType: chunk.contentType,
                        text: stripAudioTags(sentence),
                      })

                      const latency = Date.now() - sentenceStart
                      console.log(
                        `[SSE Stream] Sentence ${index} audio sent (${latency}ms)`,
                      )

                      // Log first audio latency
                      if (index === 0) {
                        const totalLatency = Date.now() - startTime
                        console.log(
                          `[SSE Stream] FIRST AUDIO! Total latency: ${totalLatency}ms`,
                        )
                      }
                    }
                  }
                } catch (error) {
                  console.error(
                    `[SSE Stream] TTS error for sentence ${index}:`,
                    error,
                  )
                  send('error', {
                    message: `TTS failed for sentence ${index}`,
                    sentenceIndex: index,
                  })
                }
              }

              // Stream LLM response
              await new Promise<void>((resolve, reject) => {
                streamChatCompletion(
                  messages,
                  {
                    onToken: (token) => {
                      accumulatedText += token
                      rawText += token

                      // Send text for live display, without audio tags
                      const displayToken = displayFilter.push(token)
                      if (displayToken) send('text', { token: displayToken })

                      // Check for complete sentences
                      const [sentences, remaining] =
                        extractSentences(accumulatedText)

                      for (const sentence of sentences) {
                        // Start TTS for this sentence immediately (parallel)
                        const sentenceIndex = processedSentenceCount
                        const promise = processSentence(sentence, sentenceIndex)
                        audioPromises.push(promise)
                        processedSentenceCount++
                      }

                      accumulatedText = remaining
                    },
                    onComplete: async (_completedText) => {
                      console.log(
                        `[SSE Stream] LLM complete, ${processedSentenceCount} sentences so far`,
                      )

                      const remainingDisplay = displayFilter.flush()
                      if (remainingDisplay)
                        send('text', { token: remainingDisplay })

                      // Tag-free text for storage, transcript and the client
                      const fullText = stripAudioTags(rawText)

                      // Process any remaining text as final sentence
                      if (accumulatedText.trim()) {
                        const promise = processSentence(
                          accumulatedText.trim(),
                          processedSentenceCount,
                        )
                        audioPromises.push(promise)
                        processedSentenceCount++
                      }

                      // Save the AI turn now, not after TTS: audio is already
                      // playing, and the session may end before TTS is done.
                      // If it ended before the text was complete, still save
                      // a reply the user has (partly) heard.
                      let aiTurnId: string | null = null
                      try {
                        const sessionStillExists =
                          await prisma.reflectionSession.findUnique({
                            where: { id: activeSession.id },
                            select: { id: true, status: true },
                          })

                        if (
                          sessionStillExists &&
                          (sessionStillExists.status === 'active' || audioSent)
                        ) {
                          const aiTurn = await prisma.reflectionTurn.create({
                            data: {
                              sessionId: activeSession.id,
                              speaker: 'ai',
                              text: fullText,
                              audioUrl: null,
                              startTime:
                                userStartTime + userTurn.duration + 0.5,
                              duration: Math.ceil(
                                fullText.split(' ').length / 2.5,
                              ),
                              order: activeSession.turns.length + 1,
                            },
                          })
                          aiTurnId = aiTurn.id
                        } else {
                          console.log(
                            '[SSE Stream] Session ended before the reply was heard, skipping AI turn save',
                          )
                        }
                      } catch (dbError) {
                        // Session was likely deleted - log and continue gracefully
                        console.warn(
                          '[SSE Stream] Failed to save AI turn (session may have ended):',
                          dbError instanceof Error
                            ? dbError.message
                            : 'Unknown error',
                        )
                      }

                      // Wait for all TTS to complete
                      await Promise.all(audioPromises)

                      const totalLatency = Date.now() - startTime
                      console.log(
                        `[SSE Stream] Complete! Total: ${totalLatency}ms, Sentences: ${processedSentenceCount}`,
                      )

                      send('done', {
                        fullText,
                        totalSentences: processedSentenceCount,
                        aiTurnId,
                        latencyMs: totalLatency,
                      })

                      resolve()
                    },
                    onError: (error) => {
                      console.error('[SSE Stream] LLM error:', error)
                      send('error', { message: error.message })
                      reject(error)
                    },
                  },
                  // The system prompt (persona + memory brief) is identical on
                  // every turn of the session, so cache it.
                  { cacheSystemPrompt: true },
                )
              })
            } catch (error) {
              console.error('[SSE Stream] Fatal error:', error)
              send('error', {
                message:
                  error instanceof Error ? error.message : 'Stream failed',
              })
            } finally {
              closeController()
            }
          },
        })

        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-store, must-revalidate',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no', // Disable nginx buffering
          },
        })
      },
    },
  },
})
