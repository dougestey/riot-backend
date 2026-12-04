import { timingSafeEqual } from 'node:crypto'

import config from '@payload-config'
import { createLocalReq, getPayload } from 'payload'

import { readApifyWebhook } from '@/lib/ingestion/apify'

function secretsMatch(provided: string, expected: string): boolean {
  const left = Buffer.from(provided)
  const right = Buffer.from(expected)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function providedSecret(request: Request): string {
  const header = request.headers.get('x-apify-webhook-secret')?.trim()
  if (header) return header
  const authorization = request.headers.get('authorization') || ''
  return authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : ''
}

export async function POST(request: Request) {
  const expected = process.env.APIFY_WEBHOOK_SECRET
  if (!expected) {
    return Response.json({ error: 'Webhook is not configured' }, { status: 503 })
  }
  const provided = providedSecret(request)
  if (!provided || !secretsMatch(provided, expected)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const parsed = readApifyWebhook(body, process.env.APIFY_ACTOR_ID)
  if (!parsed.ok) {
    return Response.json({ error: parsed.error }, { status: parsed.status })
  }

  const payload = await getPayload({ config })
  const req = await createLocalReq({}, payload)
  const job = await payload.jobs.queue({
    task: 'importApifyRun',
    input: { runId: parsed.runId, datasetId: parsed.datasetId },
    queue: 'ingestion',
    overrideAccess: true,
    req,
  })

  return Response.json({ queued: true, jobId: job.id }, { status: 202 })
}
