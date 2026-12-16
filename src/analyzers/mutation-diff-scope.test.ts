import { describe, it, expect, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execa } from 'execa'
import { runMutationAnalysis, type MutationConfig } from './mutation.js'
import { scaffoldProject, packageHasStryker } from '../cli/init.js'

const baseMutationConfig: MutationConfig = {
  enabled: true,
  tool: 'stryker',
  threshold: 80,
  perFileThreshold: 60,
  include: ['src/**/*.ts'],
  exclude: ['src/**/*.d.ts', 'src/generated/**'],
}

describe('diff-scoped Stryker mutation analysis & init Stryker detection (#140)', () => {
  const tempDirs: string[] = []

  function makeDir(prefix: string): string {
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

  function installFakeStryker(dir: string) {
    const binDir = join(dir, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const callsFile = join(dir, 'stryker-calls.json')
    writeFileSync(callsFile, '[]')
    const binPath = join(binDir, 'stryker')
    writeFileSync(
      binPath,
      `#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const cwd = process.cwd()
const argv = process.argv.slice(2)
const callsPath = join(cwd, 'stryker-calls.json')
const prev = JSON.parse(readFileSync(callsPath, 'utf8'))
prev.push(argv)
writeFileSync(callsPath, JSON.stringify(prev))

const outPath = join(cwd, 'reports/mutation/mutation.json')
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify({
  files: {
    'src/changed.ts': {
      mutants: [
        { id: '1', status: 'Killed', mutatorName: 'ArithmeticOperator', location: { start: { line: 1, column: 10 } }, replacement: '-' }
      ]
    }
  }
}))
`,
    )
    chmodSync(binPath, 0o755)
    return {
      readCalls: (): string[][] => JSON.parse(readFileSync(callsFile, 'utf8')),
    }
  }

  it('short-circuits at 100% diffScoped without spawning Stryker when zero mutatable TS source files changed', async () => {
    const dir = makeDir('vibecheck-stryker-zero-')
    await execa('git', ['init', '-b', 'main'], { cwd: dir })
    await execa('git', ['config', 'user.name', 'Tester'], { cwd: dir })
    await execa('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })

    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/untouched.ts'), 'export const u = 1\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: baseline'], { cwd: dir })
    const baseSha = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    await execa('git', ['checkout', '-b', 'chore/docs-and-tests'], { cwd: dir })
    writeFileSync(join(dir, 'README.md'), '# docs\n')
    writeFileSync(join(dir, 'src/types.d.ts'), 'export type T = number\n')
    writeFileSync(join(dir, 'src/untouched.test.ts'), 'it("u", () => {})\n')
    mkdirSync(join(dir, 'src/generated'), { recursive: true })
    writeFileSync(join(dir, 'src/generated/client.ts'), 'export const g = 0\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'docs: non-mutatable changes'], { cwd: dir })

    const fake = installFakeStryker(dir)
    const report = await runMutationAnalysis(baseMutationConfig, dir, {
      baseRef: baseSha,
      testPatterns: ['**/*.test.ts'],
      env: { CI: 'true' },
    })

    expect(report).toEqual({
      overallScore: 100,
      fileScores: {},
      survivingMutants: [],
      killed: 0,
      total: 0,
      diffScoped: true,
    })
    expect(fake.readCalls()).toEqual([])
  })

  it('scopes Stryker --mutate exclusively to changed non-test TS files since baseRef', async () => {
    const dir = makeDir('vibecheck-stryker-scoped-')
    await execa('git', ['init', '-b', 'main'], { cwd: dir })
    await execa('git', ['config', 'user.name', 'Tester'], { cwd: dir })
    await execa('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })

    mkdirSync(join(dir, 'src/generated'), { recursive: true })
    writeFileSync(join(dir, 'src/untouched.ts'), 'export const u = 1\n')
    writeFileSync(join(dir, 'src/changed.ts'), 'export const c = (x: number) => x + 1\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: baseline'], { cwd: dir })
    const baseSha = (await execa('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim()

    await execa('git', ['checkout', '-b', 'feat/change'], { cwd: dir })
    writeFileSync(join(dir, 'src/changed.ts'), 'export const c = (x: number) => x + 2\n')
    writeFileSync(join(dir, 'src/changed.test.ts'), 'it("c", () => {})\n')
    writeFileSync(join(dir, 'src/generated/skip.ts'), 'export const s = 0\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'feat: update changed.ts'], { cwd: dir })

    const fake = installFakeStryker(dir)
    const report = await runMutationAnalysis(baseMutationConfig, dir, {
      baseRef: baseSha,
      testPatterns: ['**/*.test.ts'],
      env: { CI: 'true' },
    })

    expect(report.diffScoped).toBe(true)
    expect(report.overallScore).toBe(100)
    const calls = fake.readCalls()
    expect(calls).toHaveLength(1)
    const mutateVal = calls[0][calls[0].indexOf('--mutate') + 1]
    expect(mutateVal).toContain('src/changed.ts')
    expect(mutateVal.includes('src/untouched.ts')).toBe(false)
    expect(mutateVal.includes('src/changed.test.ts')).toBe(false)
    expect(mutateVal.includes('src/generated/skip.ts')).toBe(false)
  })

  it('detects whether @stryker-mutator/core is installed in package.json during scaffoldProject', async () => {
    const withoutStryker = makeDir('vibecheck-init-nostryker-')
    writeFileSync(join(withoutStryker, 'package.json'), JSON.stringify({ devDependencies: { vitest: '^3.0.0' } }))
    expect(packageHasStryker(withoutStryker)).toBe(false)
    const resWithout = await scaffoldProject(withoutStryker)
    expect(resWithout.strykerInstalled).toBe(false)

    const withStryker = makeDir('vibecheck-init-stryker-')
    writeFileSync(
      join(withStryker, 'package.json'),
      JSON.stringify({ devDependencies: { '@stryker-mutator/core': '^10.0.0' } }),
    )
    expect(packageHasStryker(withStryker)).toBe(true)
    const resWith = await scaffoldProject(withStryker)
    expect(resWith.strykerInstalled).toBe(true)
  })
})
