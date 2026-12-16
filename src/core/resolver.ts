import { execa } from 'execa'
import micromatch from 'micromatch'

export function matchesPatterns(file: string, patterns: string[]): boolean {
  return micromatch.isMatch(file, patterns)
}

export async function getStagedFiles(options?: { noRenames?: boolean }): Promise<string[]> {
  const args = ['diff', '--cached', '--name-only']
  // Without this, a rename of a protected test is only the new path, which
  // is not on the protected branch yet.
  if (options?.noRenames) args.push('--no-renames')
  const result = await execa('git', args)
  if (!result.stdout) return []
  return result.stdout.split('\n').filter(Boolean)
}

function gitText(err: unknown): string {
  return `${(err as { stderr?: string }).stderr ?? ''}\n${(err as Error).message ?? ''}`
}

/** Git ran, and the path is simply not in that tree. Anything else is a failure. */
export function gitPathAbsent(err: unknown): boolean {
  return /exists on disk, but not in|does not exist in /.test(gitText(err))
}

function gitRefMissing(err: unknown): boolean {
  return /not a valid object name|invalid object name|bad revision|unknown revision|ambiguous argument/i.test(
    gitText(err),
  )
}

const warnedFallback = new Set<string>()

async function showFile(ref: string, file: string): Promise<boolean> {
  try {
    await execa('git', ['show', `${ref}:${file}`])
    return true
  } catch (err) {
    if (gitPathAbsent(err)) return false
    if (gitRefMissing(err)) throw err
    const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message
    throw new Error(
      `Could not check whether '${file}' exists on '${ref}'. ` +
        `Treating a git failure as "unprotected" would skip enforcement. ${stderr}`,
    )
  }
}

async function listFilesAtRef(ref: string, cwd?: string): Promise<Set<string>> {
  try {
    const { stdout } = await execa('git', ['ls-tree', '-r', '--name-only', ref], cwd ? { cwd } : undefined)
    return new Set((stdout ?? '').split('\n').filter(Boolean))
  } catch (err) {
    if (gitRefMissing(err)) throw err
    const stderr = (err as { stderr?: string }).stderr ?? (err as Error).message
    throw new Error(
      `Could not list files on '${ref}'. ` +
        `Treating a git failure as "unprotected" would skip enforcement. ${stderr}`,
    )
  }
}

export async function listFilesInBranch(branch: string, cwd?: string): Promise<Set<string>> {
  const remote = `origin/${branch}`
  try {
    return await listFilesAtRef(remote, cwd)
  } catch (err) {
    if (!gitRefMissing(err)) throw err
    if (!warnedFallback.has(branch)) {
      warnedFallback.add(branch)
      console.warn(`vibecheck: '${remote}' is not available; using local '${branch}'.`)
    }
    try {
      return await listFilesAtRef(branch, cwd)
    } catch (localErr) {
      if (gitRefMissing(localErr)) {
        throw new Error(
          `Protected branch '${branch}' was not found as '${remote}' or '${branch}'. ` +
            `Fetch it (\`git fetch origin ${branch}\`) or every test file would look unprotected.`,
        )
      }
      throw localErr
    }
  }
}

export async function fileExistsInBranch(file: string, branch: string): Promise<boolean> {
  const remote = `origin/${branch}`
  try {
    return await showFile(remote, file)
  } catch (err) {
    if (!gitRefMissing(err)) throw err
    if (!warnedFallback.has(branch)) {
      warnedFallback.add(branch)
      console.warn(`vibecheck: '${remote}' is not available; using local '${branch}'.`)
    }
    try {
      return await showFile(branch, file)
    } catch (localErr) {
      if (gitRefMissing(localErr)) {
        throw new Error(
          `Protected branch '${branch}' was not found as '${remote}' or '${branch}'. ` +
            `Fetch it (\`git fetch origin ${branch}\`) or every test file would look unprotected.`,
        )
      }
      throw localErr
    }
  }
}

export async function getProtectedPaths(
  stagedFiles: string[],
  testPatterns: string[],
  protectedBranch: string,
  cwd?: string,
): Promise<string[]> {
  const testFiles = stagedFiles.filter(f => matchesPatterns(f, testPatterns))
  if (testFiles.length === 0) return []

  if (testFiles.length > 2) {
    const branchFiles = await listFilesInBranch(protectedBranch, cwd)
    return testFiles.filter(f => branchFiles.has(f))
  }

  const results = await Promise.all(
    testFiles.map(async f => {
      const exists = await fileExistsInBranch(f, protectedBranch)
      return exists ? f : null
    }),
  )

  return results.filter((f): f is string => f !== null)
}
