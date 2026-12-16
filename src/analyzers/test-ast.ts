import { parse } from '@babel/parser'

export type ExtractedAssertion = {
  matcher: string
  modifiers: string[]
  tautological: boolean
  /** Inside a branch, loop, or swallowing try, so it may never run. */
  conditional: boolean
  hasArguments: boolean
  /** Structural fingerprint of the whole chain; equal across formatting changes. */
  key: string
  source: string
}

export type ExtractedTest = {
  name: string
  describePath: string[]
  id: string
  skipped: boolean
  /** True when registered via `.todo(...)` placeholder with no test body required yet. */
  todo?: boolean
  assertions: ExtractedAssertion[]
  suspicious: string[]
  /** Fingerprint of the body and any `.each` table, with assertions removed. */
  bodyKey: string
  /** Paths a test pins outside itself, as written (e.g. a Flutter golden). */
  relatedFiles?: string[]
}

/** A non-test statement at file or describe level (consts, helpers, hooks). */
export type SetupStatement = {
  key: string
  source: string
}

type Node = {
  type: string
  [key: string]: unknown
}

const TEST_BASES = new Set(['it', 'test', 'xit', 'xtest'])
const DESCRIBE_BASES = new Set(['describe', 'xdescribe'])
// Chain members that mean the test may not run: fail closed and treat as skipped.
const SKIP_MODIFIERS = new Set(['skip', 'todo', 'skipIf', 'runIf'])
const CHAIN_MODIFIERS = new Set([
  'skip', 'only', 'todo', 'fails', 'concurrent', 'sequential', 'each', 'skipIf', 'runIf',
])
const EXPECT_MODIFIERS = new Set(['not', 'resolves', 'rejects', 'soft'])
const TAUTOLOGY_MATCHERS = new Set(['toBe', 'toEqual', 'toStrictEqual'])

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && typeof (value as Node).type === 'string'
}

function childNodes(node: Node): Node[] {
  const children: Node[] = []
  for (const key of Object.keys(node)) {
    if (key === 'leadingComments' || key === 'trailingComments' || key === 'innerComments') continue
    const value = node[key]
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) children.push(item)
      }
    } else if (isNode(value)) {
      children.push(value)
    }
  }
  return children
}

const NON_STRUCTURAL_KEYS = new Set([
  'start', 'end', 'loc', 'range', 'extra',
  'leadingComments', 'trailingComments', 'innerComments', 'comments',
])

/** Returns a substitute fingerprint for a node, null to drop it, or undefined
 *  to fingerprint it normally. */
type Replacer = (node: Node) => string | null | undefined

/** `{ total: 1 }` and `{ "total": 1 }` are the same object: print a
 *  non-computed identifier key as a string literal. */
function normalizePropertyKey(node: Node, key: string): unknown {
  const value = node[key]
  const isPropertyKey =
    key === 'key' &&
    !node.computed &&
    (node.type === 'ObjectProperty' || node.type === 'ObjectMethod') &&
    isNode(value) &&
    value.type === 'Identifier'
  return isPropertyKey ? { type: 'StringLiteral', value: (value as Node).name } : value
}

/** Serialize AST shape, ignoring locations, comments, and raw text (quote
 *  style, numeric spelling), so reformatting yields the same fingerprint. */
