export const SESSION_TIME_ZONE_MARKER = 'dsh-mobile session client time zone (#1950)'

const RESOLVER = 'function resolvedClientTimeZone()'
const ORIGINAL = RESOLVER + '{const timeZone=new Intl.DateTimeFormat().resolvedOptions().timeZone;' +
  'if(typeof timeZone!==`string`||timeZone.length===0)throw new Error(`browser time zone is unavailable`);return timeZone}'

// ECMA-402 allows ±HH:MM. IANA Etc/GMT names use the opposite sign and
// cover only whole hours from UTC-12 through UTC+14. Other fixed offsets
// have no exact entry, so omit the optional field without guessing a region.
const PATCHED = ORIGINAL.replace('return timeZone}', [
  '/* ' + SESSION_TIME_ZONE_MARKER + ' */',
  'if(timeZone==="GMT")return "UTC";',
  'const offset=/^(?:GMT)?([+-])([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(timeZone);',
  'if(!offset)return timeZone;',
  'const hours=Number(offset[1]+offset[2]);',
  'if(offset[3]!=="00"||hours < -12||hours > 14)return void 0;',
  'if(hours===0)return "UTC";',
  'return "Etc/GMT"+(hours>0?"-":"+")+Math.abs(hours)}',
].join(''))

function hasOneResolver(source) {
  return source.split(RESOLVER).length === 2
}

export function hasSessionClientTimeZone(source) {
  return hasOneResolver(source) && source.includes(PATCHED) &&
    source.split(SESSION_TIME_ZONE_MARKER).length === 2
}

export function patchSessionClientTimeZone(source) {
  if (hasSessionClientTimeZone(source)) return source
  if (source.includes(SESSION_TIME_ZONE_MARKER) || !hasOneResolver(source) || !source.includes(ORIGINAL)) {
    throw new Error('session-client-time-zone-1950: expected one intact time zone resolver')
  }
  return source.replace(ORIGINAL, () => PATCHED)
}
