import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runPropertyTests } from './property-tests.js'
import { defineConfig } from '../config/schema.js'
import { detectConfigWeakening } from './config-diff.js'
import { runCheck } from '../cli/runner.js'

describe('property-based test analyzer, runCheck wiring & config-diff guards (#143)', () => {
  const tempDirs: string[] = []

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function write(base: string, rel: string, content: string): void {
    const target = join(base, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('verifies fast-check default/explicit/const numRuns, named imports, asyncProperty, and rejects spoofed imports', async () => {
    const dir = makeDir('vibecheck-prop-fc-')
    write(dir, 'src/core/clamp.ts', 'export const clamp = (x: number) => Math.max(0, x)\n')
    write(dir, 'src/core/asyncOp.ts', 'export const asyncOp = async (x: number) => x + 1\n')
    write(dir, 'src/core/spoof.ts', 'export const spoof = (x: string) => x.length\n')
    write(dir, 'src/core/types.d.ts', 'export type Num = number\n')

    write(
      dir,
      'src/core/clamp.test.ts',
      `import { it, expect } from 'vitest'
import fc from 'fast-check'
import { clamp } from './clamp.js'
const RUNS = 600
it('clamps', () => {
  fc.assert(fc.property(fc.integer(), n => { expect(clamp(n)).toBeGreaterThanOrEqual(0) }), { numRuns: RUNS })
})
`,
    )
    write(
      dir,
      'src/core/asyncOp.test.ts',
      `import { it, expect } from 'vitest'
import { assert as fcAssert, asyncProperty, integer } from 'fast-check'
import { asyncOp } from './asyncOp.js'
it('async property with default 100 runs', async () => {
  await fcAssert(asyncProperty(integer(), async n => { expect(await asyncOp(n)).toBe(n + 1) }))
})
`,
    )
    write(
      dir,
      'src/core/spoof.test.ts',
      `import { it, expect } from 'vitest'
import * as fc from 'fast-check'
import { spoof } from './spoof.js'
it('imports fast-check without property call', () => {
  expect(typeof fc).toBe('object')
  expect(spoof('abc')).toBe(3)
})
`,
    )

    const cfg500 = defineConfig({
      propertyTests: {
        enabled: true,
        framework: 'fast-check',
        requiredFor: ['src/core/**/*.ts'],
        minIterations: 500,
      },
    })
    const rep500 = await runPropertyTests(cfg500, dir)
    expect(rep500.requiredFiles).toEqual(['src/core/asyncOp.ts', 'src/core/clamp.ts', 'src/core/spoof.ts'])
    expect(rep500.coveredFiles).toEqual(['src/core/clamp.ts'])
    expect(rep500.coverage).toBe(33)
    expect(rep500.violations.map(v => `${v.file}:${v.kind}`)).toEqual([
      'src/core/asyncOp.ts:insufficient-iterations',
      'src/core/spoof.ts:missing-property-test',
    ])

    const emptyCfg = defineConfig({
      propertyTests: {
        enabled: true,
        framework: 'fast-check',
        requiredFor: ['src/nonexistent/**/*.ts'],
        minIterations: 100,
      },
    })
    const emptyRep = await runPropertyTests(emptyCfg, dir)
    expect(emptyRep.coverage).toBe(100)
    expect(emptyRep.violations).toEqual([])
  })

  it('verifies jsverify (jsc.assert/forall and jsc.property) and Python hypothesis (@given/@settings)', async () => {
    const jscDir = makeDir('vibecheck-prop-jsc-')
    write(jscDir, 'src/core/codec.ts', 'export const id = (s: string) => s\n')
    write(jscDir, 'src/core/pair.ts', 'export const pair = (n: number) => [n, n]\n')
    write(
      jscDir,
      'src/core/codec.test.ts',
      `import jsc from 'jsverify'
import { id } from './codec.js'
jsc.assert(jsc.forall('string', (s: string) => id(s) === s), { tests: 250 })
`,
    )
    write(
      jscDir,
      'src/core/pair.test.ts',
      `import { property } from 'jsverify'
import { pair } from './pair.js'
property('pairs number', 'nat', (n: number) => pair(n).length === 2)
`,
    )

    const jscRep = await runPropertyTests(
      defineConfig({
        propertyTests: {
          enabled: true,
          framework: 'jsverify',
          requiredFor: ['src/core/**/*.ts'],
          minIterations: 100,
        },
      }),
      jscDir,
    )
    expect(jscRep.coverage).toBe(100)
    expect(jscRep.coveredFiles).toEqual(['src/core/codec.ts', 'src/core/pair.ts'])

    const pyDir = makeDir('vibecheck-prop-py-')
    write(pyDir, 'ml/__init__.py', '')
    write(pyDir, 'ml/norm.py', 'def clamp01(x: float) -> float:\n    return max(0.0, min(1.0, x))\n')
    write(pyDir, 'ml/scale.py', 'def scale(x: int) -> int:\n    return x * 2\n')
    write(
      pyDir,
      'ml/test_norm.py',
      `from hypothesis import given, settings, strategies as st
from norm import clamp01

# @given(st.integers()) in comment must be ignored
@settings(max_examples=300)
@given(st.floats(allow_nan=False, allow_infinity=False))
def test_clamp(x):
    assert 0.0 <= clamp01(x) <= 1.0
`,
    )
    write(
      pyDir,
      'ml/test_scale.py',
      `import hypothesis
from ml.scale import scale

@hypothesis.given(hypothesis.strategies.integers())
def test_scale_default(x):
    assert scale(x) == x + x
`,
    )

    const pyRep = await runPropertyTests(
      defineConfig({
        testPatterns: ['**/test_*.py'],
        propertyTests: {
          enabled: true,
          framework: 'hypothesis',
          requiredFor: ['ml/**/*.py'],
          minIterations: 100,
        },
      }),
      pyDir,
    )
    expect(pyRep.coverage).toBe(100)
    expect(pyRep.coveredFiles).toEqual(['ml/norm.py', 'ml/scale.py'])
  })

  it('wires property coverage, skipped state, and blocking violations in runCheck and guards propertyTests in detectConfigWeakening', async () => {
    const cfg = defineConfig({
      threshold: 70,
      mutation: { enabled: false },
      semanticDiff: { enabled: true, enforcement: 'warn' },
      propertyTests: {
        enabled: true,
        framework: 'fast-check',
        requiredFor: ['src/core/**/*.ts'],
        minIterations: 500,
      },
    })

    const partial = await runCheck(cfg, {
      mutationScore: 100,
      semanticViolations: [],
      property: {
        coverage: 50,
        requiredFiles: ['src/core/a.ts', 'src/core/b.ts'],
        coveredFiles: ['src/core/a.ts'],
        uncoveredFiles: ['src/core/b.ts'],
        violations: [
          {
            file: 'src/core/b.ts',
            kind: 'missing-property-test',
            detail: "Missing 'fast-check' property-based test (minIterations: 500)",
          },
        ],
      },
    })
    expect(partial.score.total).toBe(67)
    expect(partial.pass).toBe(false)
    expect(partial.report).toContain('Property Coverage:    50%')
    expect(partial.report).toContain('src/core/b.ts')

    const skipped = await runCheck(cfg, {
      mutationScore: 100,
      semanticViolations: [],
      ran: { mutation: false, semanticDiff: true, propertyTests: false },
    })
    expect(skipped.pass).toBe(true)
    expect(skipped.report).toContain('Property Coverage:    — (skipped)')

    const disabledBase = defineConfig({ propertyTests: { enabled: false } })
    expect(
      detectConfigWeakening(
        disabledBase,
        defineConfig({
          propertyTests: { enabled: true, framework: 'hypothesis', requiredFor: ['src/**/*.py'], minIterations: 200 },
        }),
      ),
    ).toEqual([])

    const enabledBase = defineConfig({
      propertyTests: {
        enabled: true,
        framework: 'fast-check',
        requiredFor: ['src/core/**/*.ts', 'src/crypto/**/*.ts'],
        minIterations: 1000,
      },
    })
    expect(
      detectConfigWeakening(enabledBase, defineConfig({ propertyTests: { enabled: false } })).map(v => v.field),
    ).toEqual(['propertyTests.enabled'])
    expect(
      detectConfigWeakening(
        enabledBase,
        defineConfig({
          propertyTests: {
            enabled: true,
            framework: 'jsverify',
            requiredFor: ['src/core/**/*.ts'],
            minIterations: 100,
          },
        }),
      ).map(v => v.field),
    ).toEqual(['propertyTests.framework', 'propertyTests.minIterations', 'propertyTests.requiredFor'])
  })
})
