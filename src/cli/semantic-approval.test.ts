import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultConfig, defineConfig } from '../config/schema.js'
import { detectConfigWeakening } from '../analyzers/config-diff.js'
import { runCheck } from './runner.js'
import { resolveSemanticApproval } from './semantic-approval.js'

describe('CI semantic refactor approval and config protection (#141)', () => {
  let tmpDir = ''

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
    tmpDir = ''
  })

  it('provides a non-empty default semanticDiff.approvalLabel and guards changes in detectConfigWeakening', () => {
    expect(defaultConfig.semanticDiff.approvalLabel).toBe('vibecheck:approved')
    const base = defineConfig({ semanticDiff: { approvalLabel: 'maintainer-approved' } })
    const head = defineConfig({ semanticDiff: { approvalLabel: 'self-approved' } })
    const violations = detectConfigWeakening(base, head)
    expect(violations.map(v => v.field)).toContain('semanticDiff.approvalLabel')
  })

  it('resolves GitHub PR label, human review approval, and GitLab MR label in CI while rejecting bots and bad JSON', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'vibecheck-sem-approval-'))
    const config = defineConfig({ semanticDiff: { approvalLabel: 'vibecheck:refactor-approved' } })

    const labelEvent = join(tmpDir, 'label.json')
    writeFileSync(
      labelEvent,
      JSON.stringify({ pull_request: { labels: [{ name: 'vibecheck:refactor-approved' }] } }),
    )
    expect(resolveSemanticApproval(config, { CI: 'true', GITHUB_EVENT_PATH: labelEvent })?.reason).toContain(
      'vibecheck:refactor-approved',
    )
    expect(resolveSemanticApproval(config, { GITHUB_EVENT_PATH: labelEvent })).toBeUndefined()

    const reviewEvent = join(tmpDir, 'review.json')
    writeFileSync(
      reviewEvent,
      JSON.stringify({
        review: { state: 'approved', user: { login: 'jane', type: 'User' } },
        pull_request: { labels: [] },
      }),
    )
    expect(resolveSemanticApproval(config, { CI: 'true', GITHUB_EVENT_PATH: reviewEvent })?.reason).toContain('jane')

    const botEvent = join(tmpDir, 'bot.json')
    writeFileSync(
      botEvent,
      JSON.stringify({
        review: { state: 'approved', user: { login: 'github-actions[bot]', type: 'Bot' } },
        reviews: [{ state: 'APPROVED', user: { login: 'bot-helper[bot]', type: 'User' } }],
        pull_request: { labels: [{ name: 'enhancement' }] },
      }),
    )
    expect(resolveSemanticApproval(config, { CI: 'true', GITHUB_EVENT_PATH: botEvent })).toBeUndefined()

    const corruptEvent = join(tmpDir, 'corrupt.json')
    writeFileSync(corruptEvent, '{broken')
    expect(resolveSemanticApproval(config, { CI: 'true', GITHUB_EVENT_PATH: corruptEvent })).toBeUndefined()
    expect(
      resolveSemanticApproval(config, { CI: 'true', GITHUB_EVENT_PATH: join(tmpDir, 'missing.json') }),
    ).toBeUndefined()

    expect(
      resolveSemanticApproval(config, {
        CI: 'true',
        CI_MERGE_REQUEST_LABELS: 'docs,vibecheck:refactor-approved,ready',
      })?.reason,
    ).toContain('vibecheck:refactor-approved')
  })

  it('satisfies only the semanticDiff gate in runCheck without bypassing protected, tamper, or config gates', async () => {
    const config = defineConfig({ mutation: { enabled: false }, semanticDiff: { enabled: true, enforcement: 'block' } })
    const approved = await runCheck(config, {
      mutationScore: 100,
      semanticViolations: [
        { file: 'src/a.test.ts', pattern: 'setup-changed', detail: 'fixture updated' },
        { file: 'src/a.test.ts', pattern: 'test-deletion', detail: 'deprecated test removed' },
        { file: 'src/a.test.ts', pattern: 'test-body-changed', detail: 'signature changed' },
      ],
      semanticApproved: { reason: 'PR label vibecheck:approved' },
      ran: { mutation: false, semanticDiff: true, hiddenTests: false },
    })
    expect(approved.pass).toBe(true)
    expect(approved.failures).toEqual([])

    const stillBlockedOnProtected = await runCheck(config, {
      mutationScore: 100,
      semanticViolations: [{ file: 'src/crit.test.ts', pattern: 'test-deletion', detail: 'deleted' }],
      protectedViolations: [{ file: 'src/crit.test.ts', rule: 'protected-file-weakened', detail: 'deleted' }],
      semanticApproved: { reason: 'PR label vibecheck:approved' },
      ran: { mutation: false, semanticDiff: true, hiddenTests: false },
    })
    expect(stillBlockedOnProtected.pass).toBe(false)
    expect(stillBlockedOnProtected.failures[0]).toContain('Protected test')
  })
})
