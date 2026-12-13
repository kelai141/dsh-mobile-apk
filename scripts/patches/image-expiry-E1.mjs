/** Missing reclaimed images become text; passive history replay never renews image lifetime. */
import { PREVIEW_LOCAL, PREVIEW_PI, PREVIEW_DEEPSEEK } from './image-request-preview-P1.mjs'
import { assertEngineBaseline } from './engine-versions.mjs'
export const EXPIRY_MARKER = 'dsh-mobile image expiry placeholder (E1)'
export const EXPIRED_IMAGE_TEXT = '[图片已清理或文件缺失；需要当前画面时请重新截图。]'

function once(source, before, after) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  before = before.replace(/\r?\n/g, eol)
  after = after.replace(/\r?\n/g, eol)
  if (source.includes(after)) return source
  if (source.split(before).length !== 2) throw new Error('E1: image lifetime anchor changed')
  return source.replace(before, after)
}

const projector = `function dshProjectMissingImages(messages, versions) {
\t// ${EXPIRY_MARKER}
\treturn messages.map(message => ({ ...message, content: message.content.map(block =>
\t\tblock.type === "image" && block.offloaded !== true && !versions.has(block.attachment.attachmentId)
\t\t\t? { type: "text", text: ${JSON.stringify(EXPIRED_IMAGE_TEXT)} } : block) }));
}
`

