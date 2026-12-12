import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { versionedFixture } from './lib/fixture.mjs'
import { patchRequestPreview, planRequestPreview, PREVIEW_LOCAL, PREVIEW_PI, PREVIEW_DEEPSEEK } from '../image-request-preview-P1.mjs'
import { ENGINE_BASELINE } from '../engine-versions.mjs'

const targets = [[PREVIEW_LOCAL, 'local'], [PREVIEW_PI, 'pi'], [PREVIEW_DEEPSEEK, 'deepseek']]
const repository = join(dirname(fileURLToPath(import.meta.url)), '../../..')
const assetPath = [join(repository, 'app/src/main/assets/patched/attachment-local-index.js'), join(repository, 'dsh-mobile-apk/app/src/main/assets/patched/attachment-local-index.js')].find(existsSync)
const files = {}
for (const [file] of targets) {
  const name = file.split('/').at(-3)
  files[file] = readFileSync(versionedFixture(name, 'lib/index.js'), 'utf8')
  files[file.replace(/lib\/index\.js$/, 'package.json')] = readFileSync(versionedFixture(name, 'package.json'), 'utf8')
}
const geometry = readFileSync(versionedFixture('dsh-attachment', 'lib/index.js'), 'utf8')
const splitBudget = files[PREVIEW_LOCAL].includes('imageTargetBytes')
const policy = { minShrinkFactor: 1.5, byteHeadroom: 0.9 }
const limits = bytes => splitBudget ? { maxImageBytes: bytes, imageTargetBytes: bytes } : { maxBytes: bytes }
const route = (maxPixels, bytes) => splitBudget ? { maxPixels, maxImageBytes: bytes } : { maxPixels, maxBytes: bytes }

test('未修改的几何配套按实际函数签名登记，不要求不存在的P1注入标记', () => {
  const registry = JSON.parse(readFileSync(join(repository, 'scripts/patches/registry.json'), 'utf8'))
  const patch = registry.patches.find(item => item.id === 'image-request-preview-P1')
  const geometryPath = PREVIEW_LOCAL.replace('dsh-attachment-local', 'dsh-attachment')
  assert.ok(patch.additionalTargets.includes(geometryPath))
  assert.ok(!geometry.includes(patch.marker), 'geometry is an unchanged upstream companion')
  assert.equal(patch.targetMarkers[geometryPath], 'function requestImageDimensions(')
  assert.ok(geometry.includes(patch.targetMarkers[geometryPath]))
})
function extract(source, name, injected = {}) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0, name)
  const end = source.indexOf('\n}', start)
  const body = source.slice(source.slice(start - 6, start) === 'async ' ? start - 6 : start, end + 2)
  return Function(...Object.keys(injected), body + `; return ${name}`)(...Object.values(injected))
}

test('真实固定版本三包预检、幂等与语法检查；任一版本漂移拒绝', () => {
  const plan = planRequestPreview(file => files[file])
  assert.equal(plan.length, 3)
  for (const [index, { after }] of plan.entries()) {
    assert.equal(patchRequestPreview(after, targets[index][1]), after)
    assert.equal(patchRequestPreview(files[targets[index][0]].replace(/\n/g, '\r\n'), targets[index][1]).replace(/\r\n/g, '\n'), after)
    const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: after, encoding: 'utf8' })
    assert.equal(checked.status, 0, checked.stderr)
  }
  // 版本漂移的判据必须跟着合同走：断言「错误必须点名合同基线」，不在测试里写死某一代版本号
  // （旧实现写死 0.2.2-rc.1，抬 baseline 后就变成「测试红而补丁是对的」）。
  assert.throws(() => planRequestPreview(file => file.endsWith('package.json') ? files[file].replace(ENGINE_BASELINE, '9.9.9') : files[file]),
    new RegExp('requires ' + ENGINE_BASELINE.replaceAll('.', '\\.')))
  assert.throws(() => patchRequestPreview(files[PREVIEW_LOCAL].replace('const REQUEST_IMAGE_TRANSFORM_VERSION', 'const CHANGED'), 'local'), /anchor changed/)
})

