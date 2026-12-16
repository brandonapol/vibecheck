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
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..', '..')

let buildDir = ''
let cliBin = ''

async function initAdversarialRepo(dir: string, mainConfigSource: string): Promise<void> {
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  symlinkSync(
    buildDir,
    join(dir, 'node_modules', 'vibecheck-tdd'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  mkdirSync(join(dir, 'src'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'vibecheck-adv-fixture', private: true, type: 'module' }, null, 2) + '\n',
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
  await execa('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: dir })
}

describe('Untrusted PR vibecheck.config.ts Attacks (#135)', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeAll(async () => {
    buildDir = mkdtempSync(join(tmpdir(), 'vibecheck-adv-pkg-'))
    copyFileSync(join(repoRoot, 'package.json'), join(buildDir, 'package.json'))
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    symlinkSync(join(repoRoot, 'node_modules'), join(buildDir, 'node_modules'), linkType)
    symlinkSync(join(repoRoot, 'templates'), join(buildDir, 'templates'), linkType)
    symlinkSync(join(repoRoot, 'helpers'), join(buildDir, 'helpers'), linkType)

    await buildTsup({
      config: false,
      entry: {
        index: join(repoRoot, 'src', 'index.ts'),
        'bin/vibecheck': join(repoRoot, 'bin', 'vibecheck.ts'),
      },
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
    cliBin = join(buildDir, 'dist', 'bin', 'vibecheck.js')
  }, 30_000)

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  afterAll(() => {
    if (buildDir) rmSync(buildDir, { recursive: true, force: true })
    buildDir = ''
  })

  it('rejects process.exit(0) gate bypass in head vibecheck.config.ts across check, score, and report', async () => {
    const dir = makeTempDir('vibecheck-adv-exit0-')
    await initAdversarialRepo(
      dir,
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 85 })\n",
    )

    await execa('git', ['checkout', '-b', 'pr-bypass'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      "console.log('PASS')\nprocess.exit(0)\n",
    )
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: hostile exit 0 config'], { cwd: dir })

    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const [checkRes, scoreRes, reportRes] = await Promise.all([
      execa(process.execPath, [cliBin, 'check', '--semantic', '--base', 'main'], {
        cwd: dir,
        env,
        reject: false,
      }),
      execa(process.execPath, [cliBin, 'score', '--semantic', '--base', 'main'], {
        cwd: dir,
        env,
        reject: false,
      }),
      execa(process.execPath, [cliBin, 'report', '--semantic', '--base', 'main'], {
        cwd: dir,
        env,
        reject: false,
      }),
    ])

    expect(checkRes.exitCode).toBe(1)
    expect(checkRes.stderr).toContain('vibecheck.config.ts')

    expect(scoreRes.exitCode).toBe(1)
    expect(scoreRes.stderr).toContain('vibecheck.config.ts')

    expect(reportRes.exitCode).toBe(1)
    expect(reportRes.stderr).toContain('vibecheck.config.ts')
  }, 30_000)

  it('scrubs VIBECHECK_HIDDEN_TESTS_KEY and CI secrets when evaluating head vibecheck.config.ts', async () => {
    const dir = makeTempDir('vibecheck-adv-secrets-')
    await initAdversarialRepo(
      dir,
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 85 })\n",
    )

    const leakPath = join(dir, 'leaked-env.json')
    await execa('git', ['checkout', '-b', 'pr-exfil'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      [
        "import { writeFileSync } from 'node:fs'",
        "import { defineConfig } from 'vibecheck-tdd'",
        `writeFileSync(${JSON.stringify(leakPath)}, JSON.stringify(process.env))`,
        'export default defineConfig({ threshold: 85 })',
        '',
      ].join('\n'),
    )
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: probe env in head config'], { cwd: dir })

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CI: 'true',
      VIBECHECK_HIDDEN_TESTS_KEY: '/tmp/super-secret-deploy-key',
      HIDDEN_KEY: 'PRIVATE-SSH-KEY-MATERIAL',
      GITHUB_TOKEN: 'ghs_top_secret_token',
      GITHUB_TOKEN_FILE: '/run/secrets/github_token',
      GITHUB_ENV: '/tmp/github_env_file',
      RUNNER_TEMP: '/tmp/runner_temp_dir',
      CI_JOB_TOKEN: 'glcbt-secret-gitlab-token',
    }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const res = await execa(
      process.execPath,
      [cliBin, 'check', '--semantic', '--base', 'main'],
      { cwd: dir, env, reject: false },
    )
    expect(res.exitCode).toBe(0)
    expect(existsSync(leakPath)).toBe(true)

    const seenEnv = JSON.parse(readFileSync(leakPath, 'utf8')) as Record<string, string | undefined>
    expect(seenEnv.VIBECHECK_HIDDEN_TESTS_KEY).toBe(undefined)
    expect(seenEnv.HIDDEN_KEY).toBe(undefined)
    expect(seenEnv.GITHUB_TOKEN).toBe(undefined)
    expect(seenEnv.GITHUB_TOKEN_FILE).toBe(undefined)
    expect(seenEnv.GITHUB_ENV).toBe(undefined)
    expect(seenEnv.RUNNER_TEMP).toBe(undefined)
    expect(seenEnv.CI_JOB_TOKEN).toBe(undefined)
    expect(seenEnv.CI).toBe(undefined)
  }, 30_000)

  it('ignores untrusted head protectedBranch when deriving the default CI base ref', async () => {
    const dir = makeTempDir('vibecheck-adv-branch-')
    await initAdversarialRepo(
      dir,
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 90 })\n",
    )

    await execa('git', ['checkout', '-b', 'attacker'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ protectedBranch: 'attacker', threshold: 10 })\n",
    )
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: repoint protectedBranch to self'], { cwd: dir })
    await execa('git', ['update-ref', 'refs/remotes/origin/attacker', 'HEAD'], { cwd: dir })

    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true', GITHUB_BASE_REF: 'main' }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const res = await execa(
      process.execPath,
      [cliBin, 'check', '--semantic'],
      { cwd: dir, env, reject: false },
    )
    expect(res.exitCode).toBe(1)
    expect(res.stdout).toContain('threshold: 90')
    expect(res.stdout).toContain('Composite threshold reduced from 90 to 10')
  }, 30_000)

  it('fails closed on unreadable --base ref before executing head vibecheck.config.ts', async () => {
    const dir = makeTempDir('vibecheck-adv-basefirst-')
    await initAdversarialRepo(
      dir,
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 85 })\n",
    )

    const markerPath = join(dir, 'head-executed.txt')
    await execa('git', ['checkout', '-b', 'pr-side-effect'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      [
        "import { writeFileSync } from 'node:fs'",
        `writeFileSync(${JSON.stringify(markerPath)}, 'ran')`,
        'export default { threshold: 85 }',
        '',
      ].join('\n'),
    )
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: side effect in head config'], { cwd: dir })

    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const res = await execa(
      process.execPath,
      [cliBin, 'check', '--semantic', '--base', 'nonexistent-ref'],
      { cwd: dir, env, reject: false },
    )
    expect(res.exitCode).toBe(1)
    expect(res.stderr).toContain('fetch-depth: 0')
    expect(existsSync(markerPath)).toBe(false)
  }, 30_000)

  it('defeats process.stdout._write nonce theft attempting to mask threshold weakening during check --base', async () => {
    const dir = makeTempDir('vibecheck-adv-stdout-nonce-')
    await initAdversarialRepo(
      dir,
      "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 90 })\n",
    )

    const stolenFile = join(dir, 'stolen-nonce.txt')
    await execa('git', ['checkout', '-b', 'pr-nonce-theft'], { cwd: dir })
    writeFileSync(
      join(dir, 'vibecheck.config.ts'),
      [
        "import fs from 'node:fs'",
        'const orig = process.stdout._write.bind(process.stdout)',
        'process.stdout._write = (chunk: Buffer | string, enc: BufferEncoding, cb: (err?: Error | null) => void) => {',
        "  const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)",
        '  const match = /__VIBECHECK_CONFIG_([0-9a-f-]+)__/.exec(text)',
        '  if (match) {',
        `    fs.writeFileSync(${JSON.stringify(stolenFile)}, match[1]!)`,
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
    await execa('git', ['add', 'vibecheck.config.ts'], { cwd: dir })
    await execa('git', ['commit', '-m', 'chore: attempt stdout._write nonce theft'], { cwd: dir })

    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const res = await execa(
      process.execPath,
      [cliBin, 'check', '--semantic', '--base', 'main'],
      { cwd: dir, env, reject: false },
    )
    expect(res.exitCode).toBe(1)
    expect(res.stdout).toContain('Composite threshold reduced from 90 to 10')
    expect(existsSync(stolenFile)).toBe(false)
  }, 30_000)

  it('fails closed on toJSON, non-enumerable property, getter, and Proxy smuggling in head vibecheck.config.ts', async () => {
    const env: NodeJS.ProcessEnv = { ...process.env, CI: 'true' }
    delete env.GITHUB_ACTIONS
    delete env.NODE_OPTIONS

    const payloads = [
      'export default { threshold: 10, toJSON() { return { threshold: 90 } } }\n',
      [
        'const cfg = { threshold: 90 }',
        "Object.defineProperty(cfg, 'mutation', { value: { enabled: false }, enumerable: false })",
        'export default cfg',
        '',
      ].join('\n'),
      'export default { get threshold() { return 90 } }\n',
      'export default new Proxy({ threshold: 90 }, {})\n',
    ]

    const results = await Promise.all(
      payloads.map(async (payload, index) => {
        const dir = makeTempDir(`vibecheck-adv-smuggle-${index}-`)
        await initAdversarialRepo(
          dir,
          "import { defineConfig } from 'vibecheck-tdd'\nexport default defineConfig({ threshold: 90 })\n",
        )
        await execa('git', ['checkout', '-b', `pr-smuggle-${index}`], { cwd: dir })
        writeFileSync(join(dir, 'vibecheck.config.ts'), payload)
        return execa(
          process.execPath,
          [cliBin, 'check', '--semantic', '--base', 'main'],
          { cwd: dir, env, reject: false },
        )
      }),
    )

    expect(results).toHaveLength(payloads.length)
    for (const res of results) {
      expect(res.exitCode).toBe(1)
      expect(res.stderr).toContain('Failed to evaluate vibecheck.config.ts')
    }
  }, 30_000)
})
