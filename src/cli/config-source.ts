import { execa } from 'execa'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detectConfigWeakening, type ConfigWeakeningViolation } from '../analyzers/config-diff.js'
import { importTsConfigFile, loadConfig, resolveJitiUrl } from '../config/loader.js'
import { configSchema, defaultConfig, type Config } from '../config/schema.js'

const CONFIG_FILENAME = 'vibecheck.config.ts'

type Git = (args: string[]) => Promise<string>

function makeGit(cwd?: string): Git {
  return async args => (await execa('git', args, cwd ? { cwd } : undefined)).stdout
}

const SAFE_CHILD_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
] as const

const CHILD_CONFIG_EVAL_SCRIPT = `
const stdoutWrite = process.stdout.write.bind(process.stdout);
const stderrWrite = process.stderr.write.bind(process.stderr);
const processExit = process.exit.bind(process);
const jsonStringify = JSON.stringify;
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { configPath, nonce, jitiUrl } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const jitiMod = await import(jitiUrl);
  const createJiti = jitiMod.createJiti ?? jitiMod.default?.createJiti ?? jitiMod.default;
  const jiti = createJiti(configPath, { moduleCache: false, fsCache: false });
  const exported = await jiti.import(configPath, { default: true });
  if (exported === null || typeof exported !== 'object') {
    throw new TypeError('vibecheck.config.ts must default-export a plain configuration object');
  }
  const rootProto = Object.getPrototypeOf(exported);
  if (rootProto !== Object.prototype && rootProto !== null) {
    throw new TypeError('vibecheck.config.ts must default-export a plain configuration object');
  }
  const serialized = jsonStringify(exported, function (key, value) {
    const raw = key === '' ? exported : this[key];
    if (typeof raw === 'function' || typeof raw === 'symbol' || typeof raw === 'bigint') {
      throw new TypeError('Invalid non-JSON value in vibecheck.config.ts: ' + typeof raw);
    }
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      const proto = Object.getPrototypeOf(raw);
      if (proto !== Object.prototype && proto !== null) {
        throw new TypeError('Invalid non-plain-object value in vibecheck.config.ts');
      }
    }
    return value;
  });
  const startMarker = '__VIBECHECK_CONFIG_' + nonce + '__';
  const endMarker = '__END_VIBECHECK_CONFIG_' + nonce + '__';
  stdoutWrite('\\n' + startMarker + serialized + endMarker + '\\n', () => processExit(0));
} catch (err) {
  const msg = err && typeof err === 'object' && 'message' in err ? err.message : String(err);
  stderrWrite(String(msg) + '\\n', () => processExit(1));
}
`

/** Strict allowlist environment for evaluating untrusted head configs without CI secrets. */
export function buildIsolatedConfigEnv(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const scrubbed: Record<string, string> = {}
  for (const key of SAFE_CHILD_ENV_KEYS) {
    const value = env[key]
    if (value !== undefined) {
      scrubbed[key] = value
    }
  }
  return scrubbed
}

/** Evaluates `<dir>/vibecheck.config.ts` in an isolated, secret-scrubbed Node subprocess.
 *  Fails closed on timeout, non-zero exit, invalid export, or premature `process.exit(0)`. */
export async function evaluateHeadConfigIsolated(
  dir: string,
  options?: { env?: Record<string, string | undefined>; timeoutMs?: number },
): Promise<Config> {
  const configPath = resolve(dir, CONFIG_FILENAME)
  if (!existsSync(configPath)) {
    return defaultConfig
  }
  const nonce = randomUUID()
  const startMarker = `__VIBECHECK_CONFIG_${nonce}__`
  const endMarker = `__END_VIBECHECK_CONFIG_${nonce}__`
  const payload = JSON.stringify({
    configPath,
    nonce,
    jitiUrl: resolveJitiUrl(),
  })
  const result = await execa(
    process.execPath,
    ['--input-type=module', '-e', CHILD_CONFIG_EVAL_SCRIPT],
    {
      cwd: dir,
      input: payload,
      env: buildIsolatedConfigEnv(options?.env ?? process.env),
      extendEnv: false,
      reject: false,
      timeout: options?.timeoutMs ?? 15_000,
    },
  )
  if (result.timedOut) {
    throw new Error(`Timed out evaluating ${CONFIG_FILENAME} in isolated subprocess`)
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout || `exited with code ${result.exitCode}`).trim()
    throw new Error(`Failed to evaluate ${CONFIG_FILENAME}: ${detail}`)
  }
  const startIndex = result.stdout.lastIndexOf(startMarker)
  const payloadStart = startIndex + startMarker.length
  const endIndex = startIndex === -1 ? -1 : result.stdout.indexOf(endMarker, payloadStart)
  if (endIndex === -1) {
    throw new Error(
      `Failed to evaluate ${CONFIG_FILENAME}: process exited 0 without returning a configuration`,
    )
  }
  const rawJson = result.stdout.slice(payloadStart, endIndex)
  return configSchema.parse(JSON.parse(rawJson))
}

