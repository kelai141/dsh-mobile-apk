// Vitest must execute the same published Client factories as WebView. Package roots
// export Host plugins, even though their declarations describe the browser side.
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { compileFunction } from 'node:vm'
import * as React from 'react'
import * as ReactDOM from 'react-dom'
import * as jsx from 'react/jsx-runtime'
import * as store from '@deepseek-ai/dsh-client-store'

type Factory = { id: string; chunk?: string; factory: (request: (id: string) => unknown) => Record<string, unknown> }
const resolve = createRequire(import.meta.url).resolve
const requested = JSON.parse(readFileSync(resolve('../package.json'), 'utf8')).devDependencies
const loaded = new Map<string, Record<string, unknown>>()

function verify(id: string) {
  const actual = JSON.parse(readFileSync(resolve(id + '/package.json'), 'utf8')).version
  if (!actual || actual !== requested[id]) throw new Error(id + ' expected ' + requested[id] + ', loaded ' + actual)
}

export function loadBundle(source: string, deps: Record<string, unknown> = {}, expected?: string) {
  verify('@deepseek-ai/dsh-client-store')
  const modules = new Map<string, unknown>(Object.entries({
    react: React, 'react/jsx-runtime': jsx, 'react-dom': ReactDOM, '@deepseek-ai/dsh-client-store': store, ...deps,
  }))
  const request = (id: string) => {
    if (modules.has(id)) return modules.get(id)
    if (id.endsWith('/client') && modules.has(id.slice(0, -7))) return modules.get(id.slice(0, -7))
    throw new Error('Unregistered client dependency ' + id)
  }
  const rows: Factory[] = []
  const target = typeof window === 'undefined' ? {} : window
  const previous = Object.getOwnPropertyDescriptor(target, '__ModuleLoader__')
  Object.defineProperty(target, '__ModuleLoader__', { value: { load: (row: Factory) => { rows.push(row) } }, configurable: true })
  try {
    compileFunction(source, ['window', 'require'])(target, request)
    let entry: Factory | undefined
    for (const row of rows) {
      if (expected && row.id !== expected) throw new Error('Unexpected client identity ' + row.id)
      if (row.chunk) {
        const path = './' + row.chunk
        if (modules.has(path)) throw new Error('Duplicate client chunk ' + path)
        modules.set(path, row.factory(request))
      } else if (entry) throw new Error('Duplicate client entry')
      else entry = row
    }
    if (!entry) throw new Error('Missing client entry')
    return entry.factory(request)
  } finally {
    if (previous) Object.defineProperty(target, '__ModuleLoader__', previous)
    else Reflect.deleteProperty(target, '__ModuleLoader__')
  }
}

export function publishedClient(name: 'primitives' | 'slots' | 'dockkit') {
  const id = '@deepseek-ai/dsh-client-ui-' + name
  const prior = loaded.get(id)
  if (prior) return prior
  verify(id)
  const deps = name === 'dockkit' ? { '@deepseek-ai/dsh-client-ui-primitives': publishedClient('primitives') } : {}
  const result = loadBundle(readFileSync(resolve(id + '/client'), 'utf8'), deps, id)
  loaded.set(id, result)
  return result
}
