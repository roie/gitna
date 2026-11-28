import { expect, it, vi } from 'vite-plus/test'
import { ApiError, type ApiClient, type DraftRecord } from '../lib/api'
import { GitnaRepository } from './repository'

const source: DraftRecord = {
  schema: 1,
  documentId: 'recovery-source',
  clientId: 'client',
  label: 'Untitled-1',
  revision: 3,
  contents: 'recovered text',
  updatedAt: '2026-01-01T00:00:00Z',
}

async function recovered(api: Partial<ApiClient>) {
  const repository = new GitnaRepository(api as ApiClient)
  const path = await repository.restoreDraft(source)
  const document = repository.untitledDocument(path)!
  const backup = { ...source, documentId: document.id, revision: document.revision }
  return { repository, path, backup }
}

it('discardUntitledDocument removes the recovery source and restored backup', async () => {
  const records = new Map([[source.documentId, source]])
  const { repository, path, backup } = await recovered({
    putDraft: async (record) => {
      records.set(record.documentId, record)
      return record
    },
    deleteDraft: async (id) => {
      records.delete(id)
    },
  })
  await repository.backUpUntitledDocument(backup)
  expect(records.size).toBe(2)
  await repository.discardUntitledDocument(path)
  expect(records.size).toBe(0)
  expect(repository.untitledDocument(path)).toBeNull()
  await repository.backUpUntitledDocument(backup)
  expect(records.size).toBe(0)
})

it('discardUntitledDocument drains pending writes and suppresses late debounce callbacks', async () => {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  const putDraft = vi.fn(async (record: DraftRecord) => {
    await pending
    return record
  })
  const deleteDraft = vi.fn().mockResolvedValue(undefined)
  const { repository, path, backup } = await recovered({ putDraft, deleteDraft })
  const writing = repository.backUpUntitledDocument(backup)
  const discarding = repository.discardUntitledDocument(path)
  await repository.backUpUntitledDocument(backup)
  expect(deleteDraft).not.toHaveBeenCalled()
  finish()
  await Promise.all([writing, discarding])
  expect(putDraft).toHaveBeenCalledTimes(1)
  expect(deleteDraft.mock.calls).toEqual([
    [source.documentId, source.revision],
    [backup.documentId, backup.revision],
  ])
})

it('discardUntitledDocument tolerates an absent source and retries a stale restored backup', async () => {
  const deleteDraft = vi
    .fn()
    .mockRejectedValueOnce(new ApiError(404, 'absent'))
    .mockRejectedValueOnce(new ApiError(409, 'stale'))
    .mockResolvedValue(undefined)
  const drafts = vi.fn()
  const { repository, path, backup } = await recovered({ deleteDraft, drafts })
  drafts.mockResolvedValue([{ ...backup, revision: 9 }])
  await repository.discardUntitledDocument(path)
  expect(deleteDraft.mock.calls).toEqual([
    [source.documentId, source.revision],
    [backup.documentId, backup.revision],
    [backup.documentId, 9],
  ])
  expect(repository.untitledDocument(path)).toBeNull()
})

it('discardUntitledDocument retains the document on cleanup failure and allows backup and retry', async () => {
  const deleteDraft = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new ApiError(500, 'unavailable'))
    .mockRejectedValueOnce(new ApiError(404, 'absent'))
    .mockResolvedValue(undefined)
  const putDraft = vi.fn().mockResolvedValue(source)
  const { repository, path, backup } = await recovered({ deleteDraft, putDraft })
  await expect(repository.discardUntitledDocument(path)).rejects.toThrow('unavailable')
  expect(repository.untitledDocument(path)?.contents).toBe(source.contents)
  await repository.backUpUntitledDocument(backup)
  expect(putDraft).toHaveBeenCalledOnce()
  await repository.discardUntitledDocument(path)
  expect(repository.untitledDocument(path)).toBeNull()
})