/** The config file's source at `ref`, or null when that ref has none.
 *  An unreadable ref is an error: checking against nothing would trust the
 *  branch under review. */
export async function readConfigAtRef(ref: string, git?: Git, cwd?: string): Promise<string | null> {
  const run = git ?? makeGit(cwd)
  try {
    return await run(['show', `${ref}:${CONFIG_FILENAME}`])
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return null
    throw new Error(
      `Could not read ${CONFIG_FILENAME} from '${ref}': ${stderr.trim().replace(/\.$/, '')}. ` +
        'In CI, check out with fetch-depth: 0 so the base branch is available.',
    )
  }
}

/** Evaluates config source that only exists in git. It is written next to the
 *  real config so its imports (`vibecheck-tdd`) resolve the same way. */
export async function evaluateConfigSource(source: string, dir: string): Promise<Config> {
  const path = resolve(dir, `.vibecheck-base-${randomUUID()}.config.ts`)
  writeFileSync(path, source)
  try {
    return await importTsConfigFile(path)
  } finally {
    rmSync(path, { force: true })
  }
}

export type ResolvedCheckConfig = {
  /** 'base' when the config came from the base ref, 'head' when from the working tree. */
  mode: 'base' | 'head'
  /** The ref the config came from and semantic diff compares against; null in head mode. */
  baseRef: string | null
  config: Config
  /** How the working-tree config weakens the base; always empty in head mode. */
  configViolations: ConfigWeakeningViolation[]
}

export type ResolveCheckConfigOptions = {
  /** Optional pre-loaded head config (for unit tests). When omitted, loaded directly in
   *  head mode or inside an isolated secret-scrubbed subprocess in base/CI mode. */
  head?: Config
  env: Record<string, string | undefined>
  /** From --base. Never taken from the head config, which could point at itself. */
  baseRef?: string
  /** Project directory (defaults to process.cwd()). */
  cwd?: string
  readAtRef?: (ref: string) => Promise<string | null>
  evaluate?: (source: string) => Promise<Config>
  loadHead?: (dir: string) => Promise<Config>
}

/** In CI, or when a base ref is given, the base branch's config is resolved first as
 *  the source of truth and the branch's own config is evaluated in isolation only for
 *  weakening detection. */
export async function resolveCheckConfig({
  head,
  env,
  baseRef,
  cwd,
  readAtRef,
  evaluate,
  loadHead,
}: ResolveCheckConfigOptions): Promise<ResolvedCheckConfig> {
  const dir = cwd ?? process.cwd()
  if (!baseRef && !env.CI) {
    const headConfig = head ?? (await loadConfig(dir))
    return { mode: 'head', baseRef: null, config: headConfig, configViolations: [] }
  }
  const fallbackBranch = head
    ? head.protectedBranch
    : env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || defaultConfig.protectedBranch
  const ref = baseRef ?? `origin/${fallbackBranch}`
  const readBase = readAtRef ?? (targetRef => readConfigAtRef(targetRef, undefined, dir))
  const evalBase = evaluate ?? (source => evaluateConfigSource(source, dir))
  const evalHead = loadHead ?? (targetDir => evaluateHeadConfigIsolated(targetDir, { env }))

  const source = await readBase(ref)
  const base = source === null ? defaultConfig : await evalBase(source)
  const headConfig = head ?? (await evalHead(dir))
  return { mode: 'base', baseRef: ref, config: base, configViolations: detectConfigWeakening(base, headConfig) }
}
