// 回归测试：云端拉下来的知识不能被算作「本轮新增」。
// 跑法：node --test tests/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeStore } from '../src/core/store.js'

function freshStore() {
  const root = mkdtempSync(join(tmpdir(), 'kb-root-'))
  const home = mkdtempSync(join(tmpdir(), 'kb-home-'))
  return { store: new KnowledgeStore({ root, home }), cleanup: () => [root, home].forEach((d) => rmSync(d, { recursive: true, force: true })) }
}

test('拉取到的条目不算本轮新增', async () => {
  const { store, cleanup } = freshStore()
  try {
    await store.init()
    const since = new Date(Date.now() - 10 * 60_000).toISOString()

    const recorded = await store.record('dsh-main', { title: '本机 agent 写的', body: 'x', source: 'agent', createdBy: 'agent' })

    // 同步拉下来的行保留远端 created_at（刚刚创建），且不能进本轮新增
    const recent = new Date(Date.now() - 120_000).toISOString()
    await store.applyRemoteChanges('dsh-main', {
      knowledge: [
        {
          id: 'remote-created-just-now',
          title: '另一台电脑刚写的',
          body: 'y',
          tags: '',
          tier: 'tentative',
          sensitivity: 'safe',
          version: 1,
          hash: 'hash-remote',
          createdAt: recent,
          updatedAt: recent,
          operatedAt: recent,
        },
      ],
      tombstones: [],
    })

    const created = store.idsCreatedSinceAllLibraries(since)
    assert.deepEqual(created, [recorded.id], '只有本机 agent 新写的行才属于本轮新增')
    assert.equal(store.getEntry('dsh-main', 'remote-created-just-now').createdBy, 'remote')
  } finally {
    store.close()
    cleanup()
  }
})

test('导入归档的条目不算本轮新增', async () => {
  const { store, cleanup } = freshStore()
  try {
    await store.init()
    const since = new Date(Date.now() - 10 * 60_000).toISOString()
    await store.importArchive(
      {
        format: 'dsh-knowledge-archive',
        version: 1,
        exportedAt: new Date().toISOString(),
        libraries: [
          {
            name: 'dsh-main',
            kind: 'main',
            entries: [
              {
                id: 'imported-1',
                title: '从备份导入的',
                body: 'z',
                tags: '',
                tier: 'tentative',
                sensitivity: 'safe',
                syncable: 1,
                version: 1,
                hash: 'hash-import',
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                operated_at: new Date().toISOString(),
                deleted: 0,
                source: 'agent',
              },
            ],
            revisions: [],
            tombstones: [],
            catalog: [],
            attachments: [],
          },
        ],
      },
      'merge',
    )
    assert.deepEqual(store.idsCreatedSinceAllLibraries(since), [])
  } finally {
    store.close()
    cleanup()
  }
})
