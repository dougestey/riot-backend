import type { PayloadRequest } from 'payload'

import { ingestNormalizedEvent, normalizeTitle, safeExternalURL } from '@/lib/ingestion/core'
import { downloadAllowedImage, snapshotFacebookCover } from '@/lib/ingestion/media'
import type { NormalizedEvent } from '@/lib/ingestion/types'

const MAX_DATASET_ITEMS = 2_000
const PAGE_SIZE = 100

export type ApifyImportCounts = {
  seen: number
  created: number
  updated: number
  review: number
  failed: number
}

export type ApifyMappedEvent = {
  event: NormalizedEvent
  sourcePayload: Record<string, unknown>
  imageUrl?: string
  venueName?: string
}

type ApifyLocation = {
  id?: unknown
  name?: unknown
  placeType?: unknown
  latitude?: unknown
  longitude?: unknown
  streetAddress?: unknown
  city?: unknown
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function validDate(value: unknown): string | undefined {
  const raw = text(value)
  if (!raw) return undefined
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return undefined
  return date.toISOString()
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function locationOf(record: Record<string, unknown>): ApifyLocation | undefined {
  const location = record.location
  if (location && typeof location === 'object' && !Array.isArray(location)) {
    return location as ApifyLocation
  }
  const flatName = text(record['location.name'])
  if (!flatName) return undefined
  return {
    name: flatName,
    placeType: record['location.placeType'],
  }
}

export function placeVenueName(location: ApifyLocation | undefined): string | undefined {
  if (text(location?.placeType) !== 'PLACE') return undefined
  return text(location?.name)
}

function facebookEventId(record: Record<string, unknown>): string | undefined {
  const id = text(record.id)
  if (id && /^\d+$/.test(id)) return id
  const url = text(record.url)
  return url?.match(/facebook\.com\/events\/(\d+)/i)?.[1]
}

function firstHttps(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined
  for (const entry of value) {
    const url = safeExternalURL(text(entry))
    if (url) return url
  }
  return undefined
}

function hosts(value: unknown): Array<Record<string, string | undefined>> {
  if (!Array.isArray(value)) return []
  return value.slice(0, 20).flatMap((host) => {
    if (!host || typeof host !== 'object') return []
    const record = host as Record<string, unknown>
    return [
      {
        id: text(record.id),
        name: text(record.name),
        url: safeExternalURL(text(record.url)),
        type: text(record.type),
      },
    ]
  })
}

function externalLinks(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .flatMap((entry) => {
      const link = text(entry)?.slice(0, 500)
      return link ? [link] : []
    })
    .slice(0, 10)
}

export function mapApifyFacebookItem(
  value: unknown,
  context: { cityId: number; timezone: string },
): { ok: true; value: ApifyMappedEvent } | { ok: false; message: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, message: 'Apify item is not an object' }
  }
  const record = value as Record<string, unknown>
  const title = text(record.name)
  const startDateTime = validDate(record.utcStartDate)
  const externalId = facebookEventId(record)
  if (!externalId || !title || !startDateTime) {
    return { ok: false, message: 'Apify item is missing id, title, or utcStartDate' }
  }

  const location = locationOf(record)
  const venueName = placeVenueName(location)
  const canonicalUrl = safeExternalURL(text(record.url))
  const website = safeExternalURL(text(record.ticketUrl)) || firstHttps(record.externalLinks)
  const locationText = text(record.address) || text(location?.name)

  return {
    ok: true,
    value: {
      event: {
        source: 'facebook',
        externalId,
        title,
        description: text(record.description),
        startDateTime,
        endDateTime: validDate(record.utcEndDate),
        timezone: context.timezone,
        canonicalUrl,
        website,
        locationText,
        cityId: context.cityId,
        cancelled: record.isCanceled === true,
        sourceUpdatedAt: validDate(record.scrapedAt),
      },
      imageUrl: safeExternalURL(text(record.imageUrl)),
      venueName,
      sourcePayload: {
        organizedBy: text(record.organizedBy),
        hosts: hosts(record.hosts),
        usersResponded: numberOrUndefined(record.usersResponded) ?? null,
        usersInterested: numberOrUndefined(record.usersInterested) ?? null,
        usersGoing: numberOrUndefined(record.usersGoing) ?? null,
        eventFrequency: text(record.eventFrequency),
        parentEventId: text(record.parentEventId),
        isOnline: record.isOnline === true,
        onlineUrl: safeExternalURL(text(record.onlineUrl)),
        scrapedAt: validDate(record.scrapedAt),
        ticketUrl: text(record.ticketUrl)?.slice(0, 500),
        externalLinks: externalLinks(record.externalLinks),
        actorTimezone: text(record.timezone),
        address: text(record.address),
        place: location
          ? {
              id: text(location.id),
              name: text(location.name),
              placeType: text(location.placeType),
              latitude: numberOrUndefined(location.latitude),
              longitude: numberOrUndefined(location.longitude),
              streetAddress: text(location.streetAddress),
              city: text(location.city),
            }
          : undefined,
      },
    },
  }
}

export function apifyCityLabels(items: unknown[]): string[] {
  const labels = new Set<string>()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const city = text((item as Record<string, unknown>).city)
    if (city) labels.add(city)
  }
  return [...labels]
}

export function singleApifyCityLabel(labels: string[]): string {
  if (labels.length !== 1) {
    throw new Error(
      `Apify run city labels must match one city. Saw: ${labels.join(', ') || '(none)'}`,
    )
  }
  return labels[0]
}

