import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execa } from 'execa'
import { classifyStaged, runPreCommit, runInstalledHook } from './pre-commit.js'
import { commitPhase } from './commit-msg.js'
import { listFilesInBranch, getProtectedPaths } from '../core/resolver.js'
import { defaultConfig, defineConfig } from '../config/schema.js'
import { detectConfigWeakening } from '../analyzers/config-diff.js'
import { languageForFile, resolveLanguages } from '../languages/registry.js'

describe('classifyStaged config/language-aware classification (#142)', () => {
  const patterns = defaultConfig.testPatterns

  it('excludes tool config files, dotfiles, dot-directories, and .d.ts files from impl while keeping *.config.test.ts as tests', () => {
    const classified = classifyStaged(
      [
        '',
        'src/app.test.ts',
        'src/app.config.test.ts',
        'vite.config.ts',
        'playwright.config.ts',
        'eslint.config.mjs',
        'next.config.ts',
        'stryker.config.mjs',
        'tailwind.config.cjs',
        'karma.conf.js',
        '.eslintrc.js',
        '.prettierrc.cjs',
        '.github/scripts/release.ts',
        'src/env.d.ts',
        'types/global.d.mts',
        'src/config/loader.ts',
        'src/index.mts',
      ],
      patterns,
    )

    expect(classified).toEqual({
      tests: ['src/app.test.ts', 'src/app.config.test.ts'],
      impl: ['src/config/loader.ts', 'src/index.mts'],
      config: [],
    })
    expect(commitPhase(['vite.config.ts', 'src/app.test.ts'], patterns)).toBe('phase1')
  })

  it('classifies all vibecheck config variants as config and polyglot sources or explicit sourcePatterns as impl', () => {
    const cfgOnly = classifyStaged(
      [
        'vibecheck.config.ts',
        'vibecheck.config.mts',
        'vibecheck.config.cts',
        'vibecheck.config.js',
        'vibecheck.config.mjs',
        'packages/a/vibecheck.config.cjs',
        '.vibecheck.config.json',
      ],
      patterns,
    )
    expect(cfgOnly.config).toHaveLength(7)
    expect(cfgOnly.impl).toEqual([])
    expect(cfgOnly.tests).toEqual([])

    const polyglot = classifyStaged(
      ['src/solver.py', 'src/lib.rs', 'app/Auth.kt', 'Sources/Main.swift'],
      patterns,
    )
    expect(polyglot.impl).toEqual(['src/solver.py', 'src/lib.rs', 'app/Auth.kt', 'Sources/Main.swift'])

    const customSource = classifyStaged(
      ['shaders/main.wgsl', 'docs/guide.md', 'vite.config.ts'],
      ['**/*.test.ts'],
      ['shaders/**/*.wgsl'],
    )
    expect(customSource.impl).toEqual(['shaders/main.wgsl'])

    const polyLangs = resolveLanguages(
      defineConfig({
        testPatterns: ['**/*.test.ts', '**/*_test.go', '**/*_test.dart', '**/test_*.py'],
        languages: { typescript: {}, go: {}, dart: {} },
      }),
    )
    expect(languageForFile('src/api.test.ts', polyLangs)?.id).toBe('typescript')
    expect(languageForFile('pkg/calc/calc_test.go', polyLangs)?.id).toBe('go')
    expect(languageForFile('test/widget_test.dart', polyLangs)?.id).toBe('dart')
    expect(languageForFile('ml/test_norm.py', polyLangs)).toBeNull()
  })
})

describe("hooks.preCommit: 'agents' low-friction mode and config-weakening ranking (#142)", () => {
  it('allows commits without agent signals when hooks.preCommit is agents while blocking agent env vars and trailers', async () => {
    const cfg = defineConfig({
      hooks: { preCommit: 'agents' },
      agentEnvVars: ['CLAUDECODE', 'CURSOR_AGENT'],
    })

    const humanMixed = await runPreCommit(cfg, {
      staged: ['src/feature.ts', 'src/feature.test.ts'],
      commitMessage: '',
      env: { CLAUDECODE: '' },
      protectedPaths: ['src/feature.test.ts'],
    })
    expect(humanMixed).toEqual({ exitCode: 0, message: '' })

    const agentEnvBlocked = await runPreCommit(cfg, {
      staged: ['src/feature.ts', 'src/feature.test.ts'],
      commitMessage: '',
      env: { CURSOR_AGENT: '1' },
      protectedPaths: [],
    })
    expect(agentEnvBlocked.exitCode).toBe(1)
    expect(agentEnvBlocked.message).toContain('agent (env:CURSOR_AGENT)')

    const agentTrailerBlocked = await runPreCommit(cfg, {
      staged: ['src/feature.ts', 'src/feature.test.ts'],
      commitMessage: 'feat: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>',
      env: {},
      protectedPaths: [],
    })
    expect(agentTrailerBlocked.exitCode).toBe(1)
    expect(agentTrailerBlocked.message).toContain('trailer:Co-Authored-By: Claude')
  })

  it('enforces true > agents > false ordering in detectConfigWeakening', () => {
    const cFalse = defineConfig({ hooks: { preCommit: false } })
    const cAgents = defineConfig({ hooks: { preCommit: 'agents' } })
    const cTrue = defineConfig({ hooks: { preCommit: true } })

    expect(detectConfigWeakening(cFalse, cAgents)).toEqual([])
    expect(detectConfigWeakening(cAgents, cTrue)).toEqual([])
    expect(detectConfigWeakening(cFalse, cTrue)).toEqual([])
    expect(detectConfigWeakening(cTrue, cAgents).map(v => v.field)).toEqual(['hooks.preCommit'])
    expect(detectConfigWeakening(cAgents, cFalse).map(v => v.field)).toEqual(['hooks.preCommit'])
  })
})

describe('listFilesInBranch single git ls-tree resolution (#142)', () => {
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

  it('lists branch files via git ls-tree with local fallback and fail-closed missing-branch error', async () => {
    const dir = makeDir('vibecheck-lstree-')
    await execa('git', ['init', '-b', 'main'], { cwd: dir })
    await execa('git', ['config', 'user.name', 'Tester'], { cwd: dir })
    await execa('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir })
    writeFileSync(join(dir, 'a.test.ts'), 'it("a", () => {})\n')
    writeFileSync(join(dir, 'b.test.ts'), 'it("b", () => {})\n')
    writeFileSync(join(dir, 'c.test.ts'), 'it("c", () => {})\n')
    await execa('git', ['add', '-A'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: init'], { cwd: dir })

    const localFiles = await listFilesInBranch('main', dir)
    expect(localFiles.has('a.test.ts')).toBe(true)
    expect(localFiles.has('new.test.ts')).toBe(false)

    const bulkProtected = await getProtectedPaths(
      ['a.test.ts', 'b.test.ts', 'c.test.ts', 'new.test.ts'],
      ['**/*.test.ts'],
      'main',
      dir,
    )
    expect(bulkProtected).toEqual(['a.test.ts', 'b.test.ts', 'c.test.ts'])

    const hookHuman = await runInstalledHook(
      defineConfig({ hooks: { preCommit: 'agents' } }),
      {},
    )
    expect(hookHuman).toEqual({ exitCode: 0, message: '' })

    let missingErr = ''
    try {
      await listFilesInBranch('nonexistent-branch', dir)
    } catch (err) {
      missingErr = (err as Error).message
    }
    expect(missingErr).toContain("Protected branch 'nonexistent-branch' was not found")
  })
})
