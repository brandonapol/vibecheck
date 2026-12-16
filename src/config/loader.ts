import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { types as utilTypes } from 'node:util'
import { createJiti } from 'jiti'
import { configSchema, defaultConfig, type Config } from './schema.js'

const CONFIG_FILENAME = 'vibecheck.config.ts'

export function resolveJitiUrl(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve('jiti')).href
}

function isPlainObjectPrototype(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function sanitizeValue(value: unknown, seen: Set<object>): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Invalid non-finite number in vibecheck.config.ts')
    }
    return value
  }
  if (typeof value !== 'object') {
    throw new TypeError(`Invalid non-JSON value in vibecheck.config.ts: ${typeof value}`)
  }
  if (utilTypes.isProxy(value)) {
    throw new TypeError('Proxy values are not allowed in vibecheck.config.ts')
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new TypeError('Symbol properties are not allowed in vibecheck.config.ts')
  }
  if (seen.has(value)) {
    throw new TypeError('Circular reference in vibecheck.config.ts')
  }
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Object.keys(descriptors)
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) {
      throw new TypeError('Invalid non-plain array in vibecheck.config.ts')
    }
    const len = value.length
    if (keys.length !== len + 1) {
      throw new TypeError('Sparse or irregular arrays are not allowed in vibecheck.config.ts')
    }
    seen.add(value)
    const cleanArr: unknown[] = []
    for (let i = 0; i < len; i++) {
      const idxKey = String(i)
      const desc = Object.hasOwn(descriptors, idxKey) ? descriptors[idxKey] : undefined
      if (!desc || Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set') || !desc.enumerable) {
        throw new TypeError('Invalid array element descriptor in vibecheck.config.ts')
      }
      Object.defineProperty(cleanArr, i, {
        __proto__: null,
        value: sanitizeValue(desc.value, seen),
        writable: true,
        enumerable: true,
        configurable: true,
      } as PropertyDescriptor)
    }
    seen.delete(value)
    return cleanArr
  }
  if (!isPlainObjectPrototype(value)) {
    throw new TypeError('Invalid non-plain-object value in vibecheck.config.ts')
  }
  seen.add(value)
  const clean = Object.create(null) as Record<string, unknown>
  for (const key of keys) {
    const desc = descriptors[key]!
    if (Object.hasOwn(desc, 'get') || Object.hasOwn(desc, 'set')) {
      throw new TypeError(`Accessor properties are not allowed in vibecheck.config.ts: ${key}`)
    }
    if (!desc.enumerable) {
      throw new TypeError(`Non-enumerable properties are not allowed in vibecheck.config.ts: ${key}`)
    }
    if (desc.value === undefined) {
      continue
    }
    Object.defineProperty(clean, key, {
      __proto__: null,
      value: sanitizeValue(desc.value, seen),
      writable: true,
      enumerable: true,
      configurable: true,
    } as PropertyDescriptor)
  }
  seen.delete(value)
  return clean
}

/** Validates that a config export consists strictly of plain JSON-compatible data
 *  (no Proxies, getters/setters, non-enumerable keys, symbols, functions/toJSON, or cycles)
 *  and materializes a fresh null-prototype object graph. */
export function sanitizePlainConfigData(root: unknown): Record<string, unknown> {
  if (utilTypes.isProxy(root)) {
    throw new TypeError('Proxy values are not allowed in vibecheck.config.ts')
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new TypeError('vibecheck.config.ts must default-export a plain configuration object')
  }
  return sanitizeValue(root, new Set()) as Record<string, unknown>
}

function configExport(mod: unknown): unknown {
  if (mod !== null && typeof mod === 'object' && !utilTypes.isProxy(mod)) {
    const desc = Object.getOwnPropertyDescriptor(mod, 'default')
    if (
      desc?.enumerable &&
      !Object.hasOwn(desc, 'get') &&
      !Object.hasOwn(desc, 'set') &&
      desc.value !== undefined &&
      desc.value !== null
    ) {
      return desc.value
    }
  }
  return mod
}

/** Load and validate a TypeScript config file under plain Node via `jiti`. */
export async function importTsConfigFile(configPath: string): Promise<Config> {
  const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false })
  const loaded = await jiti.import(resolve(configPath), { default: true })
  return configSchema.parse(sanitizePlainConfigData(loaded))
}

export async function loadConfig(
  cwd?: string,
  readConfig?: (configPath: string) => Promise<unknown>,
): Promise<Config> {
  const dir = cwd ?? process.cwd()
  const configPath = resolve(dir, CONFIG_FILENAME)

  if (!existsSync(configPath)) {
    return defaultConfig
  }

  if (readConfig) {
    return configSchema.parse(sanitizePlainConfigData(configExport(await readConfig(configPath))))
  }

  return importTsConfigFile(configPath)
}