function fingerprint(value: unknown, replace?: Replacer): string {
  if (Array.isArray(value)) {
    const items: string[] = []
    for (const item of value) {
      const printed = isNode(item) && replace ? replace(item) : undefined
      if (printed === null) continue
      items.push(printed ?? fingerprint(item, replace))
    }
    return '[' + items.join(',') + ']'
  }
  if (isNode(value)) {
    const replaced = replace?.(value)
    if (replaced === null) return 'null'
    if (replaced !== undefined) return replaced
    const fields: string[] = []
    for (const key of Object.keys(value).sort()) {
      if (NON_STRUCTURAL_KEYS.has(key)) continue
      fields.push(key + ':' + fingerprint(normalizePropertyKey(value, key), replace))
    }
    return '{' + fields.join(',') + '}'
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return '{' + Object.keys(record).sort().map(k => k + ':' + fingerprint(record[k], replace)).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'undefined'
}

function sliceSource(source: string, node: Node): string {
  const start = node.start as number | null
  const end = node.end as number | null
  if (typeof start !== 'number' || typeof end !== 'number') return ''
  return source.slice(start, end)
}

/** Static name for a test/describe: string literal value, template literal
 *  normalized to its raw source (`${expr}` kept verbatim), else raw source text. */
function resolveName(node: Node, source: string): string {
  if (node.type === 'StringLiteral') return node.value as string
  if (node.type === 'TemplateLiteral') {
    const quasis = node.quasis as Node[]
    const expressions = node.expressions as Node[]
    let name = ''
    for (let i = 0; i < quasis.length; i++) {
      name += (quasis[i].value as { raw: string }).raw
      if (i < expressions.length) {
        name += '${' + sliceSource(source, expressions[i]) + '}'
      }
    }
    return name
  }
  return sliceSource(source, node)
}

type CalleeInfo = {
  base: string
  modifiers: string[]
}

/** Resolve a call's callee to a base identifier plus dotted/called chain members.
 *  Handles `it`, `it.skip`, `it.each(tbl)(...)`, `it.concurrent.each(tbl)(...)`,
 *  `it.skipIf(cond)(...)`. Returns null for anything else (incl. computed access). */
function resolveCallee(callee: Node): CalleeInfo | null {
  const modifiers: string[] = []
  let current: Node = callee

  for (;;) {
    if (current.type === 'CallExpression') {
      // e.g. the `it.each(tbl)` in `it.each(tbl)('name', fn)`
      current = current.callee as Node
      continue
    }
    if (current.type === 'MemberExpression') {
      if (current.computed) return null
      const property = current.property as Node
      if (property.type !== 'Identifier') return null
      modifiers.unshift(property.name as string)
      current = current.object as Node
      continue
    }
    if (current.type === 'Identifier') {
      return { base: current.name as string, modifiers }
    }
    return null
  }
}

/** Arguments of calls inside a registration callee, e.g. the table in
 *  `it.each(table)` or the condition in `it.skipIf(cond)`. */
function calleeCallArgs(callee: Node): Node[] {
  const args: Node[] = []
  let current: Node = callee
  while (current.type === 'CallExpression' || current.type === 'MemberExpression') {
    if (current.type === 'CallExpression') {
      args.unshift(...(current.arguments as Node[]))
      current = current.callee as Node
    } else {
      current = current.object as Node
    }
  }
  return args
}

type Registration = {
  kind: 'test' | 'describe'
  skipped: boolean
  todo: boolean
}

function classifyRegistration(callee: Node): Registration | null {
  const info = resolveCallee(callee)
  if (!info) return null

  const isTest = TEST_BASES.has(info.base)
  const isDescribe = DESCRIBE_BASES.has(info.base)
  if (!isTest && !isDescribe) return null
  if (!info.modifiers.every(m => CHAIN_MODIFIERS.has(m))) return null

  const skipped = info.base.startsWith('x') || info.modifiers.some(m => SKIP_MODIFIERS.has(m))
  const todo = info.modifiers.includes('todo')
  return { kind: isTest ? 'test' : 'describe', skipped, todo }
}

function isLiteralValue(node: Node): boolean {
  switch (node.type) {
    case 'BooleanLiteral':
    case 'NumericLiteral':
    case 'StringLiteral':
    case 'NullLiteral':
      return true
    case 'Identifier':
      return node.name === 'undefined' || node.name === 'NaN'
    case 'UnaryExpression':
      return node.operator === '-' && isLiteralValue(node.argument as Node)
    default:
      return false
  }
}

/** `r`, `this.x`, `a.b['c']`: comparing one to itself always passes. Calls are
 *  excluded so `expect(getInstance()).toBe(getInstance())` stays a real check. */
function isSideEffectFreePath(node: Node): boolean {
  if (node.type === 'Identifier' || node.type === 'ThisExpression') return true
  if (node.type !== 'MemberExpression') return false
  const property = node.property as Node
  if (node.computed && property.type !== 'StringLiteral' && property.type !== 'NumericLiteral') return false
  return isSideEffectFreePath(node.object as Node)
}

/** Root of an assertion chain: `expect(...)` or `expect.soft(...)`.
 *  Returns the expect call's arguments plus any root modifier, or null. */
function resolveExpectRoot(node: Node): { args: Node[]; modifiers: string[] } | null {
  if (node.type !== 'CallExpression') return null
  const callee = node.callee as Node
  if (callee.type === 'Identifier' && callee.name === 'expect') {
    return { args: node.arguments as Node[], modifiers: [] }
  }
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    (callee.object as Node).type === 'Identifier' &&
    ((callee.object as Node).name as string) === 'expect' &&
    (callee.property as Node).type === 'Identifier' &&
    ((callee.property as Node).name as string) === 'soft'
  ) {
    return { args: node.arguments as Node[], modifiers: ['soft'] }
  }
  return null
}

