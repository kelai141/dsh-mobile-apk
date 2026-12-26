// Only prepare-harness-rc1's detached candidate should materialize this delta.
// The HTTP/WS gate moved out of individual handlers; registration markers alone
// cannot establish that the shared dispatchers still reject before dispatch.
import { candidateLock, rc1 } from './harness-candidate.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const imports = 'packages/account/deepseek-chat-import/src/'
const remote = 'packages/client/remote-connection/src/'
const inspector = 'packages/experimental/inspector/src/'
const token = 'packages/host/authentication-token/src/'
const reviewed = {
  'packages/host/webserver/src/index.ts': 'bf77537d4cd43a58d2aace2b9ed88fce3da14a727252404818d988724aa8f0d2',
  'packages/client/connection/src/index.ts': 'ff3ae02f2f0e151822d7a1be9a0678f09c6a677df40e6dded84607aa2f74f72f',
  'packages/client/connection/src/rpc-host.ts': '41eaf30c5942c6f0fc785f3db3f7710a7840abc40479baf5a31c65dea3b9f80d',
  'packages/api/gateway/src/index.ts': 'c302052f192424b572d152f0ff1136d55e7cf8fbc9b3c13226efe6c1013a0f34',
  'packages/host/authentication-token/src/index.ts': '83db6f56a4e9e9ea40a784ab172f564fff52c6b8c2338d91fd96adfe2fc13815',
  'packages/host/authentication-token/src/browser-auth.ts': '69085b3e5fd4766d798e02657f9e98786a4c32a707fac667464b2f593862cb25',
  'packages/account/deepseek-chat-import/src/index.ts': 'e53e95172291dc04e91dc205e3e9f0f5282ec8265380fdc1c2c5109d1953df97',
  'packages/account/deepseek-chat-import/src/protocol.ts': 'cd93b1db6e9c4f2b58b1117edcc88a3baae7e0a41de42ab90ab590757663fd9b',
  'packages/client/remote-connection/src/index.ts': '789e8f399ca57f410ed2a3455bf3d0be2d25da2bb155bccab32580ea10fbc2f6',
  'packages/client/remote-connection/src/host-route.ts': '20bc8450465d469f365bc52622bc75f3265d7fdc9efc200b7edd312ead4df137',
  'packages/client/remote-connection/src/login-tickets.ts': 'f316e2a07f2c7fb143ee1524c8d4bbd55fc4b1685ddb8cf8f20d27b7ebb19f89',
  'packages/client/remote-connection/src/anonymous-assets.ts': 'da910a0e437014ac3a61ff5dd856f624ed2334885a8e10fcca331a8fc010596a',
  'packages/client/remote-connection/src/pairing-routes.ts': 'c96b262c4ca36766d7fdd77f7e4125916ac0b1a323665807cbfa858ebf607a11',
  'packages/client/remote-connection/src/pairing-requests.ts': '9b79e870f731195cea40183858b047148943a66ebdc17a21de570a5f4805fe4b',
  'packages/experimental/inspector/src/host/plugin.ts': 'f9713f7e79842a30a8596ecc1665ec3a44c370db9eae60b2753774230a8d6508',
  'packages/experimental/inspector/src/shared/web.ts': '0fac7b486a4787bbf6ac7a229201bff8cf8ee466fd217c39b9328510c9b15b03',
  'packages/bundle/base/cordis.patch.yml': 'fe32d4826a6760a87cb9ed18eb431f1db9e6cafba271d7ff5cf1237c24d43153',
  'packages/bundle/web-app/cordis.patch.yml': 'b35257903a28d7a94f44539cf0a05b4b8b8163165e52b98fab295323cb704773'
}

export function checkRc1Dispatch(upstreamDir, profileText, version = rc1.version) {
  // Reviewed bytes from bb6cdc38265d7e445b9ae6e18ff025cc918a9b87, including
  // authentication on both transports, owner-only Fetch, ticket issuance and
  // approval, the operation enum, and the two authoritative bundle manifests.
  const lock = candidateLock(version)
  const evidence = { ...reviewed }
  if (lock.cuaPatchSha256) {
    // RC2, RC4 and RC5 ship the same base and desktop-only CUA patch.
    evidence['packages/bundle/base/cordis.patch.yml'] = lock.basePatchSha256
    evidence['packages/bundle/web-app/cua.patch.yml'] = lock.cuaPatchSha256
  }
  if (lock.chatPatchSha256) {
    evidence['packages/bundle/web-app/presets/chat.patch.yml'] = lock.chatPatchSha256
  }
  for (const [file, digest] of Object.entries(evidence)) {
    assert.equal(hash(readFileSync(join(upstreamDir, file))), digest, 'Candidate route evidence changed: ' + file)
  }
  assert(!profileText.includes('@deepseek-ai/dsh-experimental-inspector'), 'Inspector must remain unmounted')
}

