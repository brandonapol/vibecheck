import { parse as babelParse } from '@babel/parser'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, posix, relative } from 'node:path'
import micromatch from 'micromatch'
import type { Config } from '../config/schema.js'
import { matchesPatterns } from '../core/resolver.js'
import { isSupplementalTest } from '../core/supplemental-tests.js'
import { patternsForConfig } from '../core/test-patterns.js'

export type PropertyTestViolation = {
  file: string
  kind: 'missing-property-test' | 'insufficient-iterations'
  detail: string
  testFile?: string
  iterations?: number
  minIterations?: number
}

export type PropertyTestReport = {
  coverage: number
  requiredFiles: string[]
  coveredFiles: string[]
  uncoveredFiles: string[]
  violations: PropertyTestViolation[]
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.vibecheck-hidden',
  '.vibecheck-cache',
  '.stryker-tmp',
  '.stryker-output',
  '.dart_tool',
  '__pycache__',
])

const DEFAULT_FRAMEWORK_ITERATIONS = 100

type ParsedTestSuite = {
  testFile: string
  targets: Set<string>
  maxIterations: number
  hasPropertyTest: boolean
}

function listProjectFiles(root: string): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) files.push(relative(root, abs).replaceAll('\\', '/'))
    }
  }
  walk(root)
  return files.sort()
}

function isPythonTestPath(file: string): boolean {
  return /(^|\/)(test_[^/]+\.py|[^/]+_test\.py)$/i.test(file)
}

function isDeclarationOrInit(file: string): boolean {
  return /\.d\.[cm]?ts$/i.test(file) || /(^|\/)__init__\.py$/i.test(file)
}

