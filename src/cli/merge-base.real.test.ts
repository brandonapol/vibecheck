import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execa } from 'execa'
import { resolveMergeBase } from './worktree.js'
import { resolveCheckConfig } from './config-source.js'

describe('merge-base diff and config baseline resolution (#137)', () => {
  const tempDirs: string[] = []

  function makeDir(prefix: string): string {
    const d = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(d)
    return d
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  async function setupDivergedRepo() {
    const root = makeDir('vibecheck-mb-')
    const origin = join(root, 'origin.git')
    const work = join(root, 'work')
    const peer = join(root, 'peer')

    await execa('git', ['init', '--bare', '-b', 'main', origin])
    await execa('git', ['clone', origin, work])
    for (const repo of [work]) {
      await execa('git', ['config', 'user.name', 'Tester'], { cwd: repo })
      await execa('git', ['config', 'user.email', 'tester@example.com'], { cwd: repo })
      await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo })
    }

    writeFileSync(join(work, 'vibecheck.config.ts'), 'export default { threshold: 80, mutation: { enabled: false } }\n')
    writeFileSync(join(work, 'a.test.ts'), 'it("base", () => { expect(1).toBe(1) })\n')
    await execa('git', ['add', '-A'], { cwd: work })
    await execa('git', ['commit', '-m', 'chore: base commit'], { cwd: work })
    await execa('git', ['push', '-u', 'origin', 'main'], { cwd: work })
    const mergeBaseSha = (await execa('git', ['rev-parse', 'HEAD'], { cwd: work })).stdout.trim()

    await execa('git', ['checkout', '-b', 'feat/branch'], { cwd: work })
    writeFileSync(join(work, 'b.test.ts'), 'it("feat", () => { expect(2).toBe(2) })\n')
    await execa('git', ['add', '-A'], { cwd: work })
    await execa('git', ['commit', '-m', 'test: feature test'], { cwd: work })

    await execa('git', ['clone', '--branch', 'main', origin, peer])
    await execa('git', ['config', 'user.name', 'Peer'], { cwd: peer })
    await execa('git', ['config', 'user.email', 'peer@example.com'], { cwd: peer })
    await execa('git', ['config', 'commit.gpgsign', 'false'], { cwd: peer })
    writeFileSync(join(peer, 'vibecheck.config.ts'), 'export default { threshold: 92, mutation: { enabled: false } }\n')
    writeFileSync(join(peer, 'main-only.test.ts'), 'it("main only", () => { expect(3).toBe(3) })\n')
    await execa('git', ['add', '-A'], { cwd: peer })
    await execa('git', ['commit', '-m', 'chore: advance main post-divergence'], { cwd: peer })
    await execa('git', ['push', 'origin', 'main'], { cwd: peer })
    await execa('git', ['fetch', 'origin'], { cwd: work })

    return { work, mergeBaseSha }
  }

  it('resolves the common merge-base commit and avoids false configViolations when main tightens after divergence', async () => {
    const { work, mergeBaseSha } = await setupDivergedRepo()
    const resolvedSha = await resolveMergeBase('origin/main', 'HEAD', work)
    expect(resolvedSha).toBe(mergeBaseSha)

    const resolvedConfig = await resolveCheckConfig({
      env: { ...process.env, CI: 'true' },
      baseRef: 'origin/main',
      cwd: work,
    })
    expect(resolvedConfig.mergeBase).toBe(mergeBaseSha)
    expect(resolvedConfig.configViolations).toEqual([])
  })

  it('fails closed on missing refs and unrelated orphan histories with fetch-depth: 0 guidance', async () => {
    const { work } = await setupDivergedRepo()
    let missingMessage = ''
    try {
      await resolveMergeBase('origin/does-not-exist', 'HEAD', work)
    } catch (err) {
      missingMessage = (err as Error).message
    }
    expect(missingMessage).toContain('origin/does-not-exist')
    expect(missingMessage).toContain('fetch-depth: 0')

    await execa('git', ['checkout', '--orphan', 'orphan-branch'], { cwd: work })
    writeFileSync(join(work, 'orphan.txt'), 'orphan\n')
    await execa('git', ['add', 'orphan.txt'], { cwd: work })
    await execa('git', ['commit', '-m', 'chore: orphan'], { cwd: work })

    let orphanMessage = ''
    try {
      await resolveMergeBase('origin/main', 'HEAD', work)
    } catch (err) {
      orphanMessage = (err as Error).message
    }
    expect(orphanMessage).toContain('merge-base')
    expect(orphanMessage).toContain('fetch-depth: 0')
  })
})
