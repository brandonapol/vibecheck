import { execa } from 'execa'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildIsolatedConfigEnv,
  evaluateHeadConfigIsolated,
  readConfigAtRef,
  resolveCheckConfig,
} from './config-source.js'
import { resolveJitiUrl } from '../config/loader.js'
import { defaultConfig, defineConfig } from '../config/schema.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')

function linkPackage(dir: string): void {
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(
    repoRoot,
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
  let dir = ''

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  it('returns defaultConfig when vibecheck.config.ts does not exist', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-missing-'))
    const config = await evaluateHeadConfigIsolated(dir)
    expect(config).toEqual(defaultConfig)
  })

  it('evaluates a TypeScript config with noisy stdout and scrubs secrets from child env', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-valid-'))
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
        'export default defineConfig({ threshold })',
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
  })

  it('fails closed when vibecheck.config.ts exits 0 prematurely without exporting config', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-exit0-'))
    writeFileSync(join(dir, 'vibecheck.config.ts'), "console.log('PASS')\nprocess.exit(0)\n")

    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(
      /without returning a configuration/,
    )
  })

  it('fails closed on thrown error, stdout-only non-zero exit, silent non-zero exit, and timeout', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-failures-'))
    const cfgPath = join(dir, 'vibecheck.config.ts')

    writeFileSync(cfgPath, "throw new Error('config exploded')\n")
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/config exploded/)

    writeFileSync(cfgPath, "console.log('stdout crash reason')\nprocess.exit(2)\n")
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/stdout crash reason/)

    writeFileSync(cfgPath, 'process.exit(3)\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/exited with code 3/)

    writeFileSync(cfgPath, 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\n')
    await expect(evaluateHeadConfigIsolated(dir, { timeoutMs: 150 })).rejects.toThrowError(
      /Timed out evaluating vibecheck\.config\.ts/,
    )
  })

  it('rejects non-plain-object exports, non-JSON property values, and schema violations', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-iso-invalid-'))
    const cfgPath = join(dir, 'vibecheck.config.ts')

    writeFileSync(cfgPath, 'export default null\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Failed to evaluate/)

    writeFileSync(cfgPath, 'export default () => ({ threshold: 80 })\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/plain configuration object/)

    writeFileSync(cfgPath, 'export default []\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/plain configuration object/)

    writeFileSync(cfgPath, 'export default { threshold: () => 80 }\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Invalid non-JSON value/)

    writeFileSync(cfgPath, "export default { threshold: Symbol('x') }\n")
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Invalid non-JSON value/)

    writeFileSync(cfgPath, 'export default { threshold: 10n }\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Invalid non-JSON value/)

    writeFileSync(cfgPath, 'export default { protectedBranch: new Date() }\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Invalid non-plain-object value/)

    writeFileSync(cfgPath, 'export default { protectedBranch: /main/ }\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError(/Invalid non-plain-object value/)

    writeFileSync(cfgPath, 'export default { threshold: 500 }\n')
    await expect(evaluateHeadConfigIsolated(dir)).rejects.toThrowError()
  })
})

describe('resolveCheckConfig & readConfigAtRef isolation semantics', () => {
  let dir = ''

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  it('reads config at ref using real git both in process.cwd() and explicit cwd', async () => {
    expect(await readConfigAtRef('HEAD')).toBe(null)

    dir = mkdtempSync(join(tmpdir(), 'vibecheck-git-ref-'))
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
  })

  it('loads head config directly in local mode when head is omitted', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-local-head-'))
    writeFileSync(join(dir, 'vibecheck.config.ts'), 'export default { threshold: 76 }\n')

    const resolved = await resolveCheckConfig({ env: {}, cwd: dir })
    expect(resolved.mode).toBe('head')
    expect(resolved.baseRef).toBe(null)
    expect(resolved.config.threshold).toBe(76)
    expect(resolved.configViolations).toEqual([])
  })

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
  })

  it('resolves base and isolated head end-to-end against a real git repository', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-e2e-cfg-'))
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
  })
})