function containsExpectCall(node: Node): boolean {
  if (resolveExpectRoot(node)) return true
  return childNodes(node).some(containsExpectCall)
}

type BodyScan = {
  assertions: ExtractedAssertion[]
  suspicious: string[]
}

function containsThrow(node: Node): boolean {
  if (node.type === 'ThrowStatement') return true
  return childNodes(node).some(containsThrow)
}

function isNonEmptyArrayLiteral(node: Node): boolean {
  return node.type === 'ArrayExpression' && (node.elements as unknown[]).length > 0
}

/** Children of a control-flow node, each paired with whether code there may
 *  not run. Returns null for nodes that don't introduce conditionality. */
function controlFlowChildren(node: Node, conditional: boolean): Array<[Node | null, boolean]> | null {
  switch (node.type) {
    case 'IfStatement':
      return [[node.test as Node, conditional], [node.consequent as Node, true], [node.alternate as Node | null, true]]
    case 'ConditionalExpression':
      return [[node.test as Node, conditional], [node.consequent as Node, true], [node.alternate as Node, true]]
    case 'LogicalExpression':
      return [[node.left as Node, conditional], [node.right as Node, true]]
    case 'SwitchStatement':
      return [[node.discriminant as Node, conditional], ...(node.cases as Node[]).map(c => [c, true] as [Node, boolean])]
    case 'WhileStatement':
    case 'ForStatement':
    case 'ForInStatement':
      return childNodes(node).map(child => [child, child === node.body ? true : conditional])
    case 'ForOfStatement': {
      const bodyRuns = isNonEmptyArrayLiteral(node.right as Node)
      return childNodes(node).map(child => [child, child === node.body && !bodyRuns ? true : conditional])
    }
    case 'TryStatement': {
      const handler = node.handler as Node | null
      const swallows = handler !== null && !containsThrow(handler)
      return [[node.block as Node, conditional || swallows], [handler, true], [node.finalizer as Node | null, conditional]]
    }
    default:
      return null
  }
}