test('Pi 竖屏横屏及小图：等比1600上限，不放大，不放宽路由像素/字节限制', () => {
  // Published geometry used by the real provider artifact, not a reimplementation.
  const requestImageDimensions = extract(geometry, 'requestImageDimensions')
  const project = extract(patchRequestPreview(files[PREVIEW_PI], 'pi'), 'requestImageTarget', { requestImageDimensions })
  const normal = route(2048 * 2048, 2097152)
  assert.deepEqual(project({ width: 1260, height: 2800 }, normal), { width: 720, height: 1600, ...limits(1048576) })
  assert.deepEqual(project({ width: 3200, height: 1440 }, normal), { width: 1600, height: 720, ...limits(1048576) })
  assert.deepEqual(project({ width: 480, height: 800 }, normal), { width: 480, height: 800, ...limits(1048576) })
  const { width, height, ...bytes } = project({ width: 1260, height: 2800 }, route(640000, 250000))
  assert.ok(width * height <= 640000)
  assert.deepEqual(bytes, limits(250000))
  if (splitBudget) {
    assert.deepEqual(project({ width: 2400, height: 1800 }, { ...normal, maxHeight: 600 }),
      { width: 800, height: 600, ...limits(1048576) })
    assert.deepEqual(project({ width: 1800, height: 2400 }, { ...normal, maxWidth: 600 }),
      { width: 600, height: 800, ...limits(1048576) })
  }
})

test('DeepSeek的编译产物中内联4096阈值也降至1600，文件上传不绕过预览', () => {
  const patched = patchRequestPreview(files[PREVIEW_DEEPSEEK], 'deepseek')
  const project = extract(patched, 'resolveRequestImageTarget', {
    DEFAULT_LOW_DETAIL_IMAGE_PIXEL_BUDGET: 262144,
    REQUEST_IMAGE_MAX_DIMENSION: 1600,
    deepSeekRequestImageDimensions: (width, height) => ({ width, height }),
    longEdgeDimensions: extract(geometry, 'longEdgeDimensions'),
    requestImageDimensions: extract(geometry, 'requestImageDimensions'),
    MAX_IMAGE_BYTES: 20 * 1024 * 1024,
    ...(splitBudget && { resolveRequestImageTargetBytes: extract(patched, 'resolveRequestImageTargetBytes') }),
    resolveRequestImageMaxBytes: () => 2097152,
  })
  assert.deepEqual(project({}, { width: 1260, height: 2800 }), { width: 720, height: 1600, ...limits(1048576) })
  if (splitBudget) {
    const low = project({ imageTargetBytes: 32000, imagePixelBudget: 'low' }, { width: 1800, height: 2400 })
    assert.ok(low.width * low.height <= 262144)
    assert.equal(low.imageTargetBytes, 32000)
    assert.equal(low.maxImageBytes, 1048576)
  }
})

test('小于预算的源图也进入真实压缩调用，绝不返回源字节', async () => {
  const calls = []
  const encoded = { data: new Uint8Array([5, 6]), mediaType: 'image/jpeg', width: 400, height: 800 }
  const create = extract(patchRequestPreview(files[PREVIEW_LOCAL], 'local'), 'createRequestImage', {
    longEdgeDimensions: extract(geometry, 'longEdgeDimensions'),
    pipeline: (ref, target) => { calls.push({ ref, target }); return 'pipeline' },
    encodingLadder: (pipe, alpha) => { assert.equal(pipe, 'pipeline'); assert.equal(alpha, false); return [] },
    encodeFirstWithinLimit: async () => encoded,
    isExhaustedEncoding: () => false,
  })
  const source = { ref: { width: 400, height: 800, mediaType: 'image/png' }, data: new Uint8Array([1, 2]) }
  const result = await create(source, { width: 400, height: 800, ...limits(1048576) }, false, policy)
  assert.equal(result, encoded)
  assert.notEqual(result.data, source.data)
  assert.equal(calls.length, 1)
})

