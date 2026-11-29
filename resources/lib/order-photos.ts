import { apiGet, discard, upload } from '../functions/session'

/**
 * Photographs on an order, from the browser's side.
 *
 * Two things a plain `<input type="file">` and a plain `<img>` do not do here.
 *
 * Sending: a phone camera writes four megabytes for a picture that will be
 * shown four hundred pixels wide. It is scaled down on the phone first, so a
 * courier on a kerb with one bar of signal can still send it. The server
 * decodes and re-encodes whatever arrives regardless (photos.ts), so this is a
 * courtesy to the connection and not the thing that keeps a photograph clean.
 *
 * Showing: most of these photographs are private, and what proves who is
 * asking travels in headers this app sets (`session.ts`), which an `<img>`
 * never sends. So a private photograph is fetched the way the rest of the API
 * is and shown from memory.
 */

export interface PhotoRef {
  id: string
  url: string
  kind: 'dropoff' | 'instruction' | 'dish'
}

/** The longest edge sent. The server keeps 1600; sending more is only slower. */
const SEND_MAX_EDGE = 1600

/** Scale a picture down before sending it. Anything that cannot be drawn is sent as it is, for the server to judge. */
export async function shrinkPhoto(file: Blob): Promise<Blob> {
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined')
      return file

    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    const scale = Math.min(1, SEND_MAX_EDGE / Math.max(bitmap.width, bitmap.height))
    // Already small and already a JPEG: drawing it again would only soften it.
    if (scale === 1 && file.type === 'image/jpeg') {
      bitmap.close()
      return file
    }

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()

    const drawn = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    return drawn ?? file
  }
  catch {
    return file
  }
}

export type UploadAnswer = { ok: true, photo: PhotoRef } | { ok: false, message: string }

/** Send one photograph. `kind` is left out for a courier's proof, where the address already says what it is. */
export async function uploadPhoto(url: string, file: Blob, kind?: 'instruction' | 'dish'): Promise<UploadAnswer> {
  const form = new FormData()
  form.append('photo', await shrinkPhoto(file), 'photo.jpg')
  if (kind)
    form.append('kind', kind)

  try {
    const response = await upload(url, form)
    const body = await response.json().catch(() => ({}))
    return response.ok && body.data ? { ok: true, photo: body.data } : { ok: false, message: String(body.message ?? '') }
  }
  catch {
    return { ok: false, message: '' }
  }
}

export async function removePhoto(url: string): Promise<boolean> {
  try {
    return (await discard(url)).ok
  }
  catch {
    return false
  }
}

const shown = new Map<string, Promise<string>>()

/**
 * Something an `<img>` can show for a photograph only this person may see.
 *
 * Fetched once per page and kept, so a list that re-renders does not ask for
 * every picture again. Empty when it cannot be had, which the markup treats as
 * no picture.
 */
export function photoSource(url: string): Promise<string> {
  let source = shown.get(url)
  if (!source) {
    source = apiGet(url)
      .then(async response => response.ok ? URL.createObjectURL(await response.blob()) : '')
      .catch(() => '')
    shown.set(url, source)
    // A failure is not remembered: the next look may be allowed, or back online.
    void source.then((value) => {
      if (!value)
        shown.delete(url)
    })
  }
  return source
}

/** Every photograph in a list, resolved to something showable, in order. */
export async function photoSources(photos: PhotoRef[]): Promise<Array<PhotoRef & { src: string }>> {
  return (await Promise.all(photos.map(async photo => ({ ...photo, src: await photoSource(photo.url) })))).filter(photo => photo.src)
}