export function readApifyWebhook(
  body: unknown,
  expectedActorId?: string,
): { ok: true; runId: string; datasetId: string } | { ok: false; status: number; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, status: 400, error: 'Webhook body is not an object' }
  }
  const record = body as Record<string, unknown>
  if (record.eventType !== 'ACTOR.RUN.SUCCEEDED') {
    return { ok: false, status: 200, error: 'Ignored event' }
  }
  const resource =
    record.resource && typeof record.resource === 'object'
      ? (record.resource as Record<string, unknown>)
      : undefined
  const eventData =
    record.eventData && typeof record.eventData === 'object'
      ? (record.eventData as Record<string, unknown>)
      : undefined
  const runId = text(resource?.id)
  const datasetId = text(resource?.defaultDatasetId)
  if (!runId || !datasetId) {
    return { ok: false, status: 400, error: 'Webhook is missing the run id or dataset id' }
  }
  if (expectedActorId) {
    const actorId = text(resource?.actId) || text(resource?.actorId) || text(eventData?.actorId)
    if (actorId !== expectedActorId) {
      return { ok: false, status: 403, error: 'Actor is not allowed' }
    }
  }
  return { ok: true, runId, datasetId }
}

export async function fetchApifyDatasetItems(datasetId: string): Promise<unknown[]> {
  const token = process.env.APIFY_TOKEN
  if (!token) throw new Error('APIFY_TOKEN is required')
  const items: unknown[] = []
  while (items.length < MAX_DATASET_ITEMS) {
    const url = new URL(`https://api.apify.com/v2/datasets/${encodeURIComponent(datasetId)}/items`)
    url.searchParams.set('format', 'json')
    url.searchParams.set('clean', 'true')
    url.searchParams.set('limit', String(PAGE_SIZE))
    url.searchParams.set('offset', String(items.length))
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) throw new Error(`Apify dataset fetch failed (${response.status})`)
    const page = (await response.json()) as unknown
    if (!Array.isArray(page) || page.length === 0) break
    items.push(...page)
    if (page.length < PAGE_SIZE) break
  }
  return items.slice(0, MAX_DATASET_ITEMS)
}

async function venueIdsByName(req: PayloadRequest, cityId: number): Promise<Map<string, number>> {
  const venues = await req.payload.find({
    collection: 'venues',
    where: { city: { equals: cityId } },
    depth: 0,
    limit: 1_000,
    pagination: false,
    overrideAccess: true,
    req,
    select: { name: true },
  })
  const byName = new Map<string, number>()
  for (const venue of venues.docs) {
    const key = normalizeTitle(venue.name)
    if (key && !byName.has(key)) byName.set(key, venue.id)
  }
  return byName
}

async function withConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

export async function importApifyDataset(
  req: PayloadRequest,
  items: unknown[],
): Promise<ApifyImportCounts> {
  const counts: ApifyImportCounts = { seen: 0, created: 0, updated: 0, review: 0, failed: 0 }
  if (items.length === 0) return counts

  const label = singleApifyCityLabel(apifyCityLabels(items))
  const cities = await req.payload.find({
    collection: 'cities',
    where: { apifyLabel: { equals: label } },
    depth: 0,
    limit: 2,
    overrideAccess: true,
    req,
  })
  if (cities.docs.length !== 1) {
    throw new Error(`No city with apifyLabel "${label}"`)
  }
  const city = cities.docs[0]
  const venues = await venueIdsByName(req, city.id)
  const prepared: ApifyMappedEvent[] = []

  for (const item of items) {
    counts.seen++
    const mapped = mapApifyFacebookItem(item, { cityId: city.id, timezone: city.timezone })
    if (!mapped.ok) {
      counts.failed++
      req.payload.logger.warn({ msg: mapped.message })
      continue
    }
    if (mapped.value.venueName) {
      mapped.value.event.venueId = venues.get(normalizeTitle(mapped.value.venueName))
    }
    prepared.push(mapped.value)
  }

  const downloaded = new Map<string, { image: Buffer; mimeType: string; extension: string }>()
  await withConcurrency(prepared, 4, async (item) => {
    if (!item.imageUrl) return
    try {
      downloaded.set(item.event.externalId, await downloadAllowedImage(item.imageUrl, 'Facebook'))
    } catch (error) {
      req.payload.logger.warn({
        msg: `Facebook cover download failed for ${item.event.externalId}`,
        err: error,
      })
    }
  })

  for (const item of prepared) {
    const file = downloaded.get(item.event.externalId)
    if (!file || !item.imageUrl) continue
    try {
      const snapshot = await snapshotFacebookCover(
        req,
        item.event.externalId,
        item.imageUrl,
        item.event.title,
        file,
      )
      item.event.featuredImageId = snapshot.id
    } catch (error) {
      req.payload.logger.warn({
        msg: `Facebook cover snapshot failed for ${item.event.externalId}`,
        err: error,
      })
    }
  }

  for (const item of prepared) {
    try {
      const result = await ingestNormalizedEvent(req, {
        event: item.event,
        sourcePayload: item.sourcePayload,
      })
      if (result.state === 'created') counts.created++
      else if (result.state === 'updated') counts.updated++
      else if (result.state === 'needs-review') counts.review++
      else counts.failed++
    } catch (error) {
      counts.failed++
      req.payload.logger.error({
        msg: `Apify import failed for Facebook event ${item.event.externalId}`,
        err: error,
      })
    }
  }

  return counts
}
