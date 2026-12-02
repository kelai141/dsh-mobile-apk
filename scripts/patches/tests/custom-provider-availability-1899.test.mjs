import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { Script, runInNewContext } from 'node:vm'
import { MARKER, hasCustomProviderAvailability, patchCustomProviderAvailability } from '../data/custom-provider-availability-1899.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const fixture = readFileSync(versionedFixture('dsh-client-ui-settings-models', 'lib', 'client.js'), 'utf8')
const patched = patchCustomProviderAvailability(fixture)

test('补丁对实际客户端产物幂等，缺失、重复锚点或半补丁状态明确判红', () => {
  assert.equal(hasCustomProviderAvailability(fixture), false)
  assert.equal(hasCustomProviderAvailability(patched), true)
  assert.equal(patchCustomProviderAvailability(patched), patched)
  assert.doesNotThrow(() => new Script(patched))
  assert.throws(() => patchCustomProviderAvailability(patched.replace('自定义模型供应商暂不可用', '')), /不完整/)
  assert.throws(() => patchCustomProviderAvailability(fixture.replace('当前部署的设置文档为只读。', '')), /锚点/)
  assert.throws(() => patchCustomProviderAvailability(fixture.repeat(2)), /锚点/)
})

test('缺命名空间或协议时提供重新加载，加载、只读及正常状态走原界面', () => {
  const start = patched.indexOf('/* ' + MARKER + ' */')
  const end = patched.indexOf(',savedIdentity===void 0?', start)
  const expression = '(' + patched.slice(start, end) + ')'
  let loads = 0
  const render = (state, customOffered, customEnabled) => {
    const jsx = (type, props) => ({ type, ...props })
    return runInNewContext(expression, {
      state, customOffered, customEnabled, t: key => key,
      controller: { load: () => { loads++ } },
      ModelsSection_module_css_default: {},
      react_jsx_runtime: { jsx, jsxs: jsx },
    })
  }
  for (const [offered, enabled] of [[false, false], [true, false]]) {
    const notice = render({ status: 'ready', writable: true }, offered, enabled)
    assert.equal(notice.children[0].role, 'status')
    assert.equal(notice.children[1].children, 'retry')
    notice.children[1].onClick()
  }
  assert.equal(loads, 2)
  assert.equal(render({ status: 'ready', writable: true }, true, true), null)
  assert.equal(render({ status: 'ready', writable: false }, false, false), null)
  assert.equal(render({ status: 'loading', writable: true }, false, false), null)
})