export function rc1RoutePolicy(policy, contract) {
  assert.equal(contract.upstream.commit, candidateLock(contract.baseline).commit)
  assert.equal(hash(JSON.stringify(policy.upstreamRoutes)), 'a57ddebe3571c4690d47ca8f01583c7973dcfb0229d83903650a988829aa0179',
    'Re-review the upstream route delta after a production policy change')
  const rows = structuredClone(policy.upstreamRoutes)
  const find = expression => rows.find(r => r.expression === expression)
  for (const expression of ['API_PATH', 'channel', 'REMOTE_STREAM_MUX_PATH']) {
    Object.assign(find(expression), {
      authMarker: "auth: 'required'", authCallMarker: "auth: 'required'",
      registrationMarker: expression === 'REMOTE_STREAM_MUX_PATH'
        ? 'mux.handleUpgrade(req, socket, head, peer as PeerScope)'
        : 'if (peer === undefined || res.destroyed) return',
      evidence: 'WebServer authorizes HTTP and upgrade before dispatch. rpc-host checks the trusted request and authenticates it; required rejects absent or revoked peers before passing PeerScope to the handler.',
    })
  }
  // No 0.2 per-handler admit(req) calls remain on the shared Fetch path.
  for (const route of rows.filter(r => r.guardedBy)) {
    route.evidence = 'The ' + route.bundleRowId + ' Fetch registration is served by the required /api carrier. WebServer performs admission and rpc-host requires the owner before route.fetch; the handler is not a standalone WebServer route.'
  }
  Object.assign(find('CONNECT_PATH'), {
    source: token + 'index.ts', bundleRowId: 'authentication-token',
    authMarker: 'auth.authorizeConnect(request, response,', authCallMarker: 'auth.authorizeConnect(request, response,',
    registrationMarker: "path: CONNECT_PATH, auth: 'anonymous'",
    evidence: 'Anonymous transport only for login. BrowserAuth.authorizeConnect checks GET, authority and launch token before issuing credentials; unauthorized requests do not proceed.',
  })
  const devtools = find('DEVTOOLS_PATH')
  const sharedPath = (name, path) => ({ file: inspector + 'shared/web.ts', marker: "export const " + name + " = '" + path + "'" })
  devtools.pathEvidence = sharedPath('INSPECTOR_DEVTOOLS_PATH', devtools.pathText)
  devtools.registrationMarker = "path: DEVTOOLS_PATH, auth: 'required'"
  find('`${DEVTOOLS_PATH').registrationMarker = "path: `${DEVTOOLS_PATH}/cdp`, auth: 'required'"
  rows.push({
    ...devtools, expression: 'INSPECTOR_STALL_PROFILE_PATH', pathText: '/inspector/stall-profiles',
    pathEvidence: sharedPath('INSPECTOR_STALL_PROFILE_PATH', '/inspector/stall-profiles'),
    registrationMarker: "path: INSPECTOR_STALL_PROFILE_PATH, auth: 'required'",
    evidence: 'The stall profile prefix, like the other three Inspector registrations, has neither a base/web-app row nor an Android profile insertion. Presence on disk does not imply mounting.',
  })

  // HMR, the old OAuth callback and the LiveShare login site no longer register.
  // Archive import moved from experimental to account and gained account import.
  const retired = new Set(['EVENTS_ENDPOINT', "'/oauth/callback'", "'/api/liveshare.ownerLoginStart'", 'UPLOAD_PATH'])
  const upstreamRoutes = rows.filter(r => !retired.has(r.expression))
  for (const [expression, suffix, body] of [['UPLOAD_PATH', 'archive', 'streaming'], ['ACCOUNT_PATH', 'account', 'buffered']]) {
    const pathText = '/api/deepseek-chat-import/' + suffix
    upstreamRoutes.push({
      source: imports + 'index.ts', form: 'fetch', expression, pathText,
      pathEvidence: { file: imports + 'protocol.ts', marker: 'export const ' + expression + " = '" + pathText + "'" },
      registrationMarker: 'path: ' + expression + ", methods: ['POST'], requestBody: '" + body + "'",
      verdict: 'protected', bundleRowId: 'deepseek-chat-import',
      guardedBy: 'packages/client/connection/src/index.ts :: web :: API_PATH',
      evidence: 'Mounted POST under authenticated /api. The rpc-host Fetch dispatcher also requires an owner principal before invoking route.fetch; request limits are not an auth boundary.',
    })
  }
  const pairing = { form: 'web', kind: 'exact', bundleRowId: 'remote-connection' }
  upstreamRoutes.push({
    ...pairing, source: remote + 'anonymous-assets.ts', expression: "'/pairing/client.js'", pathText: '/pairing/client.js',
    verdict: 'public', publicResponseMarker: "response.end(request.method === 'HEAD' ? undefined : script)",
    registrationMarker: "response.end(request.method === 'HEAD' ? undefined : script)",
    evidence: 'Only GET/HEAD for one fixed pairing script, with no-store and nosniff; no dynamic resource or credential is returned.',
  }, {
    ...pairing, source: remote + 'index.ts', expression: "'/'", pathText: '/', verdict: 'protected',
    registrationMarker: "path: '/', auth: 'anonymous'",
    authMarker: 'this.owner.connection.authentication.authenticate({', authCallMarker: 'this.readRoot(request, admitted, reading.signal)',
    evidence: 'readRoot serves index.html only with an admitted peer. Anonymous GET receives only the login page or a denial. The QR POST middleware separately checks origin, authority and consumes a one-time ticket before issuing a cookie.',
  }, {
    ...pairing, source: remote + 'pairing-routes.ts', expression: '`/pairing/${operation', pathText: null,
    dynamicPathReason: 'The scanner stops at the template brace. The reviewed loop enumerates only request, status and cancel.',
    registrationMarker: "path: `/pairing/${operation}`, auth: 'anonymous'",
    verdict: 'protected', authMarker: 'requests.poll(input.data.id as PairingRequestId, input.data.secret, authority,',
    authCallMarker: 'handleRequest(ctx, requests, lifetime.signal, issueCookie, operation, request, response)',
    evidence: 'Anonymous POST handshake accepts only bounded ticket JSON. Status/cancel must match the authority and secret. Only owner-approved requests can complete, and only completed deliveries carry cookies.',
  })
  assert.equal(upstreamRoutes.length, 29)
  return { ...policy, upstreamRoutes }
}
