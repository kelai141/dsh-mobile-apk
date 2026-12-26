// Resolve the production manifest once. Older and isolated manifests can
// already be flattened to a single architecture.
export function overlayForAbi(manifest, abi) {
  const { vendorByAbi, ...resolved } = manifest
  if (vendorByAbi === undefined) return manifest
  if (!['arm64', 'x86_64'].includes(abi) || !Object.hasOwn(vendorByAbi, abi)) {
    throw new Error('Specify --abi arm64 or --abi x86_64 for this engine overlay')
  }
  const binary = '@koromix/koffi-android-' + (abi === 'arm64' ? 'arm64' : 'x64')
  const selected = vendorByAbi[abi]
  if (Object.keys(manifest.vendorTop).some(name => name.startsWith('@koromix/koffi-android-')) ||
      Object.keys(selected).length !== 1 || !manifest.vendorTop.koffi || selected[binary] !== manifest.vendorTop.koffi) {
    throw new Error('Koffi native package does not match the runtime for ' + abi)
  }
  return { ...resolved, vendorTop: { ...manifest.vendorTop, ...selected } }
}
