// One Bionilux release for local, source, debug, candidate and signing inputs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'

const repo = 'kelai141/dsh-bionilux'
const pin = JSON.parse(readFileSync(new URL('./harness-040rc1.json', import.meta.url))).bionilux
const loaders = ['bionilux-loader-aarch64.so', 'bionilux-loader-x86_64.so']
const manifest = 'linux-release.json'
const assets = [...loaders, manifest, 'BUILD_INFO.json', 'SHA256SUMS']
const gate = resolve(import.meta.dirname, '../check-native-linux-loader.mjs')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

export function checkBioniluxInputs({ tag, manifestSha, loaderSha }) {
  assert.equal(tag, pin.tag, 'wrong Bionilux release')
  assert.equal(manifestSha, pin.sha256[manifest], 'wrong Bionilux manifest SHA')
  assert.equal(loaderSha, loaders.map(file => pin.sha256[file]).join(' '), 'wrong ordered Bionilux loader SHA')
}

function download(dir) {
  const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim()
  assert.match(pin.tag, /^v\d+\.\d+\.\d+$/)
  assert.equal(gh('release', 'view', pin.tag, '--repo', repo, '--json', 'isDraft,isPrerelease',
    '--jq', '(.isDraft or .isPrerelease) | not'), 'true', 'Bionilux must be a published stable release')
  assert.equal(gh('api', 'repos/' + repo + '/commits/' + pin.tag, '--jq', '.sha'), pin.source,
    'wrong Bionilux source commit')
  gh('release', 'download', pin.tag, '--repo', repo, '--dir', dir, ...assets.flatMap(file => ['--pattern', file]))
}

function checkedFile(dir, name) {
  const file = join(dir, name)
  assert(lstatSync(file).isFile(), 'not a regular Bionilux asset: ' + name)
  const data = readFileSync(file)
  assert.equal(digest(data), pin.sha256[name], 'wrong Bionilux asset: ' + name)
  return data
}

export function verifyBionilux(dir) {
  const data = Object.fromEntries(assets.map(name => [name, checkedFile(dir, name)]))
  const rows = data.SHA256SUMS.toString().split(/\r?\n/).map(line => line.trim().split(/\s+/))
  for (const loader of loaders) {
    assert.deepEqual(rows.filter(row => row[1] === loader), [[pin.sha256[loader], loader]], 'wrong loader checksum')
  }
  const info = JSON.parse(data['BUILD_INFO.json'])
  assert.deepEqual([info.tag, info.source_sha, info.mode], [pin.tag, pin.source, 'release'])
  const release = JSON.parse(data[manifest])
  assert.equal(release.version, pin.tag.slice(1))
  assert.deepEqual([...new Set(release.runtimes.map(r => r.architecture))].sort(), ['arm64', 'x64'])
  for (const abi of ['arm64', 'x86_64']) {
    execFileSync(process.execPath, [gate, '--source', dir, '--abi', abi])
  }
}

// Gradle adds the entire manifest directory to assets. Never expose the
// download directory, a second ABI or unrelated files to that source set.
export function prepareBionilux({ source = process.env.DSH_NATIVE_LINUX_LOADER_DIR,
  manifestDir = process.env.DSH_LINUX_PINNED_MANIFEST_DIR, abi, work = resolve(import.meta.dirname, '../../.deploy-tmp') } = {}) {
  work = resolve(work)
  function allocate(kind) {
    mkdirSync(work, { recursive: true })
    return mkdtempSync(join(work, 'bionilux-' + kind + '-'))
  }
  if (abi !== undefined) assert(['arm64', 'x86_64'].includes(abi), 'invalid Bionilux ABI')
  const loaderDir = source ? resolve(source) : allocate('loaders')
  if (!source) download(loaderDir)
  verifyBionilux(loaderDir)
  if (manifestDir) manifestDir = resolve(manifestDir)
  else {
    manifestDir = allocate('manifest')
    copyFileSync(join(loaderDir, manifest), join(manifestDir, manifest))
  }
  assert.deepEqual(readdirSync(manifestDir), [manifest], 'expected a manifest-only assets directory')
  checkedFile(manifestDir, manifest)
  const result = { loaderDir, manifestDir }
  if (abi) {
    result.stageDir = join(allocate('jni'), 'lib')
    execFileSync(process.execPath, [gate, '--source', loaderDir, '--abi', abi, '--stage', result.stageDir])
  }
  return result
}

export function configureBionilux() {
  const result = prepareBionilux()
  process.env.DSH_NATIVE_LINUX_LOADER_DIR = result.loaderDir
  process.env.DSH_LINUX_PINNED_MANIFEST_DIR = result.manifestDir
  return result
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { values } = parseArgs({ options: { source: { type: 'string' }, abi: { type: 'string' }, work: { type: 'string' },
    'github-env': { type: 'boolean' }, 'release-inputs': { type: 'boolean' } } })
  if (values['release-inputs']) {
    checkBioniluxInputs({ tag: process.env.BIONILUX_TAG, manifestSha: process.env.BIONILUX_MANIFEST_SHA256,
      loaderSha: process.env.BIONILUX_LOADER_SHA256 })
  } else {
    const result = prepareBionilux(values)
    if (values['github-env']) {
      for (const file of Object.values(result)) assert(!/[\r\n]/.test(file), 'invalid GitHub environment path')
      appendFileSync(process.env.GITHUB_ENV, 'DSH_NATIVE_LINUX_LOADER_DIR=' + result.loaderDir +
        '\nDSH_LINUX_PINNED_MANIFEST_DIR=' + result.manifestDir + '\n')
    }
    console.log(JSON.stringify(result))
  }
}
