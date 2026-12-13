// Exercise the real gate against isolated policy copies, never edit upstream.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scripts = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(tmpdir(), 'rc1-route-test-'))
try {
  const policy = JSON.parse(readFileSync(join(scripts, 'api-route-auth-policy.json'), 'utf8'))
  const path = join(dir, 'negative.json')
  const row = key => policy.upstreamRoutes.find(r => r.expression === key)
  row('API_PATH').authCallMarker = "auth: 'anonymous'"
  row('ACCOUNT_PATH').registrationMarker = "path: ACCOUNT_PATH, methods: ['GET']"
  row('INSPECTOR_STALL_PROFILE_PATH').packageName = '@deepseek-ai/dsh-client-connection'
  row('CONNECT_PATH').authCallMarker = 'connection.authorizeConnect(req, res)'
  row('`/pairing/${operation').authMarker = 'unknownTicketCheck()'
  policy.upstreamRoutes = policy.upstreamRoutes.filter(r => r.expression !== "'/pairing/client.js'")
  writeFileSync(path, JSON.stringify(policy))
  const result = spawnSync(process.execPath, [join(scripts, 'check-api-route-auth.mjs'), '--require', '--policy', path], { encoding: 'utf8' })
  assert.equal(result.status, 1, result.error?.message ?? result.stdout)
  const errors = (result.stdout + result.stderr).split('\n').filter(line => line.startsWith('FAIL '))
  for (const failure of ["auth: 'anonymous'", "methods: ['GET']", 'packageName', 'connection.authorizeConnect(req, res)', 'unknownTicketCheck()', "'/pairing/client.js'"]) {
    assert(errors.some(line => line.includes(failure)), 'Missing expected rejection: ' + failure + '\n' + errors.join('\n'))
  }
  console.log('RC1 route negative controls passed: admission, method, mount, login, pairing ticket, inventory.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
