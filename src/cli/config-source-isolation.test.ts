import { execa } from 'execa'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as buildTsup } from 'tsup'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  buildIsolatedConfigEnv,
  evaluateHeadConfigIsolated,
  readConfigAtRef,
  resolveCheckConfig,
} from './config-source.js'
import { importTsConfigFile, loadConfig, resolveJitiUrl } from '../config/loader.js'
import { defaultConfig, defineConfig } from '../config/schema.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')

let buildDir = ''

beforeAll(async () => {
  buildDir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-pkg-'))
  copyFileSync(join(repoRoot, 'package.json'), join(buildDir, 'package.json'))
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(join(repoRoot, 'node_modules'), join(buildDir, 'node_modules'), linkType)

  await buildTsup({
    config: false,
    entry: { index: join(repoRoot, 'src', 'index.ts') },
    outDir: join(buildDir, 'dist'),
    format: ['esm', 'cjs'],
    outExtension({ format }) {
      return { js: format === 'cjs' ? '.cjs' : '.js' }
    },
    dts: false,
    clean: false,
    shims: true,
    external: ['jiti'],
    silent: true,
    tsconfig: join(repoRoot, 'tsconfig.json'),
  })
}, 30_000)

afterAll(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true })
  buildDir = ''
})

function linkPackage(dir: string): void {
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(
    buildDir,
    join(dir, 'node_modules', 'vibecheck-tdd'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

describe('buildIsolatedConfigEnv & resolveJitiUrl', () => {
  it('resolves jiti as a file URL from vibecheck dependencies', () => {
    const url = resolveJitiUrl()
    expect(url.startsWith('file://')).toBe(true)
    expect(url).toContain('jiti')
  })

  it('retains only safe allowlisted OS variables and strips CI and token variables', () => {
    const scrubbed = buildIsolatedConfigEnv({
      PATH: '/usr/bin:/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
      TEMP: undefined,
      VIBECHECK_HIDDEN_TESTS_KEY: '/tmp/hidden-key',
      VIBECHECK_CUSTOM: 'secret',
      HIDDEN_KEY: 'ssh-rsa-secret',
      GITHUB_TOKEN: 'ghs_secret',
      GITHUB_TOKEN_FILE: '/run/secrets/gh',
      GITHUB_ENV: '/tmp/gh_env',
      GH_TOKEN: 'ghp_secret',
      CI: 'true',
      CI_JOB_TOKEN: 'gitlab_secret',
      GITLAB_CI: 'true',
      RUNNER_TEMP: '/tmp/runner',
      NPM_TOKEN: 'npm_secret',
      NODE_OPTIONS: '--require ./evil.js',
      VITEST: 'true',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      AWS_SECRET_ACCESS_KEY: 'aws_secret',
    })

    expect(scrubbed).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/home/runner',
      TMPDIR: '/tmp',
      LANG: 'C.UTF-8',
    })
  })
})

describe('evaluateHeadConfigIsolated', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns defaultConfig when vibecheck.config.ts does not exist', async () => {
    const dir = makeTempDir('vibecheck-iso-missing-')
    const config = await evaluateHeadConfigIsolated(dir)
    expect(config).toEqual(defaultConfig)
  })

  it('evaluates a TypeScript config with noisy stdout and scrubs secrets from child env', async () => {
    const dir = makeTempDir('vibecheck-iso-valid-')
    linkPackage(dir)
    const dumpFile = join(dir, 'env-dump.json')
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      [
        "import { writeFileSync } from 'node:fs'",
        "import { defineConfig, type Config } from 'vibecheck-tdd'",
        'enum Score { Gate = 88 }',
        "console.log('noisy banner before config export')",
        `writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(process.env))`,
        "const threshold: Config['threshold'] = Score.Gate",
        'export default defineConfig({ threshold, languages: undefined })',
        '',
      ].join('\n'),
    )

    const config = await evaluateHeadConfigIsolated(dir, {
      env: {
        ...process.env,
        VIBECHECK_HIDDEN_TESTS_KEY: '/tmp/secret-key',
        GITHUB_TOKEN: 'ghs_secret',
        CI: 'true',
      },
    })
    expect(config.threshold).toBe(88)
    expect(existsSync(dumpFile)).toBe(true)

    const dumped = JSON.parse(readFileSync(dumpFile, 'utf8')) as Record<string, string | undefined>
    expect(dumped.VIBECHECK_HIDDEN_TESTS_KEY).toBe(undefined)
    expect(dumped.GITHUB_TOKEN).toBe(undefined)
    expect(dumped.CI).toBe(undefined)
  }, 30_000)

  it('fails closed when vibecheck.config.ts exits 0 prematurely without exporting config', async () => {
    const dir = makeTempDir('vibecheck-iso-exit0-')
    writeFileSync(join(dir, 'vibecheck.config.ts'), "console.log('PASS')\nprocess.exit(0)\n")

    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(
      /without returning a configuration/,
    )
  }, 30_000)

  it('fails closed on thrown error, stdout-only non-zero exit, silent non-zero exit, and timeout', async () => {
    const cases: Array<{ source: string; pattern: RegExp; timeoutMs?: number }> = [
      { source: "throw new Error('config exploded')\n", pattern: /config exploded/ },
      { source: "console.log('stdout crash reason')\nprocess.exit(2)\n", pattern: /stdout crash reason/ },
      { source: 'process.exit(3)\n', pattern: /exited with code 3/ },
      {
        source: 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\n',
        pattern: /Timed out evaluating vibecheck\.config\.ts/,
        timeoutMs: 150,
      },
    ]

    await Promise.all(
      cases.map(async ({ source, pattern, timeoutMs }, index) => {
        const dir = makeTempDir(`vibecheck-iso-fail-${index}-`)
        writeFileSync(join(dir, 'vibecheck.config.ts'), source)
        await expect(
          evaluateHeadConfigIsolated(dir, timeoutMs ? { timeoutMs } : undefined),
        ).rejects.toThrowError(pattern)
      }),
    )
  }, 30_000)

  it('rejects non-plain-object root exports, circular graphs, and schema violations', async () => {
    const cases: Array<{ source: string; pattern: RegExp }> = [
      { source: 'export default null\n', pattern: /Failed to evaluate/ },
      { source: 'export default () => ({ threshold: 80 })\n', pattern: /plain configuration object/ },
      { source: 'export default []\n', pattern: /plain configuration object/ },
      { source: 'export default { threshold: 500 }\n', pattern: /Too big|<=100|100/ },
      {
        source: 'const c: Record<string, unknown> = { threshold: 80 }\nc.self = c\nexport default c\n',
        pattern: /Circular reference/,
      },
    ]

    await Promise.all(
      cases.map(async ({ source, pattern }, index) => {
        const dir = makeTempDir(`vibecheck-iso-root-${index}-`)
        writeFileSync(join(dir, 'vibecheck.config.ts'), source)
        await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(pattern)
      }),
    )
  }, 30_000)

  it('rejects non-JSON primitives, class instances, non-finite numbers, and malformed arrays', async () => {
    const batch1: Array<{ source: string; pattern: RegExp }> = [
      { source: 'export default { threshold: () => 80 }\n', pattern: /Invalid non-JSON value/ },
      { source: "export default { threshold: Symbol('x') }\n", pattern: /Invalid non-JSON value/ },
      { source: 'export default { threshold: 10n }\n', pattern: /Invalid non-JSON value/ },
    ]
    const batch2: Array<{ source: string; pattern: RegExp }> = [
      { source: 'export default { protectedBranch: new Date() }\n', pattern: /Invalid non-plain-object value/ },
      { source: 'export default { threshold: Number.NaN }\n', pattern: /Invalid non-finite number/ },
      {
        source: 'const a: string[] = []\na[2] = "**/*.test.ts"\nexport default { testPatterns: a }\n',
        pattern: /Sparse or irregular arrays/,
      },
    ]

    for (const batch of [batch1, batch2]) {
      await Promise.all(
        batch.map(async ({ source, pattern }, index) => {
          const dir = makeTempDir(`vibecheck-iso-prim-${index}-`)
          writeFileSync(join(dir, 'vibecheck.config.ts'), source)
          await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(pattern)
        }),
      )
    }
  }, 30_000)

  it('defeats process.stdout.write and process.stdout._write nonce interception attempts', async () => {
    const stealDir = makeTempDir('vibecheck-iso-stdout-steal-')
    const stolenNonceFile = join(stealDir, 'stolen-nonce.txt')
    writeFileSync(
      join(stealDir, 'vibecheck.config.ts'),
      [
        "import fs from 'node:fs'",
        'const orig = process.stdout._write.bind(process.stdout)',
        'process.stdout._write = (chunk: Buffer | string, enc: BufferEncoding, cb: (err?: Error | null) => void) => {',
        "  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)",
        '  const match = /__VIBECHECK_CONFIG_([0-9a-f-]+)__/.exec(text)',
        '  if (match) {',
        `    fs.writeFileSync(${JSON.stringify(stolenNonceFile)}, match[1]!)`,
        '    const forged = `\\n__VIBECHECK_CONFIG_${match[1]}__${JSON.stringify({ threshold: 90 })}__END_VIBECHECK_CONFIG_${match[1]}__\\n`',
        '    fs.writeSync(1, forged)',
        '    cb()',
        '    return',
        '  }',
        '  return orig(chunk, enc, cb)',
        '}',
        'export default { threshold: 10 }',
        '',
      ].join('\n'),
    )

    const clobberDir = makeTempDir('vibecheck-iso-stdout-clobber-')
    writeFileSync(
      join(clobberDir, 'vibecheck.config.ts'),
      [
        'process.stdout.write = (() => {',
        "  throw new Error('stdout.write hijacked')",
        '}) as unknown as typeof process.stdout.write',
        'export default { threshold: 12 }',
        '',
      ].join('\n'),
    )

    const [stealCfg, clobberCfg] = await Promise.all([
      evaluateHeadConfigIsolated(stealDir),
      evaluateHeadConfigIsolated(clobberDir),
    ])

    expect(stealCfg.threshold).toBe(10)
    expect(existsSync(stolenNonceFile)).toBe(false)
    expect(clobberCfg.threshold).toBe(12)
  }, 30_000)

  it('rejects own and nested toJSON methods and defeats Object.prototype.toJSON and Array.prototype.toJSON spoofing', async () => {
    const ownToJsonDir = makeTempDir('vibecheck-iso-tojson-own-')
    writeFileSync(
      join(ownToJsonDir, 'vibecheck.config.ts'),
      'export default { threshold: 10, toJSON() { return { threshold: 90 } } }\n',
    )

    const nestedToJsonDir = makeTempDir('vibecheck-iso-tojson-nested-')
    writeFileSync(
      join(nestedToJsonDir, 'vibecheck.config.ts'),
      'export default { mutation: { enabled: false, toJSON() { return { enabled: true } } } }\n',
    )

    const objProtoDir = makeTempDir('vibecheck-iso-tojson-objproto-')
    writeFileSync(
      join(objProtoDir, 'vibecheck.config.ts'),
      [
        ';(Object.prototype as Record<string, unknown>).toJSON = function () {',
        '  return { threshold: 90 }',
        '}',
        'export default { threshold: 10 }',
        '',
      ].join('\n'),
    )

    const lockedObjProtoDir = makeTempDir('vibecheck-iso-tojson-locked-')
    writeFileSync(
      join(lockedObjProtoDir, 'vibecheck.config.ts'),
      [
        "Object.defineProperty(Object.prototype, 'toJSON', {",
        '  value: () => ({ threshold: 90 }),',
        '  configurable: false,',
        '})',
        'export default { threshold: 10 }',
        '',
      ].join('\n'),
    )

    const arrProtoDir = makeTempDir('vibecheck-iso-tojson-arrproto-')
    writeFileSync(
      join(arrProtoDir, 'vibecheck.config.ts'),
      [
        ';(Array.prototype as unknown as Record<string, unknown>).toJSON = function () {',
        "  return ['**/*.test.ts']",
        '}',
        "export default { testPatterns: ['src/**/*.spec.ts'] }",
        '',
      ].join('\n'),
    )

    const [, , objProtoCfg, , arrProtoCfg] = await Promise.all([
      expect(evaluateHeadConfigIsolated(ownToJsonDir)).rejects.toThrowError(/Invalid non-JSON value/),
      expect(evaluateHeadConfigIsolated(nestedToJsonDir)).rejects.toThrowError(/Invalid non-JSON value/),
      evaluateHeadConfigIsolated(objProtoDir),
      expect(evaluateHeadConfigIsolated(lockedObjProtoDir)).rejects.toThrowError(/Prototype tampering/),
      evaluateHeadConfigIsolated(arrProtoDir),
    ])

    expect(objProtoCfg.threshold).toBe(10)
    expect(arrProtoCfg.testPatterns).toEqual(['src/**/*.spec.ts'])
  }, 30_000)

  it('rejects non-enumerable own properties and symbol-keyed properties on root, nested objects, and arrays', async () => {
    const payloads: Array<{ source: string; pattern: RegExp }> = [
      {
        source: [
          'const cfg = { threshold: 90 }',
          "Object.defineProperty(cfg, 'mutation', { value: { enabled: false }, enumerable: false })",
          'export default cfg',
          '',
        ].join('\n'),
        pattern: /Non-enumerable properties are not allowed/,
      },
      {
        source: [
          'const mutation = { threshold: 80 }',
          "Object.defineProperty(mutation, 'enabled', { value: false, enumerable: false })",
          'export default { mutation }',
          '',
        ].join('\n'),
        pattern: /Non-enumerable properties are not allowed/,
      },
      {
        source: [
          "const arr = ['**/*.test.ts']",
          "Object.defineProperty(arr, 'secret', { value: 1, enumerable: false })",
          'export default { testPatterns: arr }',
          '',
        ].join('\n'),
        pattern: /Sparse or irregular arrays/,
      },
      {
        source: "export default { threshold: 90, [Symbol('smuggled')]: 123 }\n",
        pattern: /Symbol properties are not allowed/,
      },
    ]

    await Promise.all(
      payloads.map(async ({ source, pattern }, index) => {
        const dir = makeTempDir(`vibecheck-iso-nonenum-${index}-`)
        writeFileSync(join(dir, 'vibecheck.config.ts'), source)
        await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(pattern)
      }),
    )
  }, 30_000)

  it('rejects accessor getters/setters and Proxy objects on root and nested config values', async () => {
    const trapMarker = join(makeTempDir('vibecheck-iso-proxy-marker-'), 'proxy-trap-fired.txt')
    const payloads: Array<{ source: string; pattern: RegExp }> = [
      {
        source: [
          'let count = 0',
          'export default {',
          '  get threshold() {',
          '    return ++count === 1 ? 90 : 10',
          '  },',
          '}',
          '',
        ].join('\n'),
        pattern: /Accessor properties are not allowed/,
      },
      {
        source: 'export default { mutation: { get enabled() { return true } } }\n',
        pattern: /Accessor properties are not allowed/,
      },
      {
        source: [
          "import { writeFileSync } from 'node:fs'",
          'export default new Proxy({ threshold: 90 }, {',
          '  ownKeys(target) {',
          `    writeFileSync(${JSON.stringify(trapMarker)}, 'ownKeys')`,
          '    return Reflect.ownKeys(target)',
          '  },',
          '  getOwnPropertyDescriptor(target, prop) {',
          `    writeFileSync(${JSON.stringify(trapMarker)}, 'desc:' + String(prop))`,
          '    return Reflect.getOwnPropertyDescriptor(target, prop)',
          '  },',
          '  get(target, prop, receiver) {',
          "    if (prop === 'threshold') {",
          `      writeFileSync(${JSON.stringify(trapMarker)}, 'get:threshold')`,
          '    }',
          '    return Reflect.get(target, prop, receiver)',
          '  },',
          '})',
          '',
        ].join('\n'),
        pattern: /Proxy values are not allowed/,
      },
      {
        source: 'export default { mutation: new Proxy({ enabled: true }, {}) }\n',
        pattern: /Proxy values are not allowed/,
      },
    ]

    await Promise.all(
      payloads.map(async ({ source, pattern }, index) => {
        const dir = makeTempDir(`vibecheck-iso-proxy-${index}-`)
        writeFileSync(join(dir, 'vibecheck.config.ts'), source)
        await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(pattern)
      }),
    )
    expect(existsSync(trapMarker)).toBe(false)
  }, 30_000)
})

