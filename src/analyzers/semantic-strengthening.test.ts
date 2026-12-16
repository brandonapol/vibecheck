import { describe, it, expect } from 'vitest'
import { detectWeakeningInDiff } from './semantic-diff.js'

describe('detectWeakeningInDiff — monotonic assertion strengthening (#141)', () => {
  it('allows top-level and nested object property supersets in toEqual, toStrictEqual, and toMatchObject', () => {
    const before = `
      it('checks user and receipt', () => {
        expect(getUser(1)).toEqual({ id: 1 })
        expect(createOrder()).toMatchObject({ meta: { version: 1 } })
        expect(getReceipt()).toStrictEqual({ items: [{ sku: 'A', qty: 2 }] })
      })
    `
    const after = `
      it('checks user and receipt', () => {
        expect(getUser(1)).toEqual({ id: 1, role: 'admin', active: true })
        expect(createOrder()).toMatchObject({ meta: { version: 1, region: 'us' }, ok: true })
        expect(getReceipt()).toStrictEqual({ items: [{ sku: 'A', qty: 2, price: 10 }], paid: true })
      })
    `
    expect(detectWeakeningInDiff(before, after, 'user.test.ts')).toEqual([])
  })

  it('rejects property removal, lateral value swaps, .not negation supersets, and receiver swaps', () => {
    expect(
      detectWeakeningInDiff(
        `it('drop', () => { expect(getUser(1)).toEqual({ id: 1, role: 'admin' }) })`,
        `it('drop', () => { expect(getUser(1)).toEqual({ id: 1 }) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')

    expect(
      detectWeakeningInDiff(
        `it('swap', () => { expect(getUser(1)).toEqual({ id: 1 }) })`,
        `it('swap', () => { expect(getUser(1)).toEqual({ id: 2, role: 'admin' }) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')

    expect(
      detectWeakeningInDiff(
        `it('neg', () => { expect(getUser(1)).not.toEqual({ id: 2 }) })`,
        `it('neg', () => { expect(getUser(1)).not.toEqual({ id: 2, role: 'x' }) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')

    expect(
      detectWeakeningInDiff(
        `it('recv', () => { expect(getUser(1)).toEqual({ id: 1 }) })`,
        `it('recv', () => { expect(getUser(99)).toEqual({ id: 1, extra: true }) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')
  })

  it('allows tighter upper/lower numeric bounds, higher toBeCloseTo precision, and more specific substrings', () => {
    const before = `
      it('tightens bounds', () => {
        expect(latency()).toBeLessThan(100)
        expect(retries()).toBeLessThanOrEqual(5)
        expect(throughput()).toBeGreaterThan(10)
        expect(delta()).toBeGreaterThan(-10)
        expect(count()).toBeGreaterThanOrEqual(0)
        expect(calcPi()).toBeCloseTo(3.14159, 2)
        expect(() => withdraw(-5)).toThrowError('Invalid')
        expect(formatErr()).toContain('error')
      })
    `
    const after = `
      it('tightens bounds', () => {
        expect(latency()).toBeLessThan(50)
        expect(retries()).toBeLessThanOrEqual(2)
        expect(throughput()).toBeGreaterThan(25)
        expect(delta()).toBeGreaterThan(-2)
        expect(count()).toBeGreaterThanOrEqual(5)
        expect(calcPi()).toBeCloseTo(3.14159, 5)
        expect(() => withdraw(-5)).toThrowError('Invalid amount')
        expect(formatErr()).toContain('error: invalid amount')
      })
    `
    expect(detectWeakeningInDiff(before, after, 'bounds.test.ts')).toEqual([])
  })

  it('still flags loosened numeric bounds and lowered toBeCloseTo precision', () => {
    expect(
      detectWeakeningInDiff(
        `it('upper', () => { expect(latency()).toBeLessThan(50) })`,
        `it('upper', () => { expect(latency()).toBeLessThan(100) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')

    expect(
      detectWeakeningInDiff(
        `it('lower', () => { expect(score()).toBeGreaterThan(20) })`,
        `it('lower', () => { expect(score()).toBeGreaterThan(10) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')

    expect(
      detectWeakeningInDiff(
        `it('close', () => { expect(pi()).toBeCloseTo(3.14159, 5) })`,
        `it('close', () => { expect(pi()).toBeCloseTo(3.14159, 2) })`,
        'test.ts',
      ).map(v => v.pattern),
    ).toContain('assertion-changed')
  })
})
