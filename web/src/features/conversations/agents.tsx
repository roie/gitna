import * as DropdownMenuPrimitive from '@radix-ui/react-dropdown-menu'
import {
  IconBox,
  IconChevronSm,
  IconEllipsis,
  IconPencil,
  IconPlus,
  IconTerminal,
  IconTrash,
  IconUnlink,
  IconX,
} from '@pierre/icons'
import { Fragment, useId, useState, useSyncExternalStore } from 'react'

import {
  AgentAuthRequired,
  type AddAgent,
  type AgentDefinition,
  type AgentSetup,
  type AuthMethod,
  type ConversationsModel,
  type FoundAgent,
  type InstalledAdapter,
  type Participant,
  suggestName,
} from '../../lib/conversations'
import { Button } from '../../components/ui/button'
import { Loading } from '../../components/ui/loading'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { Input } from '../../components/ui/input'
import { Choices } from '../../components/ui/choices'
import { Modal } from '../../components/modal'
import claude from './agent-logos/claude.svg?raw'
import codex from './agent-logos/codex.svg?raw'
import copilot from './agent-logos/copilot.svg?raw'
import cursor from './agent-logos/cursor.svg?raw'
import gemini from './agent-logos/gemini.svg?raw'
import goose from './agent-logos/goose.svg?raw'
import opencode from './agent-logos/opencode.svg?raw'
import qwen from './agent-logos/qwen.svg?raw'

const PROGRAM_LOGOS: Record<string, string> = {
  'claude-agent-acp': claude,
  'codex-acp': codex,
  copilot,
  'cursor-agent': cursor,
  gemini,
  goose,
  opencode,
  qwen,
}

function AgentIcon({ row }: { row: Row }) {
  const executable = row.definition?.executable ?? row.found?.executable ?? row.setup?.program ?? ''
  const program = executable
    .split(/[\\/]/)
    .pop()!
    .replace(/\.(exe|cmd)$/i, '')
  const logo = PROGRAM_LOGOS[program]
  return logo == null ? (
    <IconTerminal aria-hidden="true" className="size-4 shrink-0" />
  ) : (
    <span
      aria-hidden="true"
      className="size-4 shrink-0 [&>svg]:size-full"
      dangerouslySetInnerHTML={{ __html: logo }}
    />
  )
}

function ModelPicker({
  definition,
  listing,
  onBack,
  onChoose,
}: {
  definition: AgentDefinition
  listing: { error?: string } | null
  onBack: () => void
  onChoose: (model: string) => void
}) {
  const note = 'm-0 px-3 py-1.5 text-xs'
  const list = definition.models
  const current = definition.model ?? ''
  const choices =
    list == null
      ? []
      : [
          {
            id: '',
            name: `Agent default (${list.options.find((m) => m.id === list.default)?.name ?? list.default})`,
          },
          ...list.options,
        ]
  return (
    <Choices
      header={
        <>
          <IconBox aria-hidden="true" className="size-4" />
          <span className="flex-1 truncate">Model for {definition.name}</span>
        </>
      }
      choices={choices}
      current={current}
      onBack={onBack}
      onPick={onChoose}
    >
      {listing?.error != null && (
        <p role="alert" className={`${note} max-w-72 text-destructive`}>
          {listing.error}
        </p>
      )}
      {list == null && listing?.error == null && (
        <p role="status" className={`${note} text-muted-foreground`}>
          Starting {definition.name} to list its models…
        </p>
      )}
    </Choices>
  )
}

function inside(folder: string, path: string) {
  return path.startsWith(folder) && /[\\/]/.test(path.charAt(folder.length))
}

type Dialog = 'add' | 'auth' | 'remove' | 'forget' | 'rename' | null