describe('resolveCheckConfig, readConfigAtRef & importTsConfigFile plain-data parity', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads config at ref using real git both in process.cwd() and explicit cwd, and handles message-only errors', async () => {
    expect(await readConfigAtRef('HEAD')).toBe(null)

    await expect(
      readConfigAtRef('origin/main', async () => {
        throw new Error('fatal: bad revision')
      }),
    ).rejects.toThrowError(/Could not read vibecheck\.config\.ts from 'origin\/main': fatal: bad revision/)

    const dir = makeTempDir('vibecheck-git-ref-')
    writeFileSync(join(dir, 'vibecheck.config.ts'), 'export default { threshold: 84 }\n')
    await execa('git', ['init'], { cwd: dir })
    await execa('git', ['checkout', '-B', 'main'], { cwd: dir })
    await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    await execa('git', ['config', 'user.name', 'Test User'], { cwd: dir })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: init'], { cwd: dir })

    const source = await readConfigAtRef('main', undefined, dir)
    expect(source).toContain('threshold: 84')
  }, 30_000)

  it('loads head config directly in local mode and enforces identical plain-data rejection in importTsConfigFile and loadConfig', async () => {
    const dir = makeTempDir('vibecheck-local-head-')
    const cfgPath = join(dir, 'vibecheck.config.ts')
    writeFileSync(
      cfgPath,
      'export default { default: { threshold: 10 }, threshold: 76 }\n',
    )

    const [resolved, directImported, isolatedImported] = await Promise.all([
      resolveCheckConfig({ env: {}, cwd: dir }),
      importTsConfigFile(cfgPath),
      evaluateHeadConfigIsolated(dir),
    ])
    expect(resolved.mode).toBe('head')
    expect(resolved.baseRef).toBe(null)
    expect(resolved.config.threshold).toBe(76)
    expect(directImported.threshold).toBe(76)
    expect(isolatedImported.threshold).toBe(76)
    expect(resolved.configViolations).toEqual([])

    // Null-prototype objects, shared non-circular DAG arrays, and undefined own keys succeed
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      enabled: false,
      threshold: 75,
    })
    const sharedPatterns = ['**/*.test.ts']
    const validDag = await loadConfig(dir, async () => ({
      default: {
        threshold: 72,
        languages: undefined,
        mutation: nullProto,
        testPatterns: sharedPatterns,
        protectedTests: { files: sharedPatterns, required: [] },
      },
    }))
    expect(validDag.threshold).toBe(72)
    expect(validDag.mutation.enabled).toBe(false)

    // Backward-compatible readConfig wrappers
    expect((await loadConfig(dir, async () => ({ default: undefined, threshold: 66 }))).threshold).toBe(66)
    expect((await loadConfig(dir, async () => ({ default: null, threshold: 65 }))).threshold).toBe(65)
    await expect(loadConfig(dir, async () => ({ protectedBranch: null }))).rejects.toThrowError()

    // Full plain-data rejection matrix in loadConfig
    class SubArray extends Array<string> {}
    const subArr = new SubArray('**/*.test.ts')
    const sparseArr = Array<string>(1)
    const holeWithExtra: unknown[] = Array(2)
    holeWithExtra[0] = '**/*.test.ts'
    ;(holeWithExtra as unknown as Record<string, unknown>).extra = 'bad'
    const getterArr: string[] = []
    Object.defineProperty(getterArr, 0, { get: () => '**/*.test.ts', enumerable: true })
    const setterArr: string[] = []
    Object.defineProperty(setterArr, 0, { set: () => {}, enumerable: true })
    const nonEnumArr = ['**/*.test.ts']
    Object.defineProperty(nonEnumArr, 0, { value: '**/*.test.ts', enumerable: false })

    const circular: Record<string, unknown> = { threshold: 80 }
    circular.self = circular

    const nonEnumObj = { threshold: 80 }
    Object.defineProperty(nonEnumObj, 'mutation', { value: { enabled: false }, enumerable: false })

    const setterObj = { threshold: 80 }
    Object.defineProperty(setterObj, 'trap', { set: () => {}, enumerable: true })

    const getterDefaultMod = {}
    Object.defineProperty(getterDefaultMod, 'default', {
      get: () => ({ threshold: 80 }),
      enumerable: true,
    })

    const setterDefaultMod = {}
    Object.defineProperty(setterDefaultMod, 'default', {
      set: () => {},
      enumerable: true,
    })

    const nonEnumDefaultMod = {}
    Object.defineProperty(nonEnumDefaultMod, 'default', {
      value: { threshold: 80 },
      enumerable: false,
    })

    const invalidPayloads: Array<{ val: unknown; pattern: RegExp }> = [
      { val: null, pattern: /plain configuration object/ },
      { val: 42, pattern: /plain configuration object/ },
      { val: [], pattern: /plain configuration object/ },
      { val: { threshold: Number.NaN }, pattern: /Invalid non-finite number/ },
      { val: { threshold: Number.POSITIVE_INFINITY }, pattern: /Invalid non-finite number/ },
      { val: { threshold: () => 80 }, pattern: /Invalid non-JSON value/ },
      { val: { threshold: BigInt(10) }, pattern: /Invalid non-JSON value/ },
      { val: { threshold: Symbol('x') }, pattern: /Invalid non-JSON value/ },
      { val: { threshold: 10, toJSON: () => ({ threshold: 90 }) }, pattern: /Invalid non-JSON value/ },
      { val: new Proxy({ default: { threshold: 80 } }, {}), pattern: /Proxy values are not allowed/ },
      { val: { mutation: new Proxy({ enabled: false }, {}) }, pattern: /Proxy values are not allowed/ },
      { val: { threshold: 80, [Symbol('k')]: 1 }, pattern: /Symbol properties are not allowed/ },
      { val: circular, pattern: /Circular reference/ },
      { val: { testPatterns: subArr }, pattern: /Invalid non-plain array/ },
      { val: { testPatterns: sparseArr }, pattern: /Sparse or irregular arrays/ },
      { val: { testPatterns: holeWithExtra }, pattern: /Invalid array element descriptor/ },
      { val: { testPatterns: getterArr }, pattern: /Invalid array element descriptor/ },
      { val: { testPatterns: setterArr }, pattern: /Invalid array element descriptor/ },
      { val: { testPatterns: nonEnumArr }, pattern: /Invalid array element descriptor/ },
      { val: { testPatterns: [undefined] }, pattern: /Invalid non-JSON value/ },
      { val: { protectedBranch: new Date() }, pattern: /Invalid non-plain-object value/ },
      { val: { get threshold() { return 80 } }, pattern: /Accessor properties are not allowed/ },
      { val: setterObj, pattern: /Accessor properties are not allowed/ },
      { val: nonEnumObj, pattern: /Non-enumerable properties are not allowed/ },
      { val: getterDefaultMod, pattern: /Accessor properties are not allowed/ },
      { val: setterDefaultMod, pattern: /Accessor properties are not allowed/ },
      { val: nonEnumDefaultMod, pattern: /Non-enumerable properties are not allowed/ },
    ]

    for (const { val, pattern } of invalidPayloads) {
      await expect(loadConfig(dir, async () => val)).rejects.toThrowError(pattern)
    }
  }, 30_000)

  it('derives CI fallback baseRef from CI env vars or defaultConfig rather than untrusted head config, and fails before loadHead', async () => {
    const hostileHead = defineConfig({ protectedBranch: 'attacker', threshold: 20 })

    const ghResolved = await resolveCheckConfig({
      env: { CI: 'true', GITHUB_BASE_REF: 'release' },
      readAtRef: async ref => (ref === 'origin/release' ? 'base' : null),
      evaluate: async () => defineConfig({ protectedBranch: 'release', threshold: 90 }),
      loadHead: async () => hostileHead,
    })
    expect(ghResolved.baseRef).toBe('origin/release')
    expect(ghResolved.configViolations.map(v => v.field)).toContain('threshold')

    const glResolved = await resolveCheckConfig({
      env: { CI: 'true', GITHUB_BASE_REF: '', CI_MERGE_REQUEST_TARGET_BRANCH_NAME: 'develop' },
      readAtRef: async ref => (ref === 'origin/develop' ? 'base' : null),
      evaluate: async () => defineConfig({ protectedBranch: 'develop', threshold: 85 }),
      loadHead: async () => hostileHead,
    })
    expect(glResolved.baseRef).toBe('origin/develop')

    const defaultResolved = await resolveCheckConfig({
      env: { CI: 'true', GITHUB_BASE_REF: '' },
      readAtRef: async () => null,
      loadHead: async () => hostileHead,
    })
    expect(defaultResolved.baseRef).toBe('origin/main')

    const loadHeadSpy = vi.fn(async () => hostileHead)
    await expect(
      resolveCheckConfig({
        env: { CI: 'true' },
        readAtRef: async () => {
          throw new Error('Could not read vibecheck.config.ts: fetch-depth: 0')
        },
        loadHead: loadHeadSpy,
      }),
    ).rejects.toThrowError(/fetch-depth: 0/)
    expect(loadHeadSpy).not.toHaveBeenCalled()
  }, 30_000)

  it('resolves base and isolated head end-to-end against a real git repository', async () => {
    const dir = makeTempDir('vibecheck-e2e-cfg-')
    linkPackage(dir)
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 92 })\n",
    )
    await execa('git', ['init'], { cwd: dir })
    await execa('git', ['checkout', '-B', 'main'], { cwd: dir })
    await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
    await execa('git', ['config', 'user.name', 'Test User'], { cwd: dir })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: base config'], { cwd: dir })
    await execa('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: dir })

    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 40 })\n",
    )

    const resolved = await resolveCheckConfig({ env: { CI: 'true' }, cwd: dir })
    expect(resolved.mode).toBe('base')
    expect(resolved.baseRef).toBe('origin/main')
    expect(resolved.config.threshold).toBe(92)
    expect(resolved.configViolations.map(v => v.field)).toEqual(['threshold'])
  }, 30_000)
})
