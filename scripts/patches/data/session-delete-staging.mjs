import { replaceOnce } from '../lib/replace-once.mjs'

const marker = 'dsh-mobile session delete staging'
const projects = 'return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".dsh-mkdir-")).map((e) => join(this.root, e.name));'
const activeProjects = String.raw`return entries.filter((e) => e.isDirectory() && !e.name.startsWith(".dsh-mkdir-") && !/^\.trash-(?:\d{8}-\d{6}|\d{13})-delete$/.test(e.name)).map((e) => join(this.root, e.name));`

// Session ids can contain dots. A suffix alone cannot distinguish a renamed
// directory from a valid id. Check the decoded owner and its original path.
const directory = 'function sessionDir(root, cwd, id) {\n\treturn join(projectDir(root, cwd), encodeSegment(id));\n}'
const withDeleteStage = directory + '\n' + String.raw`/* ${marker} */
function dshMobileIsDeleteStage(root, path, header) {
	if (!path.includes(".deleting-")) return false;
	const dir = dirname(path);
	const suffix = /(?:\.deleting-[0-9a-z]+)+$/.exec(dir);
	if (!suffix || !/^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(header.id)) return false;
	return dir.slice(0, suffix.index) === sessionDir(root, header.cwd, header.id);
}`

const identity = 'await this.assertStoredIdentity(selected.sourcePath, selected.sourceVersion, header, expectedId, signal);'
const listedIdentity = 'if (expectedId === void 0 && dshMobileIsDeleteStage(this.root, selected.sourcePath, header)) return void 0;\n\t\t' + identity

export const sessionDeleteStaging = {
  file: 'usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js',
  scope: 'engine',
  check(source) {
    return [withDeleteStage, activeProjects, listedIdentity].every(site => source.split(site).length === 2)
  },
  apply(source) {
    if (sessionDeleteStaging.check(source)) return source
    if (source.includes(marker) || source.includes(activeProjects) || source.includes('dshMobileIsDeleteStage')) {
      throw new Error('session-delete-staging: partial patch')
    }
    const helpers = replaceOnce(source, directory, withDeleteStage)
    const scan = replaceOnce(helpers, projects, activeProjects)
    return replaceOnce(scan, identity, listedIdentity)
  },
}
