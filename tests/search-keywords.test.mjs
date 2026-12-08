// 回归测试：多关键词查询不能再整句当短语匹配。
// 跑法：node --test tests/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeStore, queryTokens } from '../src/core/store.js'

async function withStore(fn) {
  const root = mkdtempSync(join(tmpdir(), 'kb-root-'))
  const home = mkdtempSync(join(tmpdir(), 'kb-home-'))
  const store = new KnowledgeStore({ root, home })
  try {
    await store.init()
    await fn(store)
  } finally {
    store.close()
    for (const dir of [root, home]) rmSync(dir, { recursive: true, force: true })
  }
}

test('关键词切分：空白与中文标点都算分隔符', () => {
  assert.deepEqual(queryTokens('华沿 TCP 协议 机械臂'), ['华沿', 'TCP', '协议', '机械臂'])
  assert.deepEqual(queryTokens('华沿，机械臂、图漾'), ['华沿', '机械臂', '图漾'])
  assert.deepEqual(queryTokens('  '), [])
  assert.deepEqual(queryTokens('"机械臂"'), ['机械臂'])
})

test('整句查询按多关键词命中，而不是当成一个短语', async () => {
  await withStore(async (store) => {
    await store.record('dsh-main', {
      title: '华沿(原HansRobot)机械臂可用 TCP 10003 纯文本协议替换 ROS',
      body: '华沿 Elfin 控制器在 TCP 10003 上提供 ASCII 文本命令协议。',
      tags: '机械臂',
    })
    await store.record('dsh-main', {
      title: '图漾相机踩坑：scale_unit 是方法',
      body: '标定板装在末端法兰上，不在正中心。',
      tags: '相机',
    })

    // 每个词单独都能命中，但整句作为短语一条也匹配不到
    const sentence = '华沿 TCP 协议 机械臂 连接 图漾 相机 标定'
    const hits = store.search('dsh-main', { q: sentence })
    assert.equal(hits.length, 2, '整句查询应该命中两条')
    assert.equal(store.countSearch('dsh-main', { q: sentence }), 2, '计数要和结果一致')

    // 命中更多关键词的条目排在前面
    assert.match(hits[0].title, /机械臂/, '覆盖关键词更多的条目应该排第一')

    // 部分命中仍然返回结果
    assert.equal(store.search('dsh-main', { q: '机械臂 不存在的词' }).length, 1)

    // 一个词都没有命中才是空
    assert.equal(store.search('dsh-main', { q: '完全无关的词汇' }).length, 0)

    // 单关键词维持原行为
    assert.equal(store.search('dsh-main', { q: '机械臂' }).length, 1)
    assert.equal(store.countSearch('dsh-main', { q: '机械臂' }), 1)
  })
})

test('用真实检索路径（kb_search 的库循环）也能命中', async () => {
  await withStore(async (store) => {
    await store.record('dsh-main', { title: '图漾 Vcamera SDK 源码编译', body: 'python build_wheel.py', tags: '图漾' })
    await store.record('dsh-main', { title: '华沿机械臂 TCP 协议', body: 'Elfin 10003', tags: '机械臂' })
    const groups = []
    for (const lib of store.listLibraries()) {
      const hits = store.search(lib.name, { q: '图漾 机械臂 标定', limit: 5 })
      if (hits.length) groups.push({ library: lib.name, hits })
    }
    assert.equal(groups.length, 1)
    assert.equal(groups[0].hits.length, 2)
  })
})
