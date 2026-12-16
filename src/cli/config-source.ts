import { execa } from 'execa'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { detectConfigWeakening, type ConfigWeakeningViolation } from '../analyzers/config-diff.js'
import { importTsConfigFile, loadConfig, resolveJitiUrl, sanitizePlainConfigData } from '../config/loader.js'
import { configSchema, defaultConfig, type Config } from '../config/schema.js'
import { resolveMergeBase } from './worktree.js'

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
import { writeSync as fsWriteSync } from 'node:fs';
import { types as utilTypes } from 'node:util';

const isProxy = utilTypes.isProxy;
const BufferConcat = Buffer.concat;
const BufferFrom = Buffer.from;
const BufferIsBuffer = Buffer.isBuffer;
const bufferToString = Function.prototype.call.bind(Buffer.prototype.toString);
const jsonParse = JSON.parse;
const jsonStringify = JSON.stringify;
const processExit = process.exit.bind(process);
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const getOwnPropertySymbols = Object.getOwnPropertySymbols;
const hasOwn = Object.hasOwn;
const objectKeys = Object.keys;
const objectCreate = Object.create;
const defineProperty = Object.defineProperty;
const objectPrototype = Object.prototype;
const arrayIsArray = Array.isArray;
const arrayPrototype = Array.prototype;
const reflectDeleteProperty = Reflect.deleteProperty;
const numberIsFinite = Number.isFinite;
const SetCtor = Set;
const setAdd = Function.prototype.call.bind(Set.prototype.add);
const setDelete = Function.prototype.call.bind(Set.prototype.delete);
const setHas = Function.prototype.call.bind(Set.prototype.has);
const TypeErrorCtor = TypeError;
const StringCtor = String;

