import { execa } from 'execa'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { evaluateConfigSource } from './config-source.js'
import { loadConfig } from '../config/loader.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')
const cliBin = join(repoRoot, 'dist', 'bin', 'vibecheck.js')
const libEntry = join(repoRoot, 'dist', 'index.js')
const tsupCli = join(repoRoot, 'node_modules', 'tsup', 'dist', 'cli-default.js')

const watchedSources = [
  join(repoRoot, 'src', 'config', 'loader.ts'),
  join(repoRoot, 'src', 'cli', 'config-source.ts'),
  join(repoRoot, 'bin', 'vibecheck.ts'),
]

function distNeedsBuild(): boolean {
  if (!existsSync(cliBin) || !existsSync(libEntry)) return true
  const builtAt = Math.min(statSync(cliBin).mtimeMs, statSync(libEntry).mtimeMs)
  return watchedSources.some(src => statSync(src).mtimeMs > builtAt)
}

function cleanSubprocessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }
  delete env.GITHUB_ACTIONS
  delete env.NODE_OPTIONS
  return env
}

async function initFixtureRepo(dir: string, mainConfigSource: string): Promise<void> {
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(
    repoRoot,
    join(dir, 'node_modules', 'vibecheck-tdd'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  mkdirSync(join(dir, 'src'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'vibecheck-fixture', private: true, type: 'module' }, null, 2) + '\n',
  )
  writeFileSync(join(dir, 'vibecheck.config.ts'), mainConfigSource)
  writeFileSync(
    join(dir, 'src', 'math.test.ts'),
    [
      "import { describe, it, expect } from 'vitest'",
      "describe('math', () => {",
      "  it('adds numbers', () => {",
      '    expect(1 + 2).toBe(3)',
      '  })',
      '})',
      '',
    ].join('\n'),
  )

  await execa('git', ['init'], { cwd: dir })
  await execa('git', ['checkout', '-B', 'main'], { cwd: dir })
  await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  await execa('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })
  await execa('git', ['add', 'package.json', 'vibecheck.config.ts', 'src/math.test.ts'], { cwd: dir })
  await execa('git', ['commit', '-m', 'chore: initial main commit'], { cwd: dir })
}

describe('vibecheck check --base with TypeScript vibecheck.config.ts under plain Node', () => {
  let dir = ''

  beforeAll(async () => {
    if (distNeedsBuild()) {
      await execa(process.execPath, [tsupCli], { cwd: repoRoot })
    }
  }, 30_000)

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
  })

  it('evaluates a TypeScript vibecheck.config.ts from --base under plain node and cleans up temp files', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-cfg-real-'))
    const mainConfig = [
      "import { defineConfig, type Config } from 'vibecheck-tdd'",
      '',
      'enum Gate {',
      '  Threshold = 87,',
      '}',
      '',
      "const threshold: Config['threshold'] = Gate.Threshold",
      '',
      'export default defineConfig({',
      '  threshold,',
      '  semanticDiff: {',
      '    enabled: true,',
      "    enforcement: 'block',",
      '  },',
      '})',
      '',
    ].join('\n')

    await initFixtureRepo(dir, mainConfig)
    await execa('git', ['checkout', '-b', 'feature'], { cwd: dir })
    writeFileSync(
      join(dir, 'src', 'sub.test.ts'),
      [
        "import { describe, it, expect } from 'vitest'",
        "describe('sub', () => {",
        "  it('subtracts numbers', () => {",
        '    expect(5 - 2).toBe(3)',
        '  })',
        '})',
        '',
      ].join('\n'),
    )
    await execa('git', ['add', 'src/sub.test.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'test: add subtraction test'], { cwd: dir })

    const result = await execa(
      process.execPath,
      [cliBin, 'check', '--semantic', '--base', 'main'],
      { cwd: dir, env: cleanSubprocessEnv(), reject: false },
    )

    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('threshold: 87')
    expect(result.stdout).toContain('PASS')
    expect(readdirSync(dir).filter(name => name.startsWith('.vibecheck-base-'))).toEqual([])
  }, 20_000)

  it('loads erasable TypeScript base config when native strip-types is disabled and detects config weakening', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-cfg-nostrip-'))
    const mainConfig = [
      "import { defineConfig } from 'vibecheck-tdd'",
      '',
      'const threshold: number = 87',
      '',
      'export default defineConfig({',
      '  threshold,',
      '})',
      '',
    ].join('\n')

    await initFixtureRepo(dir, mainConfig)
    await execa('git', ['checkout', '-b', 'weaken-config'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      [
        "import { defineConfig } from 'vibecheck-tdd'",
        'const threshold: number = 10',
        'export default defineConfig({ threshold })',
        '',
      ].join('\n'),
    )
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: lower threshold'], { cwd: dir })

    const nodeFlags = process.allowedNodeEnvironmentFlags.has('--no-experimental-strip-types')
      ? ['--no-experimental-strip-types']
      : []

    const result = await execa(
      process.execPath,
      [...nodeFlags, cliBin, 'check', '--semantic', '--base', 'main'],
      { cwd: dir, env: cleanSubprocessEnv(), reject: false },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).not.toContain('ERR_UNKNOWN_FILE_EXTENSION')
    expect(result.stdout).toContain('Composite threshold reduced from 87 to 10')
    expect(readdirSync(dir).filter(name => name.startsWith('.vibecheck-base-'))).toEqual([])
  }, 20_000)

  it('cleans up temp files on syntax error, reloads updated configs without stale cache, and handles nullish exports', async () => {
    dir = mkdtempSync(join(tmpdir(), 'vibecheck-jiti-nocache-'))
    const cfgPath = join(dir, 'vibecheck.config.ts')

    await expect(evaluateConfigSource('const broken: =', dir)).rejects.toThrowError()
    expect(readdirSync(dir).filter(name => name.startsWith('.vibecheck-base-'))).toEqual([])

    writeFileSync(cfgPath, 'const t: number = 71\nexport default { threshold: t }\n')
    const first = await loadConfig(dir)
    expect(first.threshold).toBe(71)

    writeFileSync(cfgPath, 'enum T { Next = 83 }\nexport default { threshold: T.Next }\n')
    const second = await loadConfig(dir)
    expect(second.threshold).toBe(83)

    const evaluated = await evaluateConfigSource('enum T { Base = 89 }\nexport default { threshold: T.Base }\n', dir)
    expect(evaluated.threshold).toBe(89)
    expect(readdirSync(dir).filter(name => name.startsWith('.vibecheck-base-'))).toEqual([])

    expect((await loadConfig(dir, async () => ({ threshold: 64 }))).threshold).toBe(64)
    expect((await loadConfig(dir, async () => ({ default: null, threshold: 65 }))).threshold).toBe(65)
    expect((await loadConfig(dir, async () => ({ default: undefined, threshold: 66 }))).threshold).toBe(66)
    await expect(loadConfig(dir, async () => null)).rejects.toThrowError()
  })
})
