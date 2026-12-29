import type { PoolClient } from "pg"

import * as rules from "./reliability-rules.js"

export type ReliabilitySummary = {
  score: number
  recentTrend: number
  recordedEvents: number
  needsFollowUp: boolean
  lastIssue: null | {
    kind: "no_show" | "cancellation"
    occurredAt: string
    delta: number
    noticeHours: number | null
  }
}

export const loadReliabilitySummaries = (
  client: PoolClient, userIds: string[], ministryIds: string[],
): Promise<Map<string, ReliabilitySummary>> =>
  rules.loadReliabilitySummaries(client, userIds, ministryIds)

export const emptyReliabilitySummary = (): ReliabilitySummary =>
  rules.emptyReliabilitySummary() as ReliabilitySummary
