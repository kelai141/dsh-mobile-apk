import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const map = readFileSync(join(root, 'docs/AGENTS/EXECUTION-MAP.md'), 'utf8')
const gate = (doc, summary, ...args) => spawnSync(process.execPath,
  ['scripts/check-code-map.mjs', '--no-parent', '--doc', doc, ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
  })

test('完整诊断不放行，合并同文件同判据并保留地图位置，摘要只列前十条', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'map-report-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const doc = join(dir, 'map.md')
  const summary = join(dir, 'summary.md')
  const path = 'app/src/main/java/com/dsharnessmobile/shell/MainActivity.kt'
  const first = map.split('\n').length + 1
  const refs = Array.from({ length: 50 }, (_, n) => path + ':' + (n + 1) + '#expect=sentinelForReport')
  refs.push('MainActivity.kt:1#expect=sentinelForReport', 'MainActivity.kt:1#expect=distinctExpectation')
  writeFileSync(doc, map + '\n' + refs.join('\r\n'))
  const json = gate(doc, summary, '--json')
  assert.equal(json.status, 1, json.stderr)
  const { rawCount, issues } = JSON.parse(json.stdout)
  assert.equal(rawCount, 52)
  assert.equal(issues.length, 51)
  const row = issues[0]
  assert.equal(row.kind, 'bad-anchor-content')
  assert.equal(row.path, path)
  assert.equal(row.line, 1)
  assert.equal(row.expected, 'sentinelForReport')
  assert.deepEqual(row.actual, [readFileSync(join(root, path), 'utf8').split('\n')[0].trim()])
  assert.deepEqual(row.docLines, [first, first + 50])
  assert.match(row.suggestedFix, /#expect/)
  assert.equal(issues.at(-1).expected, 'distinctExpectation')
  const report = readFileSync(summary, 'utf8')
  assert.equal(report.match(/^- /gm).length, 10)
  assert.match(report, /锚点 51 项/)
  assert.doesNotMatch(report, /sentinelForReport/)
  const plain = gate(doc, summary)
  assert.equal(plain.status, 1)
  assert.equal(plain.stderr.match(/\[bad-anchor-content\]/g).length, 51)
  assert.match(plain.stderr, /distinctExpectation/)
  const list = gate(doc, summary, '--list')
  assert.equal(list.status, 0)
  assert.match(list.stdout, /distinctExpectation/)
})
