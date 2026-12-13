import { replaceOnce } from '../lib/replace-once.mjs'

const ORIGINAL = '\t\tthis.composed = this.compose();'
const BEFORE_RELEASE = '\t\tthis.composed = dshMobileComboProbeEmptyGraph();'
const INITIAL = '\t\tthis.composed = dshMobileComboProbeEmptyGraph(this.release);'
const FLUSH = '\n\t\tconst failures = [];\n\t\tthis.flush((err) => failures.push(err));'
const INLINE_SEED = '\t\tfor (const entry of ctx.loader.entries()) this.dirty.add(entry.options.name);'
const SYNCED_SEED = '\t\tthis.syncedConfig = new SyncedConfigPublisher(ctx, entries, () => {'
const SYNCED_END = '\t\t\tthis.notifyGraphChanged();\n\t\t});'

// Only entries and batches participate in the revision hash. The release is
// part of the graph even when the first activation produces no client rows.
export const INITIAL_GRAPH_HELPER = [
  'function dshMobileComboProbeEmptyGraph(release) {',
  '\tconst entries = [];',
  '\tconst batches = [];',
  '\treturn { rev: shortHash(JSON.stringify({ entries, batches })), release, entries, batches };',
  '}',
].join('\n')

const LEGACY_HELPER = [
  'function dshMobileComboProbeEmptyGraph() {',
  '\tconst entries = [];',
  '\tconst batches = [];',
  '\treturn { rev: shortHash(JSON.stringify({ entries, batches })), entries, batches };',
  '}',
].join('\n')

export function hasInitialClientGraph(source) {
  return source.includes(INITIAL + FLUSH) && source.includes(INITIAL_GRAPH_HELPER)
}

export function installInitialClientGraph(source) {
  const synced = source.includes(SYNCED_SEED)
  const before = synced ? SYNCED_END : INLINE_SEED
  const anchor = before + '\n' + ORIGINAL + FLUSH
  const start = source.indexOf(anchor)
  const release = source.indexOf('\t\tthis.release = {')
  if (release < 0 || release >= start || !source.includes('release: this.release,')
    || (synced && source.indexOf(SYNCED_SEED) >= start)) {
    throw new Error('combo-probe: unexpected client registry initialization')
  }
  return replaceOnce(source, anchor, before + '\n' + INITIAL + FLUSH, 'initial client graph')
}

export function upgradeInitialClientGraph(source) {
  if (hasInitialClientGraph(source)) return source
  const updated = replaceOnce(source, BEFORE_RELEASE + FLUSH, INITIAL + FLUSH, 'legacy initial graph')
  return replaceOnce(updated, LEGACY_HELPER, INITIAL_GRAPH_HELPER, 'legacy graph helper')
}
