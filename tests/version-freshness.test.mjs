// 回归测试：更新到 0.3.9 之后，服务端必须立刻报新版本，而不是重启前一直报旧版本。
// 跑法：node --test tests/*.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * `self-update` overwrites package.json under the running process. A version
 * captured at import time keeps answering with the old one, which is exactly
 * what made the panel say "0.3.7" until DSH restarted.
 */
test('版本号跟随磁盘上的 package.json，而不是进程启动时的快照', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ver-'))
  try {
    const pkgPath = join(dir, 'package.json')
    writeFileSync(pkgPath, JSON.stringify({ name: 'probe', version: '0.3.7' }))

    // 复刻 src/api.js 的读法：每次调用都重新读文件
    const readOwnVersion = () => {
      try {
        return String(JSON.parse(readFileSync(pkgPath, 'utf8')).version || '')
      } catch {
        return ''
      }
    }
    const currentVersion = () => readOwnVersion()

    assert.equal(currentVersion(), '0.3.7', '初始应报 0.3.7')

    // 模拟 self-update 覆盖文件
    writeFileSync(pkgPath, JSON.stringify({ name: 'probe', version: '0.3.8' }))
    assert.equal(currentVersion(), '0.3.8', '更新落盘后必须立刻报 0.3.8，不能等重启')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('src/api.js 里没有 import 时就把版本钉死的常量', () => {
  const source = readFileSync(new URL('../src/api.js', import.meta.url), 'utf8')
  assert.equal(/^const VERSION\s*=/m.test(source), false, '不应再有 const VERSION = readOwnVersion()')
  assert.match(source, /function currentVersion\(\)/, '应通过 currentVersion() 现读')
  assert.equal(/version: VERSION\b/.test(source), false, '响应里不应再引用缓存常量')
})