function collectScopeHelpers(node: Node, parent: ReadonlyMap<string, Node>): ReadonlyMap<string, Node> {
  if (node.type !== 'Program' && node.type !== 'BlockStatement') return parent
  const statements = node.body as Node[] | undefined
  if (!Array.isArray(statements) || statements.length === 0) return parent

  let next: Map<string, Node> | undefined
  const record = (name: string, fnBody: Node) => {
    if (TEST_BASES.has(name) || DESCRIBE_BASES.has(name) || name === 'expect') return
    if (!next) next = new Map(parent)
    next.set(name, fnBody)
  }

  for (const raw of statements) {
    const stmt =
      raw.type === 'ExportNamedDeclaration' && isNode(raw.declaration) ? (raw.declaration as Node) : raw
    if (stmt.type === 'FunctionDeclaration' && isNode(stmt.id) && stmt.id.type === 'Identifier' && isNode(stmt.body)) {
      record(stmt.id.name as string, stmt.body as Node)
    } else if (stmt.type === 'VariableDeclaration' && Array.isArray(stmt.declarations)) {
      for (const decl of stmt.declarations as Node[]) {
        if (!isNode(decl) || !isNode(decl.id) || decl.id.type !== 'Identifier' || !isNode(decl.init)) continue
        const init = decl.init as Node
        if ((init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') && isNode(init.body)) {
          record(decl.id.name as string, init.body as Node)
        }
      }
    }
  }
  return next ?? parent
}

/** Walk a test body collecting assertion chains rooted at expect()/expect.soft().
 *  Computed member access over an expect chain is recorded as suspicious. */
function scanBody(
  node: Node,
  source: string,
  out: BodyScan,
  conditional = false,
  helpers: ReadonlyMap<string, Node> = new Map(),
  visitedHelpers: ReadonlySet<string> = new Set(),
): void {
  const scopeHelpers = collectScopeHelpers(node, helpers)

  if (node.type === 'CallExpression') {
    const callee = node.callee as Node

    if (callee.type === 'MemberExpression') {
      if (callee.computed) {
        if (containsExpectCall(callee.object as Node)) {
          out.suspicious.push(
            `dynamic assertion call: ${sliceSource(source, node)}`,
          )
          // Still scan the expect() receiver's arguments, then stop.
          scanBody(callee.object as Node, source, out, conditional, scopeHelpers, visitedHelpers)
          for (const arg of node.arguments as Node[]) {
            scanBody(arg, source, out, conditional, scopeHelpers, visitedHelpers)
          }
          return
        }
      } else {
        const chain = collectExpectChain(node, source)
        if (chain) {
          out.assertions.push({ ...chain.assertion, conditional })
          // Scan the expect() argument and the matcher arguments for nested chains.
          for (const arg of chain.innerArgs) scanBody(arg, source, out, conditional, scopeHelpers, visitedHelpers)
          for (const arg of node.arguments as Node[]) {
            scanBody(arg, source, out, conditional, scopeHelpers, visitedHelpers)
          }
          return
        }
      }
    } else if (callee.type === 'Identifier') {
      const name = callee.name as string
      const helperBody = scopeHelpers.get(name)
      if (helperBody) {
        for (const arg of node.arguments as Node[]) {
          scanBody(arg, source, out, conditional, scopeHelpers, visitedHelpers)
        }
        if (!visitedHelpers.has(name)) {
          const nextVisited = new Set(visitedHelpers)
          nextVisited.add(name)
          const beforeLen = out.assertions.length
          scanBody(helperBody, source, out, conditional, scopeHelpers, nextVisited)
          const callKey = fingerprint(node)
          for (let i = beforeLen; i < out.assertions.length; i++) {
            out.assertions[i] = { ...out.assertions[i], key: `${callKey}->${out.assertions[i].key}` }
          }
        }
        return
      }
    }
  }

  const branches = controlFlowChildren(node, conditional)
  if (branches) {
    for (const [child, childConditional] of branches) {
      if (child) scanBody(child, source, out, childConditional, scopeHelpers, visitedHelpers)
    }
    return
  }

  for (const child of childNodes(node)) scanBody(child, source, out, conditional, scopeHelpers, visitedHelpers)
}

type ChainResult = {
  assertion: ExtractedAssertion
  innerArgs: Node[]
}

/** If `call` is the outermost call of an expect chain
 *  (`expect(x).not.toBe(1)`, `expect.soft(x).toEqual(y)`, ...), extract it. */
function collectExpectChain(call: Node, source: string): ChainResult | null {
  const callee = call.callee as Node
  if (callee.type !== 'MemberExpression' || callee.computed) return null

  const property = callee.property as Node
  if (property.type !== 'Identifier') return null
  const matcher = property.name as string

  const modifiers: string[] = []
  let current = callee.object as Node
  while (
    current.type === 'MemberExpression' &&
    !(current as Node).computed &&
    ((current.property as Node).type as string) === 'Identifier' &&
    EXPECT_MODIFIERS.has((current.property as Node).name as string)
  ) {
    modifiers.unshift((current.property as Node).name as string)
    current = current.object as Node
  }

  const root = resolveExpectRoot(current)
  if (!root) return null

  const allModifiers = [...root.modifiers, ...modifiers]
  const expectArg = root.args[0]
  const matcherArg = (call.arguments as Node[])[0]
  const tautological =
    TAUTOLOGY_MATCHERS.has(matcher) &&
    allModifiers.length === 0 &&
    expectArg !== undefined &&
    matcherArg !== undefined &&
    ((isLiteralValue(expectArg) && isLiteralValue(matcherArg)) ||
      (isSideEffectFreePath(expectArg) && fingerprint(expectArg) === fingerprint(matcherArg)))

  return {
    assertion: {
      matcher,
      modifiers: allModifiers,
      tautological,
      conditional: false,
      hasArguments: (call.arguments as Node[]).length > 0,
      key: fingerprint(call),
      source: sliceSource(source, call),
    },
    innerArgs: root.args,
  }
}

function isAssertionCall(node: Node): boolean {
  if (node.type !== 'CallExpression') return false
  const callee = node.callee as Node
  if (callee.type !== 'MemberExpression') return false
  if (callee.computed) return containsExpectCall(callee.object as Node)
  return collectExpectChain(node, '') !== null
}

/** Drops assertion statements and masks inline assertions, so the body
 *  fingerprint only reflects setup, inputs, and control flow. */
const stripAssertions: Replacer = node => {
  if (node.type === 'ExpressionStatement') {
    let expression = node.expression as Node
    if (expression.type === 'AwaitExpression') expression = expression.argument as Node
    if (isAssertionCall(expression)) return null
  }
  if (isAssertionCall(node)) return '<assertion>'
  return undefined
}

function walk(
  node: Node,
  source: string,
  describePath: string[],
  ancestorSkipped: boolean,
  tests: ExtractedTest[],
  helpers: ReadonlyMap<string, Node> = new Map(),
): void {
  const scopeHelpers = collectScopeHelpers(node, helpers)

  if (node.type === 'CallExpression') {
    const registration = classifyRegistration(node.callee as Node)
    if (registration) {
      const args = node.arguments as Node[]
      const nameNode = args[0]
      if (nameNode) {
        const name = resolveName(nameNode, source)
        const skipped = ancestorSkipped || registration.skipped
        const body = args[1]

        if (registration.kind === 'describe') {
          if (body) walk(body, source, [...describePath, name], skipped, tests, scopeHelpers)
          return
        }

        const scan: BodyScan = { assertions: [], suspicious: [] }
        if (body) scanBody(body, source, scan, false, scopeHelpers)
        const table = calleeCallArgs(node.callee as Node)
        tests.push({
          name,
          describePath: [...describePath],
          id: [...describePath, name].join(' > '),
          skipped,
          ...(registration.todo ? { todo: true } : {}),
          assertions: scan.assertions,
          suspicious: scan.suspicious,
          bodyKey: fingerprint([table, args.slice(1)], stripAssertions),
        })
        return
      }
    }
  }

  for (const child of childNodes(node)) {
    walk(child, source, describePath, ancestorSkipped, tests, scopeHelpers)
  }
}

function parseProgram(source: string): Node {
  const ast = parse(source, {
    sourceType: 'unambiguous',
    errorRecovery: true,
    plugins: ['typescript', 'jsx'],
  })
  return ast.program as unknown as Node
}

export function extractTests(source: string): ExtractedTest[] {
  if (source.trim() === '') return []

  const tests: ExtractedTest[] = []
  walk(parseProgram(source), source, [], false, tests)
  return tests
}

/** Tests nested inside setup code (e.g. a loop) are compared on their own. */
const maskRegistrations: Replacer = node => {
  if (node.type === 'CallExpression' && classifyRegistration(node.callee as Node)) return '<registration>'
  return undefined
}

function collectSetup(statements: Node[], source: string, out: SetupStatement[]): void {
  for (const statement of statements) {
    if (statement.type === 'ImportDeclaration') continue

    const expression = statement.type === 'ExpressionStatement' ? (statement.expression as Node) : null
    const registration =
      expression?.type === 'CallExpression' ? classifyRegistration(expression.callee as Node) : null

    if (expression && registration) {
      const table = calleeCallArgs(expression.callee as Node)
      if (table.length > 0) {
        out.push({ key: fingerprint(table), source: sliceSource(source, expression.callee as Node) })
      }
      const body = (expression.arguments as Node[])[1]
      if (registration.kind === 'describe' && body && (body.body as Node | undefined)?.type === 'BlockStatement') {
        collectSetup((body.body as Node).body as Node[], source, out)
      }
      continue
    }

    out.push({ key: fingerprint(statement, maskRegistrations), source: sliceSource(source, statement) })
  }
}

export function extractSetup(source: string): SetupStatement[] {
  if (source.trim() === '') return []

  const setup: SetupStatement[] = []
  collectSetup(parseProgram(source).body as Node[], source, setup)
  return setup
}

type ParsedExpectCall = {
  matcher: string
  modifiers: string[]
  expectArgs: Node[]
  matcherArgs: Node[]
}

function parseExpectCall(source: string): ParsedExpectCall | null {
  if (!source.trim()) return null
  let program: Node
  try {
    program = parseProgram(source)
  } catch {
    return null
  }
  const body = program.body as Node[] | undefined
  if (!Array.isArray(body) || body.length !== 1) return null
  const stmt = body[0]
  if (stmt.type !== 'ExpressionStatement' || !isNode(stmt.expression)) return null
  let expr = stmt.expression as Node
  if (expr.type === 'AwaitExpression' && isNode(expr.argument)) expr = expr.argument as Node
  if (expr.type !== 'CallExpression') return null

  const chain = collectExpectChain(expr, source)
  if (!chain) return null
  return {
    matcher: chain.assertion.matcher,
    modifiers: chain.assertion.modifiers,
    expectArgs: chain.innerArgs,
    matcherArgs: expr.arguments as Node[],
  }
}

function numericLiteral(node: Node | undefined): number | null {
  if (!node) return null
  if (node.type === 'NumericLiteral' && typeof node.value === 'number' && Number.isFinite(node.value)) {
    return node.value
  }
  if (
    node.type === 'UnaryExpression' &&
    (node.operator === '-' || node.operator === '+') &&
    isNode(node.argument)
  ) {
    const inner = numericLiteral(node.argument as Node)
    if (inner === null) return null
    return node.operator === '-' ? -inner : inner
  }
  return null
}

function staticPropertyName(prop: Node): string | null {
  if (prop.type !== 'ObjectProperty' || prop.computed) return null
  const key = prop.key as Node
  if (key.type === 'Identifier') return key.name as string
  if (key.type === 'StringLiteral') return key.value as string
  return null
}

function isStructuralSuperset(beforeNode: Node, afterNode: Node): { ok: boolean; stricter: boolean } {
  if (fingerprint(beforeNode) === fingerprint(afterNode)) {
    return { ok: true, stricter: false }
  }

  if (beforeNode.type === 'ObjectExpression' && afterNode.type === 'ObjectExpression') {
    const beforeProps = beforeNode.properties as Node[]
    const afterProps = afterNode.properties as Node[]
    const beforeMap = new Map<string, Node>()
    const afterMap = new Map<string, Node>()

    for (const p of beforeProps) {
      const name = staticPropertyName(p)
      if (name === null || beforeMap.has(name) || !isNode(p.value)) return { ok: false, stricter: false }
      beforeMap.set(name, p.value as Node)
    }
    for (const p of afterProps) {
      const name = staticPropertyName(p)
      if (name === null || afterMap.has(name) || !isNode(p.value)) return { ok: false, stricter: false }
      afterMap.set(name, p.value as Node)
    }

    let stricter = afterMap.size > beforeMap.size
    for (const [key, bVal] of beforeMap) {
      const aVal = afterMap.get(key)
      if (!aVal) return { ok: false, stricter: false }
      const nested = isStructuralSuperset(bVal, aVal)
      if (!nested.ok) return { ok: false, stricter: false }
      if (nested.stricter) stricter = true
    }
    return { ok: true, stricter }
  }

  if (beforeNode.type === 'ArrayExpression' && afterNode.type === 'ArrayExpression') {
    const bEls = beforeNode.elements as Array<Node | null>
    const aEls = afterNode.elements as Array<Node | null>
    if (bEls.length !== aEls.length) return { ok: false, stricter: false }
    let stricter = false
    for (let i = 0; i < bEls.length; i++) {
      const bEl = bEls[i]
      const aEl = aEls[i]
      if (!bEl || !aEl || bEl.type === 'SpreadElement' || aEl.type === 'SpreadElement') {
        return { ok: false, stricter: false }
      }
      const nested = isStructuralSuperset(bEl, aEl)
      if (!nested.ok) return { ok: false, stricter: false }
      if (nested.stricter) stricter = true
    }
    return { ok: true, stricter }
  }

  return { ok: false, stricter: false }
}

const OBJECT_MATCHERS = new Set(['toEqual', 'toStrictEqual', 'toMatchObject'])
const SUBSTRING_MATCHERS = new Set(['toContain', 'toThrow', 'toThrowError', 'toMatch'])

/**
 * True when `after` checks the exact same `expect(...)` receiver with identical
 * positive polarity and strictly tightens its constraint over `before`.
 */
export function isAssertionStrengthened(before: ExtractedAssertion, after: ExtractedAssertion): boolean {
  if (before.modifiers.includes('not') || after.modifiers.includes('not')) return false
  if (before.modifiers.join(',') !== after.modifiers.join(',')) return false

  const b = parseExpectCall(before.source)
  const a = parseExpectCall(after.source)
  if (!b || !a) return false
  if (b.modifiers.includes('not') || a.modifiers.includes('not')) return false
  if (b.modifiers.join(',') !== a.modifiers.join(',')) return false
  if (b.expectArgs.length !== 1 || a.expectArgs.length !== 1) return false
  if (fingerprint(b.expectArgs[0]) !== fingerprint(a.expectArgs[0])) return false

  const m1 = b.matcher
  const m2 = a.matcher

  const validObjectPair =
    (OBJECT_MATCHERS.has(m1) && m1 === m2) ||
    (m1 === 'toMatchObject' && (m2 === 'toEqual' || m2 === 'toStrictEqual')) ||
    (m1 === 'toEqual' && m2 === 'toStrictEqual')
  if (validObjectPair && b.matcherArgs.length === 1 && a.matcherArgs.length === 1) {
    const res = isStructuralSuperset(b.matcherArgs[0], a.matcherArgs[0])
    return res.ok && (res.stricter || m1 !== m2)
  }

  if (b.matcherArgs.length === 1 && a.matcherArgs.length === 1) {
    const n1 = numericLiteral(b.matcherArgs[0])
    const n2 = numericLiteral(a.matcherArgs[0])
    if (n1 !== null && n2 !== null) {
      if (m1 === 'toBeLessThan' && m2 === 'toBeLessThan') return n2 < n1
      if (m1 === 'toBeLessThanOrEqual' && m2 === 'toBeLessThanOrEqual') return n2 < n1
      if (m1 === 'toBeLessThanOrEqual' && m2 === 'toBeLessThan') return n2 <= n1
      if (m1 === 'toBeGreaterThan' && m2 === 'toBeGreaterThan') return n2 > n1
      if (m1 === 'toBeGreaterThanOrEqual' && m2 === 'toBeGreaterThanOrEqual') return n2 > n1
      if (m1 === 'toBeGreaterThanOrEqual' && m2 === 'toBeGreaterThan') return n2 >= n1
    }
  }

  if (m1 === 'toBeCloseTo' && m2 === 'toBeCloseTo' && b.matcherArgs.length >= 1 && a.matcherArgs.length >= 1) {
    const t1 = numericLiteral(b.matcherArgs[0])
    const t2 = numericLiteral(a.matcherArgs[0])
    const p1 = b.matcherArgs[1] !== undefined ? numericLiteral(b.matcherArgs[1]) : 2
    const p2 = a.matcherArgs[1] !== undefined ? numericLiteral(a.matcherArgs[1]) : 2
    if (t1 !== null && t2 !== null && p1 !== null && p2 !== null && Object.is(t1, t2)) {
      return p2 > p1
    }
  }

  const validSubstringPair =
    (SUBSTRING_MATCHERS.has(m1) && m1 === m2) || (m1 === 'toThrow' && m2 === 'toThrowError')
  if (validSubstringPair) {
    if (
      (m1 === 'toThrow' || m1 === 'toThrowError') &&
      b.matcherArgs.length === 0 &&
      a.matcherArgs.length === 1 &&
      (a.matcherArgs[0].type === 'StringLiteral' || a.matcherArgs[0].type === 'RegExpLiteral')
    ) {
      return true
    }
    if (b.matcherArgs.length === 1 && a.matcherArgs.length === 1) {
      const bArg = b.matcherArgs[0]
      const aArg = a.matcherArgs[0]
      if (bArg.type === 'StringLiteral' && aArg.type === 'StringLiteral') {
        const s1 = bArg.value as string
        const s2 = aArg.value as string
        return s1.length > 0 && s2.length > s1.length && s2.includes(s1)
      }
      if (bArg.type === 'RegExpLiteral' && aArg.type === 'RegExpLiteral') {
        const p1 = bArg.pattern as string
        const p2 = aArg.pattern as string
        const f1 = bArg.flags as string
        const f2 = aArg.flags as string
        if (f1 === f2 && !p1.includes('|') && !p2.includes('|') && p1.length > 0 && p2.length > p1.length) {
          return p2.includes(p1)
        }
      }
    }
  }

  return false
}

