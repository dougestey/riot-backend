import { describe, expect, it } from 'vitest'

import {
  apifyCityLabels,
  mapApifyFacebookItem,
  readApifyWebhook,
  singleApifyCityLabel,
} from '@/lib/ingestion/apify'

const context = { cityId: 4, timezone: 'America/Halifax' }

const nested = {
  url: 'https://www.facebook.com/events/2884468831923164/',
  id: '2884468831923164',
  name: 'Uptown Sparkles 2026',
  utcStartDate: '2026-12-04T21:00:00.000Z',
  utcEndDate: '2026-12-05T01:00:00.000Z',
  timezone: 'UTC-04',
  isCanceled: false,
  eventFrequency: 'SINGLE',
  location: {
    id: '1703152618521128',
    name: "O'Malley's Irish Pub",
    placeType: 'PLACE',
    latitude: 45.27,
    longitude: -66.06,
    streetAddress: '621 Rothesay Avenue',
    city: 'Saint John, NB',
  },
  address: "O'Malley's Irish Pub, 621 Rothesay Avenue, Saint John, NB",
  city: 'Saint John, New Brunswick',
  organizedBy: 'Event by Uptown Saint John',
  hosts: [
    {
      id: '100064792176946',
      name: 'Uptown Saint John',
      url: 'https://www.facebook.com/uptownsj',
      type: 'User',
      profilePictureUrl: 'https://scontent-lga3-1.xx.fbcdn.net/secret.jpg',
    },
  ],
  description: 'Admission is free.',
  externalLinks: ['http://UptownSparkles.com/', 'https://example.com/sparkles'],
  imageUrl: 'https://scontent-lga3-3.xx.fbcdn.net/cover.jpg',
  ticketUrl: 'https://saintjohnpsychicmedium.eventbrite.ca/',
  usersGoing: 296,
  scrapedAt: '2026-12-04T12:06:18.183Z',
}

describe('Apify Facebook mapper', () => {
  it('maps a nested event onto a draft candidate', () => {
    const result = mapApifyFacebookItem(nested, context)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.event).toMatchObject({
      source: 'facebook',
      externalId: '2884468831923164',
      title: 'Uptown Sparkles 2026',
      startDateTime: '2026-12-04T21:00:00.000Z',
      endDateTime: '2026-12-05T01:00:00.000Z',
      timezone: 'America/Halifax',
      cityId: 4,
      description: 'Admission is free.',
      canonicalUrl: 'https://www.facebook.com/events/2884468831923164/',
      website: 'https://saintjohnpsychicmedium.eventbrite.ca/',
      locationText: "O'Malley's Irish Pub, 621 Rothesay Avenue, Saint John, NB",
      cancelled: false,
    })
    expect(result.value.venueName).toBe("O'Malley's Irish Pub")
    expect(result.value.imageUrl).toContain('fbcdn.net')
    expect(JSON.stringify(result.value.sourcePayload)).not.toContain('profilePictureUrl')
    expect(result.value.sourcePayload.externalLinks).toEqual([
      'http://UptownSparkles.com/',
      'https://example.com/sparkles',
    ])
    expect(result.value.sourcePayload.actorTimezone).toBe('UTC-04')
  })

  it('keeps a null end date and uses an https external link when there is no ticket', () => {
    const result = mapApifyFacebookItem(
      {
        ...nested,
        utcEndDate: null,
        ticketUrl: null,
        location: { name: '20 Peel Plaza', placeType: 'TEXT' },
      },
      context,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.event.endDateTime).toBeUndefined()
    expect(result.value.event.website).toBe('https://example.com/sparkles')
    expect(result.value.venueName).toBeUndefined()
  })

  it('marks a canceled occurrence and keeps the occurrence id', () => {
    const result = mapApifyFacebookItem(
      {
        ...nested,
        id: '993881303105854',
        url: 'https://www.facebook.com/events/993881303105854/',
        isCanceled: true,
        eventFrequency: 'WEEKLY',
        parentEventId: '993881293105855',
      },
      context,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.event.externalId).toBe('993881303105854')
    expect(result.value.event.cancelled).toBe(true)
    expect(result.value.sourcePayload.parentEventId).toBe('993881293105855')
  })

  it('reads a flat location name', () => {
    const result = mapApifyFacebookItem(
      {
        id: '1',
        name: 'Flat event',
        utcStartDate: '2026-12-04T21:00:00.000Z',
        url: 'https://www.facebook.com/events/1/',
        'location.name': 'Market Square',
        'location.placeType': 'PLACE',
      },
      context,
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.event.locationText).toBe('Market Square')
    expect(result.value.venueName).toBe('Market Square')
  })

  it('rejects an item without a start', () => {
    const result = mapApifyFacebookItem({ id: '1', name: 'No start' }, context)
    expect(result).toEqual({
      ok: false,
      message: 'Apify item is missing id, title, or utcStartDate',
    })
  })
})

describe('Apify run city labels', () => {
  it('uses the single non-null city label', () => {
    expect(
      singleApifyCityLabel(
        apifyCityLabels([
          { city: 'Saint John, New Brunswick' },
          { city: null },
          { city: ' Saint John, New Brunswick ' },
        ]),
      ),
    ).toBe('Saint John, New Brunswick')
  })

  it('names every distinct label when a run spans cities', () => {
    expect(() =>
      singleApifyCityLabel(['Saint John, New Brunswick', 'Moncton, New Brunswick']),
    ).toThrow(/Saint John, New Brunswick, Moncton, New Brunswick/)
  })
})

describe('Apify webhook', () => {
  const body = {
    eventType: 'ACTOR.RUN.SUCCEEDED',
    eventData: { actorId: 'actor-1', actorRunId: 'run-1' },
    resource: { id: 'run-1', actId: 'actor-1', defaultDatasetId: 'dataset-1', status: 'SUCCEEDED' },
  }

  it('accepts a succeeded run', () => {
    expect(readApifyWebhook(body, 'actor-1')).toEqual({
      ok: true,
      runId: 'run-1',
      datasetId: 'dataset-1',
    })
  })

  it('ignores other event types', () => {
    expect(readApifyWebhook({ ...body, eventType: 'ACTOR.RUN.FAILED' }).ok).toBe(false)
  })

  it('rejects a different actor', () => {
    expect(readApifyWebhook(body, 'other-actor')).toMatchObject({ ok: false, status: 403 })
  })
})
