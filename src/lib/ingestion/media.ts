import { extname } from 'node:path'

import type { PayloadRequest } from 'payload'

import type { InstagramMedia } from '@/lib/instagram'

const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const ALLOWED_HOST_SUFFIXES = ['.fbcdn.net', '.cdninstagram.com', '.instagram.com']

function assertAllowedMediaURL(value: string): URL {
  const url = new URL(value)
  if (
    url.protocol !== 'https:' ||
    !ALLOWED_HOST_SUFFIXES.some(
      (suffix) => url.hostname.endsWith(suffix) || url.hostname === suffix.slice(1),
    )
  ) {
    throw new Error('Media URL host is not allowed')
  }
  return url
}

function extensionFor(url: URL, mimeType: string): string {
  const ext = extname(url.pathname).toLowerCase()
  if (/^\.(jpg|jpeg|png|webp|gif)$/.test(ext)) return ext
  if (mimeType.includes('png')) return '.png'
  if (mimeType.includes('webp')) return '.webp'
  if (mimeType.includes('gif')) return '.gif'
  return '.jpg'
}

type ExternalImage = {
  sourceKey: string
  url: string
  alt: string
  caption?: string
  credit?: string
  tags: string[]
  platform: 'instagram' | 'facebook' | 'wordpress'
  externalId: string
  filename: string
  kind?: string
  file?: { image: Buffer; mimeType: string }
}

export async function downloadAllowedImage(url: string, kind = 'Remote') {
  const requestedURL = assertAllowedMediaURL(url)
  const response = await fetch(requestedURL, {
    signal: AbortSignal.timeout(20_000),
    redirect: 'follow',
  })
  if (!response.ok) throw new Error(`${kind} media download failed (${response.status})`)
  assertAllowedMediaURL(response.url)

  const contentLength = Number(response.headers.get('content-length') || 0)
  if (contentLength > MAX_IMAGE_BYTES) throw new Error(`${kind} image exceeds 15 MB`)
  const mimeType = (response.headers.get('content-type') || 'image/jpeg').split(';')[0]
  if (!mimeType.startsWith('image/')) throw new Error(`${kind} media is not an image`)
  const image = Buffer.from(await response.arrayBuffer())
  if (image.length === 0 || image.length > MAX_IMAGE_BYTES) {
    throw new Error(`${kind} image is empty or exceeds 15 MB`)
  }
  return { image, mimeType, extension: extensionFor(requestedURL, mimeType) }
}

async function snapshotExternalImage(req: PayloadRequest, input: ExternalImage) {
  const kind = input.kind || 'Remote'
  const existing = await req.payload.find({
    collection: 'media',
    where: { 'source.sourceKey': { equals: input.sourceKey } },
    depth: 0,
    limit: 1,
    overrideAccess: true,
    req,
  })

  const file = input.file || (await downloadAllowedImage(input.url, kind))
  const { image, mimeType } = file
  const extension =
    'extension' in file ? file.extension : extensionFor(new URL(input.url), mimeType)

  if (existing.docs[0]) {
    return { id: existing.docs[0].id, image, mimeType, created: false }
  }
  try {
    const created = await req.payload.create({
      collection: 'media',
      data: {
        alt: input.alt.slice(0, 250),
        caption: input.caption?.slice(0, 1_000),
        credit: input.credit || input.url,
        tags: input.tags,
        source: {
          sourceKey: input.sourceKey,
          platform: input.platform,
          externalId: input.externalId,
          sourceUrl: input.url,
        },
      },
      file: {
        data: image,
        mimetype: mimeType,
        name: `${input.filename}${extension}`,
        size: image.length,
      },
      overrideAccess: true,
      req,
    })
    return { id: created.id, image, mimeType, created: true }
  } catch (error) {
    const winner = await req.payload.find({
      collection: 'media',
      where: { 'source.sourceKey': { equals: input.sourceKey } },
      depth: 0,
      limit: 1,
      overrideAccess: true,
      req,
    })
    if (!winner.docs[0]) throw error
    return { id: winner.docs[0].id, image, mimeType, created: false }
  }
}

export async function snapshotFacebookCover(
  req: PayloadRequest,
  eventId: string,
  imageUrl: string,
  alt: string,
  file?: { image: Buffer; mimeType: string; extension: string },
) {
  return snapshotExternalImage(req, {
    sourceKey: `facebook:${eventId}`,
    url: imageUrl,
    alt,
    tags: ['facebook-import'],
    platform: 'facebook',
    externalId: eventId,
    filename: `facebook-${eventId}`,
    kind: 'Facebook',
    file,
  })
}

export async function snapshotInstagramMedia(req: PayloadRequest, media: InstagramMedia) {
  const mediaURL = media.media_url || media.thumbnail_url
  if (!mediaURL) throw new Error('Instagram media has no downloadable image or thumbnail')
  return snapshotExternalImage(req, {
    sourceKey: `instagram:${media.id}`,
    url: mediaURL,
    alt: media.caption?.slice(0, 250) || `Instagram post by ${media.username || 'venue'}`,
    caption: media.caption?.slice(0, 1_000),
    credit: media.permalink || mediaURL,
    tags: ['instagram-import'],
    platform: 'instagram',
    externalId: media.id,
    filename: `instagram-${media.id}`,
    kind: 'Instagram',
  })
}