test('新变换版本不复用旧透传缓存；相同策略不随请求次数改变', () => {
  const getDescriptor = source => {
    const version = source.match(/const REQUEST_IMAGE_TRANSFORM_VERSION = "([^"]+)"/)[1]
    return extract(source, 'descriptor', { REQUEST_IMAGE_TRANSFORM_VERSION: version, IMAGE_ENCODING_QUALITIES: [85, 75, 60] })
  }
  const before = getDescriptor(files[PREVIEW_LOCAL])
  const after = getDescriptor(patchRequestPreview(files[PREVIEW_LOCAL], 'local'))
  const source = { attachmentId: 'sha256:' + 'a'.repeat(64) }, target = { width: 720, height: 1600, ...limits(1048576) }
  const hash = value => createHash('sha256').update(value).digest('hex')
  assert.notEqual(hash(before(source, target, policy)), hash(after(source, target, policy)))
  assert.equal(after(source, target, policy), after(source, target, policy))
  if (splitBudget) {
    assert.notEqual(after(source, target, policy), after(source, { ...target, imageTargetBytes: 64000 }, policy))
    assert.notEqual(after(source, target, policy), after(source, target, { ...policy, byteHeadroom: 0.8 }))
  }
})

test('真实补丁CLI完整预检、写回、重复应用与负控，不只验证辅助函数', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
  const temporary = join(root, '.deploy-tmp/image-preview-cli')
  mkdirSync(temporary, { recursive: true })
  const stage = mkdtempSync(join(temporary, 'stage-'))
  for (const [file, data] of Object.entries(files)) {
    mkdirSync(dirname(join(stage, file)), { recursive: true })
    writeFileSync(join(stage, file), data)
  }
  const run = mode => spawnSync(process.execPath, [join(root, 'scripts/patches/apply-patches.mjs'), stage, mode, '--scope', 'engine', '--only', 'image-request-preview-P1,image-expiry-E1'], { encoding: 'utf8' })
  assert.equal(run('--check').status, 1)
  const applied = run('--apply')
  assert.equal(applied.status, 0, applied.stdout + applied.stderr)
  assert.equal(run('--check').status, 0)
  const again = run('--apply')
  assert.equal(again.status, 0, again.stdout + again.stderr)
  assert.match(again.stdout, /changed=0/)
  const preview = readFileSync(join(stage, PREVIEW_PI), 'utf8')
  const anchor = splitBudget ? 'budget.maxHeight ?? Infinity, 1600' : '1600 / Math.max(ref.width, ref.height)'
  assert.equal(preview.split(anchor).length, 2)
  writeFileSync(join(stage, PREVIEW_PI), preview.replace(anchor, anchor.replace('1600', '3200')))
  assert.notEqual(run('--check').status, 0)
})

test('启动覆盖资产也必须压缩小图并声明清理兼容，旧资产负控必须失败', { skip: assetPath === undefined ? 'APK startup asset is absent in this source-only checkout' : false }, async () => {
  async function probe(source) {
    const encoded = { data: new Uint8Array([7]), mediaType: 'image/jpeg', width: 400, height: 800 }
    const create = extract(source, 'createRequestImage', {
      longEdgeDimensions: extract(geometry, 'longEdgeDimensions'),
      pipeline: () => ({}), encodingLadder: () => [], encodeFirstWithinLimit: async () => encoded, isExhaustedEncoding: () => false,
    })
    const original = new Uint8Array([1, 2])
    const result = await create({ ref: { width: 400, height: 800, mediaType: 'image/png' }, data: original }, { width: 400, height: 800, ...limits(1048576) }, false, policy)
    assert.equal(result, encoded)
    const getter = source.match(/get imageExpirySupported\(\) \{ return true; \}/)?.[0]
    assert.ok(getter, 'startup override must not silently disable manual image reclamation')
    const Ready = Function('return class {' + getter + '}')()
    assert.equal(new Ready().imageExpirySupported, true)
  }
  await assert.rejects(probe(files[PREVIEW_LOCAL]))
  await probe(readFileSync(assetPath, 'utf8'))
})