function resolveJsImportTarget(testFile: string, specifier: string, allFiles: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null
  const testDir = posix.dirname(testFile)
  const joined = posix.normalize(posix.join(testDir === '.' ? '' : testDir, specifier))
  const stripped = joined.replace(/\.[cm]?[jt]sx?$/i, '')
  const candidates = [
    joined,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${stripped}.mjs`,
    `${stripped}.cjs`,
    `${joined}/index.ts`,
    `${joined}/index.js`,
  ]
  return candidates.find(candidate => allFiles.has(candidate)) ?? null
}

function colocatedTargetForTest(testFile: string, allFiles: Set<string>): string | null {
  const dir = posix.dirname(testFile)
  const base = posix.basename(testFile)
  const prefix = dir === '.' ? '' : `${dir}/`

  const jsMatch = /^(.+)\.(test|spec)\.([cm]?[jt]sx?)$/i.exec(base)
  if (jsMatch) {
    const stem = jsMatch[1]
    for (const ext of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']) {
      const candidate = `${prefix}${stem}.${ext}`
      if (allFiles.has(candidate)) return candidate
    }
  }

  const pyMatch = /^test_(.+)\.py$/i.exec(base) ?? /^(.+)_test\.py$/i.exec(base)
  if (pyMatch) {
    const candidate = `${prefix}${pyMatch[1]}.py`
    if (allFiles.has(candidate)) return candidate
  }
  return null
}

type AstNode = Record<string, unknown>

function isObj(val: unknown): val is AstNode {
  return typeof val === 'object' && val !== null
}

function readNumericOption(
  node: unknown,
  key: string,
  numericConsts: Map<string, number>,
): number | undefined {
  if (!isObj(node) || node.type !== 'ObjectExpression' || !Array.isArray(node.properties)) return undefined
  for (const prop of node.properties) {
    if (!isObj(prop) || prop.type !== 'ObjectProperty') continue
    const k = prop.key as AstNode | undefined
    const propName = k?.type === 'Identifier' ? String(k.name) : k?.type === 'StringLiteral' ? String(k.value) : ''
    if (propName !== key) continue
    const val = prop.value as AstNode | undefined
    if (val?.type === 'NumericLiteral' && typeof val.value === 'number') return val.value
    if (val?.type === 'Identifier' && numericConsts.has(String(val.name))) {
      return numericConsts.get(String(val.name))
    }
  }
  return undefined
}

function matchesMemberOrDirect(
  callee: unknown,
  namespaces: Set<string>,
  methodNames: Set<string>,
  directAliases: Set<string>,
): boolean {
  if (!isObj(callee)) return false
  if (callee.type === 'Identifier') return directAliases.has(String(callee.name))
  if (
    callee.type === 'MemberExpression' &&
    callee.computed === false &&
    isObj(callee.object) &&
    callee.object.type === 'Identifier' &&
    isObj(callee.property) &&
    callee.property.type === 'Identifier'
  ) {
    return namespaces.has(String(callee.object.name)) && methodNames.has(String(callee.property.name))
  }
  return false
}

function analyzeJsPropertyFile(
  testFile: string,
  source: string,
  framework: 'fast-check' | 'jsverify',
  allFiles: Set<string>,
): ParsedTestSuite {
  const targets = new Set<string>()
  let ast: AstNode
  try {
    ast = babelParse(source, {
      sourceType: 'unambiguous',
      plugins: ['typescript', 'jsx', 'decorators-legacy'],
      errorRecovery: true,
    }) as unknown as AstNode
  } catch {
    return { testFile, targets, maxIterations: 0, hasPropertyTest: false }
  }

  const namespaces = new Set<string>()
  const assertAliases = new Set<string>()
  const propBuilderAliases = new Set<string>()
  const standalonePropAliases = new Set<string>()
  const numericConsts = new Map<string, number>()

  const program = ast.program as AstNode
  const body = Array.isArray(program?.body) ? (program.body as AstNode[]) : []

  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration' && isObj(stmt.source)) {
      const mod = String(stmt.source.value)
      const resolved = resolveJsImportTarget(testFile, mod, allFiles)
      if (resolved) targets.add(resolved)
      if (mod === framework && Array.isArray(stmt.specifiers)) {
        for (const spec of stmt.specifiers as AstNode[]) {
          const local = isObj(spec.local) ? String(spec.local.name) : ''
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
            namespaces.add(local)
          } else if (spec.type === 'ImportSpecifier' && isObj(spec.imported)) {
            const imported =
              spec.imported.type === 'Identifier' ? String(spec.imported.name) : String(spec.imported.value)
            if (imported === 'assert' || (framework === 'jsverify' && imported === 'check')) {
              assertAliases.add(local)
            }
            if (
              (framework === 'fast-check' && (imported === 'property' || imported === 'asyncProperty')) ||
              (framework === 'jsverify' && imported === 'forall')
            ) {
              propBuilderAliases.add(local)
            }
            if (framework === 'jsverify' && imported === 'property') {
              standalonePropAliases.add(local)
            }
          }
        }
      }
    }
    if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
      for (const decl of stmt.declarations as AstNode[]) {
        if (
          isObj(decl.id) &&
          decl.id.type === 'Identifier' &&
          isObj(decl.init) &&
          decl.init.type === 'NumericLiteral' &&
          typeof decl.init.value === 'number'
        ) {
          numericConsts.set(String(decl.id.name), decl.init.value)
        }
      }
    }
  }

  const colocated = colocatedTargetForTest(testFile, allFiles)
  if (colocated) targets.add(colocated)

  const importedFramework =
    namespaces.size > 0 || assertAliases.size > 0 || propBuilderAliases.size > 0 || standalonePropAliases.size > 0
  if (!importedFramework) {
    return { testFile, targets, maxIterations: 0, hasPropertyTest: false }
  }

  const assertMethods = framework === 'fast-check' ? new Set(['assert']) : new Set(['assert', 'check'])
  const builderMethods =
    framework === 'fast-check' ? new Set(['property', 'asyncProperty']) : new Set(['forall'])
  const iterKey = framework === 'fast-check' ? 'numRuns' : 'tests'

  let hasPropertyTest = false
  let maxIterations = 0

  const visit = (node: unknown): void => {
    if (!isObj(node)) return
    if (node.type === 'CallExpression' && Array.isArray(node.arguments)) {
      const args = node.arguments as unknown[]
      if (
        matchesMemberOrDirect(node.callee, namespaces, assertMethods, assertAliases) &&
        args.length >= 1 &&
        isObj(args[0]) &&
        args[0].type === 'CallExpression' &&
        matchesMemberOrDirect(args[0].callee, namespaces, builderMethods, propBuilderAliases)
      ) {
        hasPropertyTest = true
        const runs = readNumericOption(args[1], iterKey, numericConsts) ?? DEFAULT_FRAMEWORK_ITERATIONS
        if (runs > maxIterations) maxIterations = runs
      } else if (
        framework === 'jsverify' &&
        matchesMemberOrDirect(node.callee, namespaces, new Set(['property']), standalonePropAliases) &&
        args.length >= 2
      ) {
        hasPropertyTest = true
        if (DEFAULT_FRAMEWORK_ITERATIONS > maxIterations) maxIterations = DEFAULT_FRAMEWORK_ITERATIONS
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
      } else if (isObj(value) && typeof value.type === 'string') {
        visit(value)
      }
    }
  }

  visit(program)
  return { testFile, targets, maxIterations, hasPropertyTest }
}

function stripPythonCommentsAndTripleStrings(source: string): string {
  return source
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '')
    .split('\n')
    .map(line => line.replace(/#.*$/, ''))
    .join('\n')
}

function resolvePythonImports(testFile: string, cleaned: string, allFiles: Set<string>): Set<string> {
  const targets = new Set<string>()
  const testDir = dirname(testFile).replaceAll('\\', '/')
  const dirPrefix = testDir === '.' ? '' : `${testDir}/`

  for (const match of cleaned.matchAll(/^\s*(?:from\s+([.\w]+)\s+import|import\s+([\w.]+))/gm)) {
    const rawMod = (match[1] ?? match[2] ?? '').replace(/^\.+/, '')
    if (!rawMod || rawMod.startsWith('hypothesis')) continue
    const relPath = `${rawMod.replaceAll('.', '/')}.py`
    if (allFiles.has(relPath)) targets.add(relPath)
    if (allFiles.has(`${dirPrefix}${relPath}`)) targets.add(`${dirPrefix}${relPath}`)
  }

  const colocated = colocatedTargetForTest(testFile, allFiles)
  if (colocated) targets.add(colocated)
  return targets
}

function analyzeHypothesisFile(testFile: string, source: string, allFiles: Set<string>): ParsedTestSuite {
  const cleaned = stripPythonCommentsAndTripleStrings(source)
  const targets = resolvePythonImports(testFile, cleaned, allFiles)
  const importsHypothesis =
    /^\s*from\s+hypothesis(?:\.\w+)*\s+import\b[^\n]*\bgiven\b/m.test(cleaned) ||
    /^\s*import\s+hypothesis\b/m.test(cleaned)
  if (!importsHypothesis) {
    return { testFile, targets, maxIterations: 0, hasPropertyTest: false }
  }

  let hasPropertyTest = false
  let maxIterations = 0
  const lines = cleaned.split('\n')
  let pendingGiven = false
  let pendingMaxExamples: number | undefined

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^@(?:hypothesis\.)?given\s*\(/.test(trimmed)) {
      pendingGiven = true
      continue
    }
    const settingsMatch = /^@(?:hypothesis\.)?settings\s*\(([^)]*)\)/.exec(trimmed)
    if (settingsMatch) {
      const exMatch = /\bmax_examples\s*=\s*(\d+)/.exec(settingsMatch[1])
      if (exMatch) pendingMaxExamples = Number(exMatch[1])
      continue
    }
    if (/^(?:async\s+)?def\s+test\w*\s*\(/.test(trimmed)) {
      if (pendingGiven) {
        hasPropertyTest = true
        const runs = pendingMaxExamples ?? DEFAULT_FRAMEWORK_ITERATIONS
        if (runs > maxIterations) maxIterations = runs
      }
      pendingGiven = false
      pendingMaxExamples = undefined
    }
  }

  return { testFile, targets, maxIterations, hasPropertyTest }
}

export async function runPropertyTests(config: Config, cwd = process.cwd()): Promise<PropertyTestReport> {
  const allProjectFiles = listProjectFiles(cwd)
  const allFileSet = new Set(allProjectFiles)
  const testPatterns = [...new Set([...patternsForConfig(config), ...config.testPatterns])]

  const isTest = (file: string): boolean =>
    matchesPatterns(file, testPatterns) || isSupplementalTest(file) || isPythonTestPath(file)

  const requiredFiles =
    config.propertyTests.requiredFor.length === 0
      ? []
      : allProjectFiles.filter(
          file =>
            !isTest(file) &&
            !isDeclarationOrInit(file) &&
            micromatch.isMatch(file, config.propertyTests.requiredFor, { dot: true }),
        )

  if (requiredFiles.length === 0) {
    return {
      coverage: 100,
      requiredFiles: [],
      coveredFiles: [],
      uncoveredFiles: [],
      violations: [],
    }
  }

  const framework = config.propertyTests.framework
  const candidateTestFiles = allProjectFiles.filter(file => {
    if (!isTest(file)) return false
    return framework === 'hypothesis' ? file.endsWith('.py') : /\.[cm]?[jt]sx?$/i.test(file)
  })

  const suites: ParsedTestSuite[] = candidateTestFiles.map(testFile => {
    const content = readFileSync(join(cwd, testFile), 'utf-8')
    return framework === 'hypothesis'
      ? analyzeHypothesisFile(testFile, content, allFileSet)
      : analyzeJsPropertyFile(testFile, content, framework, allFileSet)
  })

  const coveredFiles: string[] = []
  const uncoveredFiles: string[] = []
  const violations: PropertyTestViolation[] = []
  const minIterations = config.propertyTests.minIterations

  for (const requiredFile of requiredFiles) {
    const matchingSuites = suites.filter(s => s.hasPropertyTest && s.targets.has(requiredFile))
    if (matchingSuites.length === 0) {
      uncoveredFiles.push(requiredFile)
      violations.push({
        file: requiredFile,
        kind: 'missing-property-test',
        detail: `Missing '${framework}' property-based test (minIterations: ${minIterations})`,
      })
      continue
    }

    const best = matchingSuites.reduce((a, b) => (b.maxIterations > a.maxIterations ? b : a))
    if (best.maxIterations >= minIterations) {
      coveredFiles.push(requiredFile)
    } else {
      uncoveredFiles.push(requiredFile)
      violations.push({
        file: requiredFile,
        kind: 'insufficient-iterations',
        testFile: best.testFile,
        iterations: best.maxIterations,
        minIterations,
        detail: `Property test in '${best.testFile}' runs ${best.maxIterations} iterations (minimum required: ${minIterations})`,
      })
    }
  }

  const coverage = Math.round((coveredFiles.length / requiredFiles.length) * 100)
  return {
    coverage,
    requiredFiles,
    coveredFiles,
    uncoveredFiles,
    violations,
  }
}