function sanitizeValue(val, seen) {
  if (val === null || typeof val === 'boolean' || typeof val === 'string') {
    return val;
  }
  if (typeof val === 'number') {
    if (!numberIsFinite(val)) {
      throw new TypeErrorCtor('Invalid non-finite number in vibecheck.config.ts');
    }
    return val;
  }
  if (typeof val !== 'object') {
    throw new TypeErrorCtor('Invalid non-JSON value in vibecheck.config.ts: ' + typeof val);
  }
  if (isProxy(val)) {
    throw new TypeErrorCtor('Proxy values are not allowed in vibecheck.config.ts');
  }
  if (getOwnPropertySymbols(val).length > 0) {
    throw new TypeErrorCtor('Symbol properties are not allowed in vibecheck.config.ts');
  }
  if (setHas(seen, val)) {
    throw new TypeErrorCtor('Circular reference in vibecheck.config.ts');
  }
  const descriptors = getOwnPropertyDescriptors(val);
  const keys = objectKeys(descriptors);
  if (arrayIsArray(val)) {
    if (getPrototypeOf(val) !== arrayPrototype) {
      throw new TypeErrorCtor('Invalid non-plain array in vibecheck.config.ts');
    }
    const lenDesc = hasOwn(descriptors, 'length') ? descriptors.length : undefined;
    const len = lenDesc ? lenDesc.value : -1;
    if (typeof len !== 'number' || keys.length !== len + 1) {
      throw new TypeErrorCtor('Sparse or irregular arrays are not allowed in vibecheck.config.ts');
    }
    setAdd(seen, val);
    const cleanArr = [];
    for (let i = 0; i < len; i++) {
      const idxKey = StringCtor(i);
      const desc = hasOwn(descriptors, idxKey) ? descriptors[idxKey] : undefined;
      if (!desc || hasOwn(desc, 'get') || hasOwn(desc, 'set') || !desc.enumerable) {
        throw new TypeErrorCtor('Invalid array element descriptor in vibecheck.config.ts');
      }
      defineProperty(cleanArr, i, {
        __proto__: null,
        value: sanitizeValue(desc.value, seen),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    setDelete(seen, val);
    return cleanArr;
  }
  const proto = getPrototypeOf(val);
  if (proto !== objectPrototype && proto !== null) {
    throw new TypeErrorCtor('Invalid non-plain-object value in vibecheck.config.ts');
  }
  setAdd(seen, val);
  const clean = objectCreate(null);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const desc = descriptors[key];
    if (hasOwn(desc, 'get') || hasOwn(desc, 'set')) {
      throw new TypeErrorCtor('Accessor properties are not allowed in vibecheck.config.ts: ' + key);
    }
    if (!desc.enumerable) {
      throw new TypeErrorCtor('Non-enumerable properties are not allowed in vibecheck.config.ts: ' + key);
    }
    if (desc.value === undefined) {
      continue;
    }
    defineProperty(clean, key, {
      __proto__: null,
      value: sanitizeValue(desc.value, seen),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  setDelete(seen, val);
  return clean;
}

try {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(BufferIsBuffer(chunk) ? chunk : BufferFrom(chunk));
  }
  const { configPath, nonce, jitiUrl } = jsonParse(bufferToString(BufferConcat(chunks), 'utf8'));
  const jitiMod = await import(jitiUrl);
  const createJiti = jitiMod.createJiti ?? jitiMod.default?.createJiti ?? jitiMod.default;
  const jiti = createJiti(configPath, { moduleCache: false, fsCache: false });
  const exported = await jiti.import(configPath, { default: true });
  if (isProxy(exported)) {
    throw new TypeErrorCtor('Proxy values are not allowed in vibecheck.config.ts');
  }
  if (exported === null || typeof exported !== 'object' || arrayIsArray(exported)) {
    throw new TypeErrorCtor('vibecheck.config.ts must default-export a plain configuration object');
  }
  const cleanRoot = sanitizeValue(exported, new SetCtor());
  if (
    getPrototypeOf(arrayPrototype) !== objectPrototype ||
    getPrototypeOf(objectPrototype) !== null ||
    !reflectDeleteProperty(arrayPrototype, 'toJSON') ||
    !reflectDeleteProperty(objectPrototype, 'toJSON')
  ) {
    throw new TypeErrorCtor('Prototype tampering is not allowed in vibecheck.config.ts');
  }
  const serialized = jsonStringify(cleanRoot);
  const startMarker = '__VIBECHECK_CONFIG_' + nonce + '__';
  const endMarker = '__END_VIBECHECK_CONFIG_' + nonce + '__';
  fsWriteSync(1, '\\n' + startMarker + serialized + endMarker + '\\n');
  processExit(0);
} catch (err) {
  let msg = 'Unknown error evaluating vibecheck.config.ts';
  try {
    msg = err && typeof err === 'object' && 'message' in err ? StringCtor(err.message) : StringCtor(err);
  } catch {}
  try {
    fsWriteSync(2, msg + '\\n');
  } catch {}
  processExit(1);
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
  return configSchema.parse(sanitizePlainConfigData(JSON.parse(rawJson)))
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
  /** The ref the config came from; null in head mode. */
  baseRef: string | null
  /** Common ancestor commit between baseRef and HEAD used for diffs and config baseline; null in head mode. */
  mergeBase: string | null
  config: Config
  /** How the working-tree config weakens the merge-base config; always empty in head mode. */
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
 *  weakening detection against the branch's merge-base baseline. */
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
    return { mode: 'head', baseRef: null, mergeBase: null, config: headConfig, configViolations: [] }
  }
  const fallbackBranch = head
    ? head.protectedBranch
    : env.GITHUB_BASE_REF || env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME || defaultConfig.protectedBranch
  const ref = baseRef ?? `origin/${fallbackBranch}`
  const readBase = readAtRef ?? (targetRef => readConfigAtRef(targetRef, undefined, dir))
  const evalBase = evaluate ?? (source => evaluateConfigSource(source, dir))
  const evalHead = loadHead ?? (targetDir => evaluateHeadConfigIsolated(targetDir, { env }))

  const mergeBase = readAtRef ? ref : await resolveMergeBase(ref, 'HEAD', dir)
  const tipSource = await readBase(ref)
  const base = tipSource === null ? defaultConfig : await evalBase(tipSource)

  let mergeBaseConfig = base
  if (mergeBase !== ref) {
    const mbSource = await readBase(mergeBase)
    if (mbSource !== tipSource) {
      mergeBaseConfig = mbSource === null ? defaultConfig : await evalBase(mbSource)
    }
  }

  const headConfig = head ?? (await evalHead(dir))
  return {
    mode: 'base',
    baseRef: ref,
    mergeBase,
    config: base,
    configViolations: detectConfigWeakening(mergeBaseConfig, headConfig),
  }
}