const requiresNode = (s: AgentSetup) => s.download?.requiresNode ?? s.requiresNode
const downloads = (s?: AgentSetup) => s?.download != null && !s.download.requiresNode
const quote = (part: string) =>
  part !== '' && !/[\p{White_Space}"']/u.test(part) ? part : `'${part.replaceAll("'", `'"'"'`)}'`

interface Row {
  key: string
  name: string
  participant?: Participant
  definition?: AgentDefinition
  found?: FoundAgent
  setup?: AgentSetup
}

function AgentLabel({ row, note }: { row: Row; note?: string }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <AgentIcon row={row} />
      <span className="truncate">{row.name}</span>
      {note != null && <span className="text-xs text-muted-foreground">{note}</span>}
    </span>
  )
}

export function Agents({ model }: { model: ConversationsModel }) {
  useSyncExternalStore(
    (listener) => model.subscribe(listener),
    () => model.version,
  )
  const id = useId()
  const [menu, setMenu] = useState(false)
  const [dialog, setDialog] = useState<Dialog>(null)
  const [definitions, setDefinitions] = useState<AgentDefinition[]>([])
  const [available, setAvailable] = useState<FoundAgent[]>([])
  const [setup, setSetup] = useState<AgentSetup[]>([])
  const [adapters, setAdapters] = useState<InstalledAdapter[]>([])
  const [downloading, setDownloading] = useState<{ key: string; percent: number | null } | null>(
    null,
  )
  const [removing, setRemoving] = useState<{ row: Row; adapter: InstalledAdapter } | null>(null)
  const [panel, setPanel] = useState<{ row: Row } | null>(null)
  const [choice, setChoice] = useState('')
  const [checked, setChecked] = useState(false)
  const [renaming, setRenaming] = useState<AgentDefinition | null>(null)
  const [forgetting, setForgetting] = useState<Row | null>(null)
  const [listing, setListing] = useState<{ definition: string; error?: string } | null>(null)
  const [name, setName] = useState('')
  const [command, setCommand] = useState('')
  const [busy, setBusy] = useState(false)
  const [connecting, setConnecting] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [methods, setMethods] = useState<AuthMethod[]>([])
  const [pending, setPending] = useState<{ name: string; request: AddAgent } | null>(null)
  const refresh = async () => {
    const settings = await model.api.settings()
    setDefinitions(settings.agents)
    setAvailable(settings.available)
    setSetup(settings.setup)
    setAdapters(settings.adapters)
  }
  const attempt = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      return true
    } catch (error) {
      if (error instanceof AgentAuthRequired) {
        setMethods(error.methods)
        setMenu(false)
        setDialog('auth')
      } else setError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBusy(false)
    }
  }
  const connect = async (key: string, agentName: string, request: AddAgent) => {
    setPending({ name: agentName, request })
    setConnecting(key)
    setFailed(null)
    let added: AgentDefinition | null = null
    await attempt(async () => {
      added = (await model.addAgent(request)).definition
      await refresh()
    })
    setConnecting(null)
    if (added == null) setFailed(key)
    return added
  }
  const openDialog = (next: Dialog) => {
    setError(null)
    setDialog(next)
  }
  const openAdd = (key?: string) => {
    setChoice(key ?? choices[0]?.key ?? '')
    setChecked(false)
    setName('')
    setCommand('')
    setMenu(false)
    openDialog('add')
  }
  const known = [...available, ...setup]
  const suggestion = suggestName(command, known)
  const joined = new Set(model.agents.map((p) => p.agent))
  const rows: Row[] = [
    ...model.agents.map((p) => ({
      key: p.id,
      name: p.name,
      participant: p,
      definition: definitions.find((d) => d.id === p.agent),
    })),
    ...definitions
      .filter((d) => !joined.has(d.id))
      .map((d) => ({ key: d.id, name: d.name, definition: d })),
    ...available.map((f) => ({ key: f.executable, name: f.name, found: f })),
    ...setup
      .filter((s) => s.adapterMissing)
      .map((s) => ({ key: s.command, name: s.name, setup: s })),
  ]
  const status = (row: Row, fallback?: string) => {
    const download = downloading?.key === row.key ? downloading : null
    if (download?.percent != null) return `Downloading ${download.percent}%`
    return (
      <Loading
        pending={download != null || connecting === row.key}
        operation={row.key}
        settled={failed === row.key || row.participant != null}
        fallback={
          fallback ??
          (failed === row.key
            ? "Couldn't connect"
            : row.participant != null
              ? 'Connected'
              : row.setup == null
                ? ''
                : requiresNode(row.setup)
                  ? 'Requires Node.js'
                  : downloads(row.setup)
                    ? 'Download'
                    : 'Not installed')
        }
      >
        {download != null ? 'Downloading…' : 'Connecting…'}
      </Loading>
    )
  }
  const select = (row: Row) => {
    if (row.participant != null) setExpanded(expanded === row.key ? null : row.key)
    else if (row.definition != null)
      void connect(row.key, row.name, { definition: row.definition.id })
    else openAdd(row.key)
  }
  const install = async (s: AgentSetup, agentName = s.name) => {
    let added: AgentDefinition | null = null
    await attempt(async () => {
      setDownloading({ key: s.command, percent: s.download?.source.startsWith('npm ') ? null : 0 })
      try {
        const found = await model.api.installAdapter(s.program, (percent) =>
          setDownloading({ key: s.command, percent }),
        )
        setDownloading(null)
        added = await connect(s.command, agentName, { name: agentName, command: found.command })
      } finally {
        setDownloading(null)
      }
    })
    return added
  }
  const adapterOf = (row: Row) =>
    adapters.find((a) => inside(a.folder, row.definition?.executable ?? ''))
  const loadModels = async (definition: AgentDefinition) => {
    setListing({ definition: definition.id })
    try {
      await model.api.agentModels(definition.id)
      await refresh()
    } catch (error) {
      setListing({
        definition: definition.id,
        error:
          error instanceof AgentAuthRequired
            ? `Sign in to ${definition.name} first, then try again.`
            : error instanceof Error
              ? error.message
              : String(error),
      })
    }
  }
  const chooseModel = (definition: AgentDefinition | null) => {
    if (definition == null) return
    setDialog(null)
    setMenu(true)
    setPanel({ row: { key: definition.id, name: definition.name, definition } })
    void loadModels(definition)
  }
  const modelName = (definition: AgentDefinition) => {
    const current = definition.model || definition.models?.default
    if (current == null || current === '') return 'Default'
    return definition.models?.options.find((m) => m.id === current)?.name ?? current
  }
  const sharing =
    removing == null
      ? []
      : definitions.filter(
          (d) =>
            d.id !== removing.row.definition?.id && inside(removing.adapter.folder, d.executable),
        )
  const megabytes = (size: number) => `${Math.round(size / 1e6)} MB`
  const forget = (row: Row) =>
    attempt(async () => {
      if (row.participant != null) await model.leave(row.participant.id)
      if (row.definition != null) await model.api.deleteDefinition(row.definition.id)
      setExpanded(null)
      await refresh()
    })
  const hint = 'text-xs text-muted-foreground'
  const commandOf = (row: Row) =>
    row.found?.command ??
    (row.definition != null
      ? [row.definition.executable, ...row.definition.args].map(quote).join(' ')
      : '')
  const options: Row[] = [
    ...available.map((f) => ({ key: f.executable, name: f.name, found: f })),
    ...definitions.map((d) => ({ key: d.id, name: d.name, definition: d })),
    ...setup.map((s) => ({ key: s.command, name: s.name, setup: s })),
  ]
  const choices = options.filter(
    (row, index, all) =>
      row.definition == null ||
      all.findIndex((other) => other.definition != null && commandOf(other) === commandOf(row)) ===
        index,
  )
  const picked = choices.find((row) => row.key === choice)
  const uniqueName = (base: string) => {
    const taken = new Set(definitions.map((d) => d.name))
    let candidate = base
    for (let n = 2; taken.has(candidate); n++) candidate = `${base} ${n}`
    return candidate
  }
  return (
    <>
      <DropdownMenu
        open={menu}
        onOpenChange={(open) => {
          setMenu(open)
          setExpanded(null)
          setPanel(null)
          if (open) void attempt(refresh)
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="xs">
            <svg aria-hidden="true" className="size-3" viewBox="0 0 16 16" fill="currentColor">
              <circle cx="8" cy="1.75" r="1.25" />
              <path d="M7.25 2.5h1.5v2h-1.5z" />
              <path
                fillRule="evenodd"
                d="M4.5 4.5h7a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3h-7a3 3 0 0 1-3-3v-4a3 3 0 0 1 3-3Zm1 3.75a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Zm5 0a1.25 1.25 0 1 0 0 2.5 1.25 1.25 0 0 0 0-2.5Z"
              />
              <path d="M0 8.5a1 1 0 0 1 1-1h.5v4H1a1 1 0 0 1-1-1zm16 0a1 1 0 0 0-1-1h-.5v4h.5a1 1 0 0 0 1-1z" />
            </svg>
            Agents
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56 max-w-[calc(100vw-2rem)]">
          {panel != null && panel.row.definition != null ? (
            <ModelPicker
              definition={
                definitions.find((d) => d.id === panel.row.definition!.id) ?? panel.row.definition
              }
              listing={listing?.definition === panel.row.definition.id ? listing : null}
              onBack={() => setPanel(null)}
              onChoose={(value) => {
                const definition = panel.row.definition!
                setPanel(null)
                void attempt(async () => {
                  await model.api.setAgentModel(definition.id, value)
                  await refresh()
                })
              }}
            />
          ) : (
            <>
              {rows.length === 0 && <p className={`m-0 px-2 py-1.5 ${hint}`}>No agents found</p>}
              {rows.map((row) => (
                <Fragment key={row.key}>
                  <DropdownMenuItem
                    disabled={busy}
                    aria-expanded={row.participant != null ? expanded === row.key : undefined}
                    className="justify-between gap-4"
                    onSelect={(event) => {
                      if (row.found == null && row.setup == null) event.preventDefault()
                      select(row)
                    }}
                  >
                    <AgentLabel
                      row={row}
                      note={
                        row.participant != null && row.participant.agent == null
                          ? '· CLI'
                          : undefined
                      }
                    />
                    <span className={hint}>{status(row)}</span>
                  </DropdownMenuItem>
                  {expanded === row.key && row.participant != null && (
                    <>
                      <div className="flex items-center gap-1">
                        <DropdownMenuItem
                          aria-label={`Disconnect ${row.name}`}
                          disabled={busy}
                          className="flex-1 gap-2 pl-6"
                          onSelect={(event) => {
                            event.preventDefault()
                            const participant = row.participant!.id
                            void attempt(async () => {
                              await model.leave(participant)
                              setExpanded(null)
                            })
                          }}
                        >
                          <IconUnlink aria-hidden="true" className="size-4" />
                          Disconnect
                        </DropdownMenuItem>
                        {(row.definition != null || adapterOf(row) != null) && (
                          <DropdownMenuSub>
                            <DropdownMenuPrimitive.SubTrigger
                              aria-label={`More actions for ${row.name}`}
                              disabled={busy}
                              className="rounded-md p-1.5 text-muted-foreground outline-none select-none focus:bg-accent data-[state=open]:bg-accent"
                              // Opens on click or keyboard only, not on hover.
                              onPointerMove={(event) => event.preventDefault()}
                              onPointerLeave={(event) => event.preventDefault()}
                            >
                              <IconEllipsis aria-hidden="true" className="size-4" />
                            </DropdownMenuPrimitive.SubTrigger>
                            <DropdownMenuSubContent sideOffset={6}>
                              {row.definition != null && (
                                <DropdownMenuItem
                                  aria-label={`Rename ${row.name}`}
                                  className="gap-2"
                                  onSelect={() => {
                                    setRenaming(row.definition!)
                                    setName(row.definition!.name)
                                    openDialog('rename')
                                  }}
                                >
                                  <IconPencil aria-hidden="true" className="size-4" />
                                  Rename…
                                </DropdownMenuItem>
                              )}
                              {row.definition != null && (
                                <DropdownMenuItem
                                  aria-label={`Forget ${row.name}`}
                                  className="gap-2"
                                  onSelect={() => {
                                    setForgetting(row)
                                    openDialog('forget')
                                  }}
                                >
                                  <IconX aria-hidden="true" className="size-4" />
                                  Forget agent
                                </DropdownMenuItem>
                              )}
                              {adapterOf(row) != null && (
                                <DropdownMenuItem
                                  aria-label={`Remove ${row.name} adapter`}
                                  className="gap-2"
                                  onSelect={() => {
                                    setRemoving({ row, adapter: adapterOf(row)! })
                                    openDialog('remove')
                                  }}
                                >
                                  <IconTrash aria-hidden="true" className="size-4" />
                                  Remove adapter
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        )}
                      </div>
                      {row.definition != null && (
                        <DropdownMenuItem
                          aria-label={`Model for ${row.name}`}
                          disabled={busy}
                          className="gap-2 pl-6"
                          onSelect={(event) => {
                            event.preventDefault()
                            setPanel({ row })
                            void loadModels(row.definition!)
                          }}
                        >
                          <IconBox aria-hidden="true" className="size-4" />
                          Model
                          <span className={`ml-auto max-w-40 truncate ${hint}`}>
                            {modelName(row.definition)}
                          </span>
                          <IconChevronSm aria-hidden className="text-muted-foreground -rotate-90" />
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </Fragment>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="gap-2" onSelect={() => openAdd()}>
                <IconPlus aria-hidden="true" className="size-4" />
                Add agent…
              </DropdownMenuItem>
            </>
          )}
          {dialog == null && error != null && (
            <p role="alert" className="max-w-72 p-2 text-xs text-destructive">
              {error}
            </p>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog === 'remove' && removing != null && (
        <Modal
          title={`Remove ${removing.row.name} adapter`}
          error={error}
          onClose={() => setDialog(null)}
        >
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm">
              This frees {megabytes(removing.adapter.size)} and forgets {removing.row.name} in every
              repository.
            </p>
            {sharing.length > 0 && (
              <p role="alert" className="m-0 text-sm text-destructive">
                {sharing.map((d) => d.name).join(', ')} also {sharing.length === 1 ? 'uses' : 'use'}{' '}
                this adapter and will be forgotten in every repository too.
              </p>
            )}
            <Button
              type="button"
              disabled={busy}
              onClick={() =>
                void attempt(async () => {
                  const forgotten = definitions
                    .filter((d) => inside(removing.adapter.folder, d.executable))
                    .map((d) => d.id)
                  for (const p of model.agents)
                    if (forgotten.includes(p.agent ?? '')) await model.leave(p.id)
                  await model.api.removeAdapter(removing.adapter.program)
                  setExpanded(null)
                  await refresh()
                  setDialog(null)
                })
              }
            >
              Remove adapter
            </Button>
          </div>
        </Modal>
      )}
      {dialog === 'rename' && renaming != null && (
        <Modal title={`Rename ${renaming.name}`} error={error} onClose={() => setDialog(null)}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              void attempt(async () => {
                await model.renameAgent(renaming.id, name)
                await refresh()
                setDialog(null)
              })
            }}
          >
            <div className="flex flex-col gap-1">
              <label htmlFor={`${id}-rename`}>Name</label>
              <Input
                id={`${id}-rename`}
                data-autofocus
                maxLength={128}
                value={name}
                aria-describedby={`${id}-rename-hint`}
                onChange={(event) => setName(event.target.value)}
              />
              <p id={`${id}-rename-hint`} className={`m-0 ${hint}`}>
                Used to @mention it in every repository. Leave empty for its default name.
              </p>
            </div>
            <Button type="submit" disabled={busy}>
              Rename
            </Button>
          </form>
        </Modal>
      )}
      {dialog === 'forget' && forgetting != null && (
        <Modal title={`Forget ${forgetting.name}`} error={error} onClose={() => setDialog(null)}>
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm">
              Gitna removes its saved command and model and disconnects it in every repository. Its
              conversations stay.
            </p>
            <Button
              type="button"
              disabled={busy}
              onClick={() => void forget(forgetting).then((done) => done && setDialog(null))}
            >
              Forget agent
            </Button>
          </div>
        </Modal>
      )}
      {dialog === 'auth' && pending != null && (
        <Modal title={`Sign in to ${pending.name}`} error={error} onClose={() => setDialog(null)}>
          <div className="flex flex-col gap-3">
            {methods.map((method) => (
              <div key={method.id} className="flex flex-col gap-2">
                <p className="m-0">
                  {method.name}
                  {method.description === '' ? '' : `: ${method.description}`}
                </p>
                {method.interactive ? (
                  <p className={`m-0 ${hint}`}>
                    Sign in by running the agent in a terminal, then try again.
                  </p>
                ) : (
                  <Button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void connect('auth', pending.name, {
                        ...pending.request,
                        authMethod: method.id,
                      }).then(chooseModel)
                    }
                  >
                    {method.name}
                  </Button>
                )}
              </div>
            ))}
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              onClick={() => void connect('auth', pending.name, pending.request).then(chooseModel)}
            >
              <Loading pending={busy} settled={error != null} fallback="Try again">
                Checking agent…
              </Loading>
            </Button>
          </div>
        </Modal>
      )}
      {dialog === 'add' && (
        <Modal title="Add agent" error={error} onClose={() => setDialog(null)}>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              const agentName =
                name.trim() === '' ? uniqueName(picked?.name ?? (suggestion || 'Agent')) : name
              void (
                picked?.setup != null
                  ? install(picked.setup, agentName)
                  : connect(choice || 'custom', agentName, {
                      name: agentName,
                      command: picked == null ? command : commandOf(picked),
                    })
              ).then(chooseModel)
            }}
          >
            <p className="m-0 text-sm text-muted-foreground">
              An agent runs with your user's permissions. It can read and change anything you can,
              may act without asking, and may send repository content to its provider. Once
              connected, it is available in every repository and runs only when a message names it.
            </p>
            <div className="flex flex-col gap-1">
              <span id={`${id}-agent`}>Agent</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-labelledby={`${id}-agent ${id}-agent-value`}
                    className="flex h-9 cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2 text-left text-sm outline-none focus-visible:border-[var(--ring)]"
                  >
                    {picked == null ? (
                      <IconTerminal aria-hidden="true" className="size-4 shrink-0" />
                    ) : (
                      <AgentIcon row={picked} />
                    )}
                    <span id={`${id}-agent-value`} className="flex-1 truncate">
                      {picked?.name ?? 'Custom'}
                    </span>
                    {picked != null && <span className={hint}>{status(picked)}</span>}
                    <IconChevronSm aria-hidden className="text-muted-foreground" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  className="w-[var(--radix-dropdown-menu-trigger-width)]"
                >
                  {choices.map((row) => (
                    <DropdownMenuCheckboxItem
                      key={row.key}
                      checked={row.key === choice}
                      indicatorSide="right"
                      onSelect={() => {
                        setChoice(row.key)
                        setChecked(false)
                        setName('')
                      }}
                    >
                      <AgentLabel row={row} />
                      <span className={`flex-1 pr-2 pl-4 text-right ${hint}`}>{status(row)}</span>
                    </DropdownMenuCheckboxItem>
                  ))}
                  {choices.length > 0 && <DropdownMenuSeparator />}
                  <DropdownMenuCheckboxItem
                    checked={picked == null}
                    indicatorSide="right"
                    className="gap-2"
                    onSelect={() => {
                      setChoice('')
                      setName('')
                    }}
                  >
                    <IconTerminal aria-hidden="true" className="size-4" />
                    Custom
                  </DropdownMenuCheckboxItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            {picked == null ? (
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-command`}>Command</label>
                <Input
                  id={`${id}-command`}
                  name="command"
                  required
                  value={command}
                  placeholder="my-agent --acp"
                  aria-describedby={`${id}-command-hint`}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(event) => setCommand(event.target.value)}
                />
                <p id={`${id}-command-hint`} className={`m-0 ${hint}`}>
                  The program and the option that starts it in ACP mode. Quote arguments that
                  contain spaces.
                </p>
              </div>
            ) : picked.setup?.download != null && downloads(picked.setup) ? (
              <>
                <p className="m-0 text-sm">Gitna first downloads its ACP adapter once:</p>
                <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Source</dt>
                  <dd className="m-0 break-all">{picked.setup.download.source}</dd>
                  <dt className="text-muted-foreground">Version</dt>
                  <dd className="m-0">{picked.setup.download.version}</dd>
                  <dt className="text-muted-foreground">Size</dt>
                  <dd className="m-0">
                    {picked.setup.download.source.startsWith('npm ')
                      ? `About ${megabytes(picked.setup.download.size)} installed`
                      : `${megabytes(picked.setup.download.size)} download`}
                  </dd>
                  <dt className="text-muted-foreground">Folder</dt>
                  <dd className="m-0 break-all">{picked.setup.download.folder}</dd>
                </dl>
              </>
            ) : picked.setup != null ? (
              <div className="flex flex-col gap-2">
                {requiresNode(picked.setup) ? (
                  <p className="m-0 text-sm">
                    {picked.name} installs with npm, which needs Node.js. Install{' '}
                    <a
                      href="https://nodejs.org"
                      target="_blank"
                      rel="noreferrer"
                      className="underline underline-offset-4"
                    >
                      Node.js
                    </a>
                    , then install {picked.name}.
                  </p>
                ) : picked.setup.install !== '' ? (
                  <>
                    <p className="m-0 text-sm">Install it first by running:</p>
                    <code className="break-all rounded bg-muted px-2 py-1 text-xs">
                      {picked.setup.install}
                    </code>
                  </>
                ) : (
                  <p className="m-0 text-sm">Install {picked.name} from its website first.</p>
                )}
                <p className={`m-0 ${hint}`}>
                  <a
                    href={picked.setup.website}
                    target="_blank"
                    rel="noreferrer"
                    className="underline underline-offset-4"
                  >
                    Installation guide
                  </a>
                </p>
                {checked && (
                  <p role="status" className="m-0 text-sm">
                    {picked.name} isn't on your PATH yet. If you just installed it, restart Gitna.
                  </p>
                )}
              </div>
            ) : (
              <p className={`m-0 ${hint}`}>
                Gitna runs <code className="break-all">{commandOf(picked)}</code>
              </p>
            )}
            {(picked?.setup == null || downloads(picked.setup)) && (
              <div className="flex flex-col gap-1">
                <label htmlFor={`${id}-name`}>Name</label>
                <Input
                  id={`${id}-name`}
                  name="name"
                  required={picked == null && suggestion === ''}
                  maxLength={128}
                  value={name}
                  placeholder={uniqueName(picked?.name ?? suggestion)}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            )}
            {picked?.setup != null && !downloads(picked.setup) ? (
              <Button
                type="button"
                disabled={busy}
                onClick={() =>
                  void attempt(async () => {
                    const settings = await model.api.settings()
                    await refresh()
                    const found = settings.available.find((f) => f.name === picked.name)
                    if (found != null) setChoice(found.executable)
                    else setChecked(true)
                  })
                }
              >
                <Loading pending={busy} settled={error != null} fallback="I've installed it">
                  Looking for {picked.name}…
                </Loading>
              </Button>
            ) : picked?.setup != null ? (
              <Button type="submit" disabled={busy}>
                {status(picked, 'Download and add')}
              </Button>
            ) : (
              <Button type="submit" disabled={busy}>
                <Loading pending={busy} settled={error != null} fallback="Add agent">
                  Checking agent…
                </Loading>
              </Button>
            )}
          </form>
        </Modal>
      )}
    </>
  )
}
