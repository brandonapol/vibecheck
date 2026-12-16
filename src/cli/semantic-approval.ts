import { readFileSync } from 'node:fs'
import type { Config } from '../config/schema.js'

export type SemanticApproval = {
  reason: string
}

type GithubUser = {
  login?: unknown
  type?: unknown
}

type GithubReview = {
  state?: unknown
  user?: GithubUser | null
}

type GithubLabel = {
  name?: unknown
}

type GithubEventPayload = {
  pull_request?: {
    labels?: Array<GithubLabel | string> | null
  } | null
  review?: GithubReview | null
  reviews?: GithubReview[] | null
}

function isHumanApprovedReview(review: unknown): string | undefined {
  if (!review || typeof review !== 'object') return undefined
  const r = review as GithubReview
  if (typeof r.state !== 'string' || r.state.toLowerCase() !== 'approved') return undefined
  const user = r.user
  if (!user || typeof user !== 'object') return undefined
  if (user.type !== 'User') return undefined
  if (typeof user.login !== 'string' || user.login.length === 0 || user.login.endsWith('[bot]')) return undefined
  return user.login
}

/**
 * Resolves verifiable human sign-off for legitimate test refactors in CI.
 * Only active when `env.CI` is non-empty; never reads commit messages or git trailers.
 */
export function resolveSemanticApproval(
  config: Config,
  env: Record<string, string | undefined>,
): SemanticApproval | undefined {
  if (!env.CI) return undefined
  const targetLabel = config.semanticDiff.approvalLabel

  if (env.GITHUB_EVENT_PATH) {
    let payload: GithubEventPayload
    try {
      const raw = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf-8')) as unknown
      if (!raw || typeof raw !== 'object') return undefined
      payload = raw as GithubEventPayload
    } catch {
      return undefined
    }

    const rawLabels = payload.pull_request?.labels
    if (Array.isArray(rawLabels)) {
      const matched = rawLabels.some(item => {
        if (typeof item === 'string') return item === targetLabel
        return Boolean(item && typeof item === 'object' && item.name === targetLabel)
      })
      if (matched) return { reason: `GitHub PR label '${targetLabel}'` }
    }

    const directApprover = isHumanApprovedReview(payload.review)
    if (directApprover) return { reason: `GitHub PR review approved by @${directApprover}` }

    if (Array.isArray(payload.reviews)) {
      for (const review of payload.reviews) {
        const approver = isHumanApprovedReview(review)
        if (approver) return { reason: `GitHub PR review approved by @${approver}` }
      }
    }
  }

  if (env.CI_MERGE_REQUEST_LABELS) {
    const labels = env.CI_MERGE_REQUEST_LABELS.split(',').map(s => s.trim()).filter(Boolean)
    if (labels.includes(targetLabel)) {
      return { reason: `GitLab MR label '${targetLabel}'` }
    }
  }

  return undefined
}
