import { useEffect, useSyncExternalStore } from 'react'

import { AuthorInitial, CommentComposer } from './draft-comment'
import { Button } from '@/components/ui/button'
import { Loading } from '@/components/ui/loading'
import { ConversationCard } from './conversation-card'
import { annotationCardBase } from './annotation'
import { cn } from '@/lib/cn'
import type { Conversation, ConversationsModel, Run } from '../../lib/conversations'
import { replyRecipients, resolveMentions } from './mentions'
import { MessageMarkdown } from './message-markdown'

export function Thread({
  conversation: initial,
  model,
}: {
  conversation: Conversation
  model: ConversationsModel
}) {
  useSyncExternalStore(
    (listener) => model.subscribe(listener),
    () => model.version,
    () => model.version,
  )
  const conversation = model.find(initial.id) ?? initial
  const expanded = model.isExpanded(conversation)
  const unread = model.unread(conversation)
  const first = conversation.messages[0]
  const agentName = (run: Run) =>
    model.agents.find((agent) => agent.id === run.participantId)?.name ?? 'Agent'
  const stale =
    conversation.location?.status === 'outdated' || conversation.location?.status === 'missing'

  useEffect(() => {
    if (expanded && unread) void model.markRead(conversation).catch(() => {})
  }, [expanded, unread, model, conversation])

  if (!expanded) {
    return (
      <button
        type="button"
        aria-expanded={false}
        onClick={() => model.setExpanded(conversation.id, true)}
        onPointerDown={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        title={first == null ? undefined : `${model.displayName(first.author)}: ${first.body}`}
        className={cn(
          annotationCardBase,
          'w-[calc(100%-1rem)] cursor-pointer items-center py-1.5 text-left',
        )}
      >
        <AuthorInitial name={first?.author.name ?? ''} className="size-5 text-[11px]" />
        <span className="min-w-0 flex-1 truncate text-[14px]">
          <strong className="font-semibold">
            {first == null ? '' : model.displayName(first.author)}
          </strong>{' '}
          {first?.body}
        </span>
        {unread && (
          <span
            role="img"
            aria-label="Unread"
            className="size-2 shrink-0 rounded-full bg-highlight"
          />
        )}
      </button>
    )
  }

  return (
    <ConversationCard
      messages={[
        ...conversation.messages.flatMap((message) => [
          {
            id: message.id,
            author: model.displayName(message.author),
            createdAt: message.createdAt,
            agent: message.author.kind === 'agent',
            text: message.body,
            message:
              message.author.kind === 'agent' ? (
                <MessageMarkdown body={message.body} />
              ) : (
                message.body
              ),
            after: (
              <div className="flex flex-col gap-2 text-xs">
                {message.author.kind === 'human' &&
                  (message.to ?? []).some(
                    (id) => !resolveMentions(message.body, model.agents).includes(id),
                  ) && (
                    <p className="m-0 text-muted-foreground">
                      To:{' '}
                      {(message.to ?? [])
                        .map((id) =>
                          id === 'all'
                            ? 'all'
                            : (model.agents.find((agent) => agent.id === id)?.name ?? id),
                        )
                        .join(', ')}
                    </p>
                  )}
              </div>
            ),
          },
          ...model.waiting(conversation, message).map((agent) => ({
            id: `agent-${message.id}-${agent.id}`,
            author: agent.name,
            agent: true,
            pending: true,
            text: '',
            message: null,
            after: <Loading label="Waiting" className="m-0 text-xs text-muted-foreground" />,
          })),
          ...latestRuns(conversation.runs ?? [], message.id)
            .filter((run) => run.state !== 'completed' && run.state !== 'running')
            .map((run) => ({
              id: `agent-${message.id}-${run.participantId}`,
              author: agentName(run),
              agent: true,
              pending: true,
              text: '',
              message: null,
              after: (
                <div className="flex flex-col gap-1 text-xs">
                  <p role="status" className="m-0 text-muted-foreground">
                    {run.state[0]!.toUpperCase() + run.state.slice(1)}
                    {run.detail == null || run.detail === '' ? '' : `: ${run.detail}`}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void model.retry(conversation, message, run.participantId)}
                    >
                      Retry
                    </Button>
                  </div>
                </div>
              ),
            })),
        ]),
        ...(conversation.runs ?? [])
          .filter((run) => run.state === 'running')
          .map((run) => {
            const live = model.live.get(run.id)
            return {
              id: `agent-${run.messageId}-${run.participantId}`,
              author: agentName(run),
              agent: true,
              pending: true,
              text: live?.text ?? '',
              message:
                live?.text == null || live.text === '' ? null : (
                  <MessageMarkdown body={live.text} live />
                ),
              after: (
                <div className="flex flex-col gap-1 text-xs">
                  {live?.permission == null && live?.detail ? (
                    <details role="status" className="text-muted-foreground">
                      <summary className="cursor-pointer">{live.activity}…</summary>
                      <code className="mt-1 block font-mono break-all whitespace-pre-wrap">
                        {live.detail}
                      </code>
                    </details>
                  ) : live?.permission != null ? (
                    <p role="status" className="m-0 text-muted-foreground">
                      {live.permission.title}
                    </p>
                  ) : (
                    <Loading
                      label={`${live?.activity ?? 'Writing a reply'}…`}
                      className="m-0 text-muted-foreground"
                    />
                  )}
                  <div className="flex flex-wrap gap-2">
                    {live?.permission?.options.map((option) => (
                      <Button
                        key={option.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          void model.answerPermission(run.id, live.permission!.id, option.id)
                        }
                      >
                        {option.name}
                      </Button>
                    ))}
                    {live?.cancelling !== true && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void model.cancelRun(run.id)}
                      >
                        Cancel
                      </Button>
                    )}
                  </div>
                </div>
              ),
            }
          }),
      ]}
      onSelect={() => model.setExpanded(conversation.id, false)}
      onResolve={() => void model.setStatus(conversation, 'resolved')}
      onDelete={() => void model.setDeleted(conversation, true)}
      onDeleteMessage={(id) => {
        const message = conversation.messages.find((candidate) => candidate.id === id)
        if (message != null) void model.setMessageDeleted(conversation, message, true)
      }}
    >
      {stale && conversation.anchor.code !== '' && (
        <pre className="m-0 max-h-40 overflow-auto rounded-md border border-border px-2 py-1 font-mono text-xs">
          {conversation.anchor.code}
        </pre>
      )}
      <CommentComposer
        className="m-0 max-w-none border-0 bg-transparent p-0"
        avatar={<AuthorInitial name={model.participant?.name ?? 'You'} />}
        placeholder="Reply…"
        agents={model.agents}
        unsavedCount={model.unsavedCount}
        initialTo={replyRecipients(conversation, model.agents)}
        onSubmit={(body, to) => model.reply(conversation, body, to)}
      />
    </ConversationCard>
  )
}

// latestRuns returns the newest run of each agent for a message: a retry
// replaces the run it retried.
function latestRuns(runs: Run[], messageId: string): Run[] {
  const latest = new Map<string, Run>()
  for (const run of runs) {
    if (run.messageId !== messageId) continue
    const previous = latest.get(run.participantId)
    if (previous == null || run.id > previous.id) latest.set(run.participantId, run)
  }
  return [...latest.values()]
}
