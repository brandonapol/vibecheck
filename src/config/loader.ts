import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createJiti } from 'jiti'
import { configSchema, defaultConfig, type Config } from './schema.js'

const CONFIG_FILENAME = 'vibecheck.config.ts'

export function resolveJitiUrl(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve('jiti')).href
}

function configExport(mod: unknown): unknown {
  if (mod !== null && typeof mod === 'object' && 'default' in mod) {
    const value = (mod as { default: unknown }).default
    if (value !== undefined && value !== null) return value
  }
  return mod
}

/** Load and validate a TypeScript config file under plain Node via `jiti`. */
export async function importTsConfigFile(configPath: string): Promise<Config> {
  const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false })
  const loaded = await jiti.import(resolve(configPath), { default: true })
  return configSchema.parse(configExport(loaded))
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
    return configSchema.parse(configExport(await readConfig(configPath)))
  }

  return importTsConfigFile(configPath)
}
