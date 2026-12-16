import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineConfig } from '../config/schema.js'
import { runHiddenTests } from './hidden-tests.js'

vi.mock('execa', () => ({ execa: vi.fn() }))
vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actual, access: vi.fn() }
})

import { execa } from 'execa'
import { access, writeFile } from 'node:fs/promises'

const mockExeca = vi.mocked(execa)
const mockAccess = vi.mocked(access)

const passingReport = JSON.stringify({
  testResults: [{ status: 'passed', assertionResults: [{ status: 'passed', fullName: 'holds' }] }],
})

describe('runHiddenTests — secret scrubbing and deploy-key isolation (#138)', () => {
  let cwd: string

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'vibecheck-hidden-iso-'))
    mockAccess.mockResolvedValue(undefined)
    mockExeca.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(cwd, { recursive: true, force: true })
  })

  it('scrubs VIBECHECK_*, HIDDEN_KEY, and GIT_SSH_COMMAND from Vitest child env and deletes inline deploy key before Vitest runs', async () => {
    let deployKeyExistedDuringVitest = true
    let observedVitestEnv: NodeJS.ProcessEnv | undefined

    mockExeca.mockImplementation(async (bin, args, opts) => {
      if (String(bin) === 'git') {
        mkdirSync((args as string[]).at(-1)!, { recursive: true })
        return { exitCode: 0, stdout: '', stderr: '' } as never
      }
      deployKeyExistedDuringVitest = existsSync(join(cwd, '.vibecheck-cache', 'deploy-key'))
      observedVitestEnv = (opts as { env?: NodeJS.ProcessEnv } | undefined)?.env
      const list = args as string[]
      await writeFile(list[list.indexOf('--outputFile') + 1], passingReport)
      return { exitCode: 0, stdout: '', stderr: '' } as never
    })

    const config = defineConfig({
      hiddenTests: {
        enabled: true,
        source: 'repo',
        url: 'git@github.com:org/hidden.git',
      },
    })

    await runHiddenTests(config, cwd, {
      CI: 'true',
      PATH: process.env.PATH,
      PUBLIC_VAR: 'allowed',
      VIBECHECK_HIDDEN_TESTS_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nsecret\n-----END OPENSSH PRIVATE KEY-----',
      VIBECHECK_INTERNAL_TOKEN: 'secret-token',
      HIDDEN_KEY: 'workflow-secret',
      GIT_SSH_COMMAND: 'ssh -i /tmp/secret',
    })

    expect(deployKeyExistedDuringVitest).toBe(false)
    expect(observedVitestEnv?.PUBLIC_VAR).toBe('allowed')
    expect(observedVitestEnv?.VIBECHECK_HIDDEN_TESTS_KEY).toBeUndefined()
    expect(observedVitestEnv?.VIBECHECK_INTERNAL_TOKEN).toBeUndefined()
    expect(observedVitestEnv?.HIDDEN_KEY).toBeUndefined()
    expect(observedVitestEnv?.GIT_SSH_COMMAND).toBeUndefined()
  })

  it('deletes external deploy key file in CI before Vitest runs and even when git clone fails', async () => {
    const ciKeyFile = join(cwd, 'ci-temp-deploy-key')
    writeFileSync(ciKeyFile, 'CI_KEY_MATERIAL\n', { mode: 0o600 })
    let fileExistedDuringVitest = true

    mockExeca.mockImplementation(async (bin, args) => {
      if (String(bin) === 'git') {
        expect(existsSync(ciKeyFile)).toBe(true)
        mkdirSync((args as string[]).at(-1)!, { recursive: true })
        return { exitCode: 0, stdout: '', stderr: '' } as never
      }
      fileExistedDuringVitest = existsSync(ciKeyFile)
      const list = args as string[]
      await writeFile(list[list.indexOf('--outputFile') + 1], passingReport)
      return { exitCode: 0, stdout: '', stderr: '' } as never
    })

    const config = defineConfig({
      hiddenTests: { enabled: true, source: 'repo', url: 'git@github.com:org/hidden.git' },
    })
    await runHiddenTests(config, cwd, { CI: 'true', VIBECHECK_HIDDEN_TESTS_KEY: ciKeyFile })
    expect(fileExistedDuringVitest).toBe(false)
    expect(existsSync(ciKeyFile)).toBe(false)

    const failingKeyFile = join(cwd, 'ci-fail-deploy-key')
    writeFileSync(failingKeyFile, 'CI_FAIL_KEY\n', { mode: 0o600 })
    mockExeca.mockRejectedValueOnce(Object.assign(new Error('clone failed'), { stderr: 'repository not found' }))

    await expect(
      runHiddenTests(config, cwd, { CI: 'true', VIBECHECK_HIDDEN_TESTS_KEY: failingKeyFile }),
    ).rejects.toThrow(/Could not clone hidden tests/)
    expect(existsSync(failingKeyFile)).toBe(false)
  })

  it('warns on local non-CI directory mode but stays silent when CI is set', async () => {
    mkdirSync(join(cwd, '.vibecheck-hidden'))
    mockExeca.mockImplementation(async (_bin, args) => {
      const list = args as string[]
      await writeFile(list[list.indexOf('--outputFile') + 1], passingReport)
      return { exitCode: 0, stdout: '', stderr: '' } as never
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const config = defineConfig({
      hiddenTests: { enabled: true, source: 'directory', path: '.vibecheck-hidden' },
    })

    await runHiddenTests(config, cwd, { PATH: process.env.PATH })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toMatch(/readable|agent|CI/i)

    warnSpy.mockClear()
    await runHiddenTests(config, cwd, { CI: 'true', PATH: process.env.PATH })
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
