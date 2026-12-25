/**
 * Conversation by Date Route
 * View a specific day's conversation (image, summary, insights, transcript)
 */

import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { format, parseISO } from 'date-fns'
import { ArrowLeft, Clock, MessageCircle, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '../../components/ui/button'
import {
  deleteReflectionFn,
  getReflectionByDateFn,
} from '../../server/reflection.fn'
import { processReflectionFn } from '../../server/reflection-conversation.fn'
import { getSessionInsightsFn } from '../../server/extraction.fn'
import { getTurnStartTimes } from '../../lib/transcript'
import { MoodBadge } from '../../components/insights/mood-badge'
import { TopicList } from '../../components/insights/topic-pill'
import type {
  ReflectionSession,
  ReflectionTurn,
} from '../../types/voice-session'
import type { Mood } from '../../types/insights'

export const Route = createFileRoute('/_app/conversations/$date')({
  component: ReflectionByDate,
})

function ReflectionByDate() {
  const { date } = Route.useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)

  // Fetch reflection for this date
  const {
    data: session,
    isLoading,
    error,
  } = useQuery({
    queryKey: ['reflection', 'date', date],
    queryFn: () => getReflectionByDateFn({ data: { date } }),
    // Poll every 2 seconds while session is processing or image is still generating
    refetchInterval: (query) => {
      const data = query.state.data
      if (!data) return false
      if (data.status === 'processing') return 2000
      if (data.imageStatus === 'generating') return 2000
      return false
    },
  })

  // Fetch insights for this session
  const { data: insights } = useQuery({
    queryKey: ['reflection', 'insights', session?.id],
    queryFn: () =>
      session?.id
        ? getSessionInsightsFn({ data: { sessionId: session.id } })
        : null,
    enabled: !!session?.id && session?.status === 'completed',
  })

  // Track if we've already tried processing this session
  const hasTriedProcessing = useRef(false)

  // Retry processing mutation for stuck sessions
  const retryProcessingMutation = useMutation({
    mutationFn: (sessionId: string) =>
      processReflectionFn({ data: { sessionId } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['reflection', 'date', date] })
    },
    onError: (error) => {
      console.error('Failed to process reflection:', error)
    },
  })

  // Auto-retry when session is stuck in processing
  useEffect(() => {
    if (
      session?.status === 'processing' &&
      !hasTriedProcessing.current &&
      !retryProcessingMutation.isPending
    ) {
      hasTriedProcessing.current = true
      console.log('[Detail] Session stuck in processing, retrying...')
      retryProcessingMutation.mutate(session.id)
    }
  }, [session?.status, session?.id, retryProcessingMutation])

  // Delete mutation
  const deleteMutation = useMutation({
    mutationFn: (sessionId: string) =>
      deleteReflectionFn({ data: { sessionId } }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['reflections'] })
      toast.success('Conversation deleted', {
        description: 'Your conversation has been permanently deleted.',
      })
      navigate({ to: '/conversations' })
    },
    onError: (error) => {
      console.error('Failed to delete reflection:', error)
      toast.error('Failed to delete conversation', {
        description:
          error instanceof Error ? error.message : 'Please try again.',
      })
    },
  })

  const handleDelete = () => {
    if (session) {
      deleteMutation.mutate(session.id)
    }
    setShowDeleteConfirm(false)
  }

  const parsedDate = parseISO(date)

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent mx-auto" />
          <p className="mt-4 text-muted-foreground">Loading conversation...</p>
        </div>
      </div>
    )
  }

  if (error || !session) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center">
          <p className="text-muted-foreground">
            No conversation found for this date.
          </p>
          <Button
            variant="link"
            onClick={() => navigate({ to: '/conversations' })}
            className="mt-4"
          >
            <ArrowLeft className="mr-2 h-4 w-4" />
            Back to conversations
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="p-8 max-w-2xl mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-8">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate({ to: '/conversations' })}
        >
          <ArrowLeft className="mr-2 h-4 w-4" />
          Back
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setShowDeleteConfirm(true)}
          className="text-red-600 hover:text-red-700 hover:bg-red-50"
        >
          <Trash2 className="mr-2 h-4 w-4" />
          Delete
        </Button>
      </div>

      {/* Date Header */}
      <div className="text-center mb-8">
        <div className="inline-flex items-center justify-center h-16 w-16 rounded-full bg-[#7e9ec9]/10 dark:bg-[#7e9ec9]/20 mb-4">
          <MessageCircle className="h-8 w-8 text-[#7e9ec9]" />
        </div>
        <p className="text-sm text-muted-foreground uppercase tracking-wider">
          {format(parsedDate, 'EEEE')}
        </p>
        <h1 className="text-2xl font-light">
          {format(parsedDate, 'MMMM d, yyyy')}
        </h1>
        <div className="mt-2 flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Clock className="h-4 w-4" />
          <span>
            {Math.floor(session.totalUserSpeakingTime / 60)}:
            {String(session.totalUserSpeakingTime % 60).padStart(2, '0')}
          </span>
          <SessionStatusBadge status={session.status} />
        </div>

        {/* Mood and Topics */}
        {insights &&
          (insights.mood ||
            (insights.topics && insights.topics.length > 0)) && (
            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              {insights.mood && (
                <MoodBadge mood={insights.mood.mood as Mood} size="md" />
              )}
              {insights.topics && insights.topics.length > 0 && (
                <TopicList
                  topics={insights.topics.map((t) => t.topic)}
                  maxVisible={4}
                  size="sm"
                />
              )}
            </div>
          )}

        {/* Thinkers, books and concepts explored */}
        {insights && insights.references.length > 0 && (
          <p className="mx-auto mt-3 max-w-xl text-center text-xs text-muted-foreground">
            <span className="font-medium">Explored: </span>
            {insights.references.map((r) => r.name).join(' · ')}
          </p>
        )}
      </div>

      {/* View Full Insights Link */}
      {insights && session.status === 'completed' && (
        <div className="mb-6 text-center">
          <Link
            to="/insights"
            className="text-sm text-[#7e9ec9] hover:text-[#5a7ba6] hover:underline"
          >
            View full insights
          </Link>
        </div>
      )}

      {/* Reflection Image - with skeleton only while actively generating */}
      {(session.imageUrl ||
        session.status === 'processing' ||
        session.imageStatus === 'generating') && (
        <div className="mb-8">
          {session.imageUrl ? (
            <img
              src={session.imageUrl}
              alt="Conversation"
              className="w-full rounded-xl shadow-lg"
            />
          ) : (
            <div className="aspect-square bg-muted animate-pulse rounded-xl flex flex-col items-center justify-center">
              <div className="h-12 w-12 rounded-full border-4 border-primary/30 border-t-primary animate-spin mb-4" />
              <span className="text-muted-foreground text-sm">
                Creating your conversation image...
              </span>
            </div>
          )}
        </div>
      )}

      {/* Summary - with skeleton while processing */}
      <div className="mb-8">
        <h2 className="text-lg font-semibold mb-3">Summary</h2>
        {session.summaryText ? (
          <div className="prose prose-sm prose-zinc dark:prose-invert">
            {session.summaryText.split('\n\n').map((paragraph, i) => (
              <p key={i}>{paragraph}</p>
            ))}
          </div>
        ) : session.status === 'processing' ? (
          <div className="space-y-3">
            <div className="h-4 bg-muted animate-pulse rounded w-full" />
            <div className="h-4 bg-muted animate-pulse rounded w-11/12" />
            <div className="h-4 bg-muted animate-pulse rounded w-4/5" />
            <div className="h-4 bg-muted animate-pulse rounded w-full" />
            <div className="h-4 bg-muted animate-pulse rounded w-3/4" />
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">
            No summary available for this conversation.
          </p>
        )}
      </div>

      {/* Transcript */}
      {session.turns && session.turns.length > 0 && (
        <div>
          <h2 className="text-lg font-semibold mb-3">Transcript</h2>
          <TranscriptView turns={session.turns} session={session} />
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {showDeleteConfirm && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-background p-6 rounded-lg shadow-xl max-w-md">
            <h3 className="text-lg font-semibold mb-2">
              Delete this conversation?
            </h3>
            <p className="text-muted-foreground mb-4">
              This will permanently delete the transcript and summary. This
              action cannot be undone, and you won&apos;t be able to start
              another conversation that day.
            </p>
            <div className="flex gap-3 justify-end">
              <Button
                variant="outline"
                onClick={() => setShowDeleteConfirm(false)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                onClick={handleDelete}
                disabled={deleteMutation.isPending}
              >
                {deleteMutation.isPending ? 'Deleting...' : 'Delete'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function SessionStatusBadge({ status }: { status: string }) {
  const colors = {
    completed:
      'bg-[#7e9ec9]/10 text-[#7e9ec9] dark:bg-[#7e9ec9]/20 dark:text-[#7e9ec9]',
    processing:
      'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    active: 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400',
    paused: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-400',
  }

  return (
    <span
      className={`px-2 py-0.5 rounded-full text-xs font-medium ${colors[status as keyof typeof colors] || colors.paused}`}
    >
      {status}
    </span>
  )
}

function TranscriptView({
  turns,
  session,
}: {
  turns: Array<ReflectionTurn>
  session: ReflectionSession
}) {
  const startTimes = getTurnStartTimes(turns, session)
  return (
    <div className="space-y-4">
      {turns.map((turn, i) => (
        <div
          key={turn.id}
          className={`flex ${turn.speaker === 'user' ? 'justify-end' : 'justify-start'}`}
        >
          <div
            className={`max-w-[80%] rounded-2xl px-4 py-2 ${
              turn.speaker === 'user' ? 'bg-[#7e9ec9] text-white' : 'bg-muted'
            }`}
          >
            <p className="text-sm">{turn.text}</p>
            <p className="text-xs opacity-70 mt-1">
              {Math.floor(startTimes[i] / 60)}:
              {String(Math.floor(startTimes[i] % 60)).padStart(2, '0')}
            </p>
          </div>
        </div>
      ))}
    </div>
  )
}