export function patchImageExpiry(source, kind) {
  if (source.includes('function dshProjectMissingImages(')
    && !source.replace(/\r\n/g, '\n').includes(projector)) throw new Error('E1: image placeholder projector changed')
  if (kind === 'local') {
    source = once(source, 'import { constants, createReadStream } from "node:fs";',
      'import { constants, createReadStream, statSync, utimesSync } from "node:fs";')
    source = once(source, '\treturn prepared.ref;\n}',
      '\ttry { const now = new Date(); utimesSync(normalizedImagePath(root, prepared.ref), now, now); } catch {}\n\treturn prepared.ref;\n}')
    source = once(source, '\tasync readImage(ref, signal) {\n\t\treturn readImageFile(this.root, ref, signal);\n\t}',
      `\tget imageExpirySupported() { return true; } // ${EXPIRY_MARKER}
\tasync readImage(ref, signal) {
\t\ttry { const now = new Date(); utimesSync(normalizedImagePath(this.root, ref), now, now); } catch {}
\t\treturn readImageFile(this.root, ref, signal);
\t}`)
    source = once(source, 'stored ?? await this.readImage(ref, sharedSignal)',
      'stored ?? await readImageFile(this.root, ref, sharedSignal)')
    const policy = source.includes('this.requestImageResizePolicy') ? 'this.requestImageResizePolicy, ' : ''
    const read = `await readRequestImageFile(this.cacheRoot, stored ?? await readImageFile(this.root, ref, sharedSignal), target, ${policy}sharedSignal);`
    return once(source, `\t\t\t\treturn ${read}`,
      `\t\t\t\tconst version = ${read}
\t\t\t\t// A newly encoded preview of an old image must not gain another 120 minutes.
\t\t\t\ttry {
\t\t\t\t\tconst accessed = statSync(normalizedImagePath(this.root, ref)).mtime;
\t\t\t\t\tconst hash = String(version.variantId).replace(/^sha256:/, "");
\t\t\t\t\tutimesSync(join(this.cacheRoot, "request-images", hash.slice(0, 2), hash), accessed, accessed);
\t\t\t\t} catch {}
\t\t\t\treturn version;`)
  }
  if (kind === 'pi') {
    source = once(source, 'async function toPiContextWithImages(', projector + 'async function toPiContextWithImages(')
    if (source.includes('const refs = uniqueRequestImageRefs(split.messages);')) {
      // Preserve the upstream parallel reads and project missing images before accounting.
      return once(source, `\tconst requestImages = new Map(await Promise.all(refs.map(async (ref) => {
\t\tconst version = await attachments.readImageRequest(ref, requestImageTarget(ref, requestImagePolicy), options.signal);
\t\treturn [ref.attachmentId, version];
\t})));`, `\tconst prepared = await Promise.all(refs.map(async (ref) => {
\t\tconst target = requestImageTarget(ref, requestImagePolicy);
\t\ttry {
\t\t\tconst version = await attachments.readImageRequest(ref, target, options.signal);
\t\t\treturn [ref.attachmentId, version];
\t\t} catch (error) {
\t\t\tif (error?.code !== "ATTACHMENT_NOT_FOUND") throw error;
\t\t}
\t}));
\tconst requestImages = new Map(prepared.filter(entry => entry !== void 0));
\tsplit.messages = dshProjectMissingImages(split.messages, requestImages);`)
    }
    source = once(source,
      '(ref) => attachments.readImageRequest(ref, requestImageTarget(ref, budget), signal)',
      '(ref) => attachments.readImageRequest(ref, requestImageTarget(ref, budget), signal).catch(error => { if (error?.code === "ATTACHMENT_NOT_FOUND") return void 0; throw error; })')
    // Rollup emits parentheses around arrow arguments in the pinned build.
    source = once(source, 'for (const [index, ref] of orderedRefs.entries()) versions.set(ref.attachmentId, prepared[index]);',
      'for (const [index, ref] of orderedRefs.entries()) if (prepared[index] !== void 0) versions.set(ref.attachmentId, prepared[index]);')
    source = once(source, '\tconst split = splitSystemPrompt(options);\n\tconst requestImages = await prepareRequestImages(split.messages, attachments, requestImagePolicy, options.signal);',
      '\tconst split = splitSystemPrompt(options);\n\tconst requestImages = await prepareRequestImages(split.messages, attachments, requestImagePolicy, options.signal);\n\tsplit.messages = dshProjectMissingImages(split.messages, requestImages);')
    return source
  }
  if (kind === 'deepseek') {
    source = once(source, 'async function prepareImages(', projector + 'async function prepareImages(')
    source = once(source, '\tconst messages = projectOffloadedImages(history, (ref) => offloadedImageText(ref, access(ref)));',
      '\tlet messages = projectOffloadedImages(history, (ref) => offloadedImageText(ref, access(ref)));')
    const loop = source.includes('const refs = uniqueRequestImageRefs(messages);')
      ? 'for (const ref of refs)'
      : 'for (const message of messages) for (const ref of imageRefs(message.content)) if (!versions.has(ref.attachmentId))'
    return once(source, `\t${loop} versions.set(ref.attachmentId, await attachments.readImageRequest(ref, resolveRequestImageTarget(model, ref), signal));\n\tassertImagesFit(messages, versions, connection, "raw");`,
      `\t${loop} {
\t\ttry { versions.set(ref.attachmentId, await attachments.readImageRequest(ref, resolveRequestImageTarget(model, ref), signal)); }
\t\tcatch (error) { if (error?.code !== "ATTACHMENT_NOT_FOUND") throw error; }
\t}
\tmessages = dshProjectMissingImages(messages, versions);
\tassertImagesFit(messages, versions, connection, "raw");`)
  }
  throw new Error('E1: unknown lifetime target')
}

export function planImageExpiry(read) {
  return [[PREVIEW_LOCAL, 'local'], [PREVIEW_PI, 'pi'], [PREVIEW_DEEPSEEK, 'deepseek']].map(([file, kind]) => {
    const manifest = JSON.parse(read(file.replace(/lib\/index\.js$/, 'package.json')))
    if (manifest.name !== '@deepseek-ai/' + file.split('/').at(-3)) throw new Error('E1 requires pinned attachment and model runtimes' + ' (name mismatch)')
    assertEngineBaseline(manifest, 'E1 attachment/model runtime ' + manifest.name)
    const before = read(file)
    return { file, before, after: patchImageExpiry(before, kind) }
  })
}
