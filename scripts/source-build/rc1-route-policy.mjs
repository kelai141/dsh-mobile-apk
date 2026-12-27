// Default and isolated RC builds share the same reviewed 0.4 route inventory.
// The HTTP/WS gate moved out of individual handlers; registration markers alone
// cannot establish that the shared dispatchers still reject before dispatch.
import { candidateLock, current } from './harness-candidate.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const reviewed = {
  'packages/host/webserver/src/index.ts': '29620c66bd4564b542234c4c2c6332111b170f87f96ef4caa451265d04c2983b',
  'packages/client/connection/src/index.ts': 'f2187a30123b9e7368ed64a6c9be65ef23d6be3266b84ff643ea57d8a6186868',
  'packages/client/connection/src/rpc-host.ts': '75a7153943a37729a2bae947255c175a58f453076e3f6fe0607a55bd41d7952c',
  'packages/api/gateway/src/index.ts': '26f64fded6ed353e0245509887a155c968c526efcc0f3991169a32201c6f8a09',
  'packages/host/authentication-token/src/index.ts': '871b94c02e55933f0b5b78b42ec77109f4cc1746316a8f809ffcc3e5c5e72cd3',
  'packages/host/authentication-token/src/browser-auth.ts': '69085b3e5fd4766d798e02657f9e98786a4c32a707fac667464b2f593862cb25',
  'packages/account/deepseek-chat-import/src/index.ts': '786f40c27f13a4c59a5d27e5b063d7a69ffd33ef2fa529dbabbe750d21911ef9',
  'packages/account/deepseek-chat-import/src/protocol.ts': 'cd93b1db6e9c4f2b58b1117edcc88a3baae7e0a41de42ab90ab590757663fd9b',
  'packages/client/remote-connection/src/index.ts': '45f37dedee3f836253a7d6d567e4cd687e05b1e2a923856ab891aecc3288fba5',
  'packages/client/remote-connection/src/host-route.ts': '20bc8450465d469f365bc52622bc75f3265d7fdc9efc200b7edd312ead4df137',
  'packages/client/remote-connection/src/login-tickets.ts': 'f316e2a07f2c7fb143ee1524c8d4bbd55fc4b1685ddb8cf8f20d27b7ebb19f89',
  'packages/client/remote-connection/src/anonymous-assets.ts': 'da910a0e437014ac3a61ff5dd856f624ed2334885a8e10fcca331a8fc010596a',
  'packages/client/remote-connection/src/pairing-routes.ts': 'c96b262c4ca36766d7fdd77f7e4125916ac0b1a323665807cbfa858ebf607a11',
  'packages/client/remote-connection/src/pairing-requests.ts': '9b79e870f731195cea40183858b047148943a66ebdc17a21de570a5f4805fe4b',
  'packages/experimental/inspector/src/host/plugin.ts': 'f9713f7e79842a30a8596ecc1665ec3a44c370db9eae60b2753774230a8d6508',
  'packages/experimental/inspector/src/shared/web.ts': '0fac7b486a4787bbf6ac7a229201bff8cf8ee466fd217c39b9328510c9b15b03',
}

export function checkRc1Dispatch(upstreamDir, profileText, version = current.version) {
  // Both transports now use connection:authentication. Pin the admission
  // and dispatch implementations as well as the actual bundle composition.
  const lock = candidateLock(version)
  const evidence = {
    ...reviewed,
    'packages/bundle/base/cordis.patch.yml': lock.basePatchSha256,
    'packages/bundle/web-app/cordis.patch.yml': lock.webPatchSha256,
    'packages/bundle/web-app/cua.patch.yml': lock.cuaPatchSha256,
    'packages/bundle/web-app/presets/chat.patch.yml': lock.chatPatchSha256,
  }
  for (const [file, digest] of Object.entries(evidence)) {
    assert.equal(hash(readFileSync(join(upstreamDir, file))), digest, 'Candidate route evidence changed: ' + file)
  }
  assert(!profileText.includes('@deepseek-ai/dsh-experimental-inspector'), 'Inspector must remain unmounted')
}

export function rc1RoutePolicy(policy, contract) {
  assert.equal(contract.upstream.commit, candidateLock(contract.baseline).commit)
  assert.equal(hash(JSON.stringify(policy.upstreamRoutes)), 'f00a09161504590c7f55ca5f4a8895a58327bcaf101d17940eb1193b65008c92',
    'Re-review the upstream route delta after a production policy change')
  return structuredClone(policy)
}
