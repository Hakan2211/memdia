// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDeepgramSTT } from './useDeepgramSTT'

vi.mock('../server/deepgram.fn', () => ({ getDeepgramKeyFn: vi.fn() }))

// Stands in for Deepgram: no network, no cost
class FakeSocket extends EventTarget {
  static OPEN = 1
  static CONNECTING = 0
  static all: Array<FakeSocket> = []
  readyState = 0
  bufferedAmount = 0
  audio: Array<ArrayBuffer> = []
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onerror?: () => void
  onclose?: (event: object) => void
  constructor() {
    super()
    FakeSocket.all.push(this)
  }
  send(data: ArrayBuffer | string) {
    if (typeof data !== 'string') this.audio.push(data)
    else if (data.includes('CloseStream')) {
      this.result('final words', true)
      this.drop()
    }
  }
  close() {
    this.readyState = 2
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  drop() {
    this.readyState = 3
    this.onclose?.({})
    this.dispatchEvent(new Event('close'))
  }
  result(transcript: string, isFinal: boolean) {
    const channel = { alternatives: [{ transcript }] }
    const data = { type: 'Results', is_final: isFinal, channel }
    this.onmessage?.({ data: JSON.stringify(data) })
  }
}

const chunk = (bytes = 8000) => new ArrayBuffer(bytes)

async function start() {
  const heard: Array<string> = []
  const hook = renderHook(() =>
    useDeepgramSTT({ apiKey: 'x', onFinalTranscript: (t) => heard.push(t) }),
  )
  const stt = () => hook.result.current[1]
  await act(async () => {
    const connected = stt().connect()
    FakeSocket.all[0].open()
    await connected
  })
  return { heard, stt }
}

describe('useDeepgramSTT connection loss', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    for (const m of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, m).mockImplementation(() => {})
    FakeSocket.all = []
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('keeps recognized text and sends the audio after reconnecting', async () => {
    const { heard, stt } = await start()
    const missed = [chunk(), chunk()]
    await act(async () => {
      FakeSocket.all[0].result('half a sentence', false)
      FakeSocket.all[0].drop()
      missed.forEach((c) => stt().sendAudio(c))
      await vi.advanceTimersByTimeAsync(600)
      FakeSocket.all[1].open()
    })
    expect(heard).toEqual(['half a sentence'])
    expect(FakeSocket.all[1].audio).toEqual(missed)
  })

  it('keeps retrying until the network is back', async () => {
    const { stt } = await start()
    await act(async () => {
      FakeSocket.all[0].drop()
      for (let i = 1; i <= 4; i++) {
        await vi.advanceTimersByTimeAsync(5000)
        FakeSocket.all[i].onerror?.()
        FakeSocket.all[i].drop()
      }
      stt().sendAudio(chunk())
      await vi.advanceTimersByTimeAsync(5000)
      FakeSocket.all[5].open()
    })
    expect(FakeSocket.all[5].audio).toHaveLength(1)
  })

  it('replaces a stalled socket and resends what it never sent', async () => {
    const { stt } = await start()
    await act(async () => {
      const socket = FakeSocket.all[0]
      for (let i = 0; i < 21; i++) {
        socket.bufferedAmount += 8000
        stt().sendAudio(chunk())
      }
      await vi.advanceTimersByTimeAsync(600)
      FakeSocket.all[1].open()
    })
    expect(FakeSocket.all[1].audio).toHaveLength(21)
  })

  it('finish() returns the last words and does not reconnect', async () => {
    const { heard, stt } = await start()
    await act(async () => {
      await stt().finish()
      await vi.advanceTimersByTimeAsync(20000)
    })
    expect(heard).toEqual(['final words'])
    expect(FakeSocket.all).toHaveLength(1)
  })

  it('finish() during an outage still transcribes the buffered audio', async () => {
    const { heard, stt } = await start()
    await act(async () => {
      FakeSocket.all[0].drop()
      stt().sendAudio(chunk())
      const done = stt().finish()
      await vi.advanceTimersByTimeAsync(600)
      FakeSocket.all[1].open()
      await vi.advanceTimersByTimeAsync(200)
      await done
    })
    expect(FakeSocket.all[1].audio).toHaveLength(1)
    expect(heard).toEqual(['final words'])
  })
})
