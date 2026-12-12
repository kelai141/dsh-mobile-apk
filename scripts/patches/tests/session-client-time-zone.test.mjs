import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import {
  SESSION_TIME_ZONE_MARKER,
  hasSessionClientTimeZone,
  patchSessionClientTimeZone,
} from '../data/session-client-time-zone.mjs'
import { versionedFixture } from './lib/fixture.mjs'

const source = readFileSync(versionedFixture('dsh-api-session-controller', 'lib', 'client.js'), 'utf8')
const patched = patchSessionClientTimeZone(source)

// Run the resolver from the captured bundle without loading the surrounding UI.
function extractResolver(bundle) {
  const functions = bundle.match(/function resolvedClientTimeZone\(\)\{[^{}]*\}/g)
  assert.equal(functions?.length, 1)
  return functions[0]
}

function resolve(timeZone, bundle = patched) {
  class DateTimeFormat {
    resolvedOptions() {
      return { timeZone }
    }
  }
  return runInNewContext('(' + extractResolver(bundle) + ')()', { Intl: { DateTimeFormat } })
}

test('the WebView default reaches both prompt paths through one resolver', () => {
  assert.equal(resolve('+00:00', source), '+00:00')
  assert.equal(resolve('+00:00'), 'UTC')
  assert.equal(resolve('-00:00'), 'UTC')
  assert.equal(resolve('GMT'), 'UTC')
  assert.ok(patched.includes('const clientTimeZone=resolvedClientTimeZone()'))
  assert.ok(patched.includes('clientTimeZone:resolvedClientTimeZone()'))
  assert.equal(patched.replace(extractResolver(patched), extractResolver(source)), source)
})

test('all whole-hour offsets in the IANA fixed zone range keep their sign and wall time', () => {
  const instant = Date.UTC(2024, 0, 2, 12)
  for (let hours = -12; hours <= 14; hours++) {
    const offset = (hours < 0 ? '-' : '+') + String(Math.abs(hours)).padStart(2, '0') + ':00'
    const name = resolve(offset)
    assert.match(name, /^(?:UTC|Etc\/GMT[+-]\d+)$/)
    assert.equal(resolve('GMT' + offset), name)
    const format = new Intl.DateTimeFormat('en-GB', { timeZone: name, hour: '2-digit', hourCycle: 'h23' })
    assert.equal(Number(format.format(instant)), (12 + hours) % 24, offset)
  }
})

test('unrepresentable fixed offsets omit the optional field on the wire', () => {
  for (const offset of ['+05:30', 'GMT-03:30', '+05:45', '-00:30', '+15:00', '-13:00']) {
    assert.equal(JSON.stringify({ clientTimeZone: resolve(offset) }), '{}', offset)
  }
})

test('named zones and malformed values still go through the original validation', () => {
  for (const zone of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Etc/GMT+5', 'unknown', '+24:00', '-04:60', 'UTC+01']) {
    assert.equal(resolve(zone), zone)
  }
  for (const value of [undefined, null, 0, '']) {
    assert.throws(() => resolve(value), /browser time zone is unavailable/)
  }
})

test('the planner accepts exactly one intact implementation and refuses partial edits', () => {
  assert.equal(hasSessionClientTimeZone(source), false)
  assert.equal(hasSessionClientTimeZone(patched), true)
  assert.equal(patchSessionClientTimeZone(patched), patched)
  for (const invalid of [
    source.replace('function resolvedClientTimeZone()', 'function renamedTimeZone()'),
    source + extractResolver(source),
    source + '/* ' + SESSION_TIME_ZONE_MARKER + ' */',
    patched.replace('hours > 14', 'hours > 15'),
    patched + extractResolver(source),
    patched + extractResolver(patched),
  ]) {
    assert.equal(hasSessionClientTimeZone(invalid), false)
    assert.throws(() => patchSessionClientTimeZone(invalid), /one intact time zone resolver/)
  }
})
