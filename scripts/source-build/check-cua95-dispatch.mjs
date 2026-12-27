// Shared by the dispatch preflight, candidate staging and final APK verification.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const repository = 'kelai141/dsh-mobile-apk'
const workflow = repository + '/.github/workflows/candidate-040rc1-managed-cua95.yml@refs/heads/main'

export function checkCua95Dispatch(abi, source, env = process.env) {
  assert(env.GITHUB_ACTIONS === 'true' && env.DSH_RC2_CUA95 === 'true'
    && env.GITHUB_REPOSITORY === repository && env.GITHUB_EVENT_NAME === 'workflow_dispatch'
    && env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_WORKFLOW_REF === workflow,
  'CUA95 requires the dedicated manual workflow on upstream main')
  assert(/^[a-f0-9]{40}$/.test(source) && source === env.DSH_CUA95_EXPECTED_SHA
    && source === env.GITHUB_SHA && source === env.GITHUB_WORKFLOW_SHA,
  'CUA95 expected_sha must match the exact checkout, event and workflow commit')
  assert(['arm64', 'x86_64'].includes(abi) && abi === env.DSH_CUA95_ABI
    && !['DSH_RC2_CUA_LOCAL', 'DSH_RC2_PREVIEW_2', 'DSH_PREVIEW_3', 'DSH_RC2_CUA91', 'DSH_RC2_CUA92', 'DSH_RC2_CUA93', 'DSH_RC2_CUA94']
      .some(key => env[key] === 'true')
    && !['DSH_CUA91_EXPECTED_SHA', 'DSH_CUA92_EXPECTED_SHA', 'DSH_CUA93_EXPECTED_SHA', 'DSH_CUA94_EXPECTED_SHA'].some(key => env[key]),
  'invalid CUA95 ABI or mixed candidate')
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  checkCua95Dispatch(process.argv[2], head)
  if (process.argv[3] !== undefined) assert.equal(process.argv[3], head, 'CUA95 source changed')
}
