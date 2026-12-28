import { MOST_PICTURES, PICTURE_SIDE, type AssistantPicture } from '../../shared/assistant'

/** The pictures among what was pasted, dropped or chosen. */
export const pictureFiles = (data: DataTransfer | null): File[] => [...(data?.files ?? [])].filter((f) => f.type.startsWith('image/'))
export const urlOf = (p: AssistantPicture): string => `data:${p.type};base64,${p.data}`

/** Reads a picture and makes it as small as the services do anyway. */
export async function readPicture(file: File): Promise<AssistantPicture> {
  // The address of a file in memory would need a wider rule for the whole page, so it is read as a bitmap.
  const picture = await createImageBitmap(file).catch(() => { throw new Error(`${file.name || 'This picture'} could not be read. PNG, JPEG, WebP and GIF work.`) })
  const scale = Math.min(1, PICTURE_SIDE / Math.max(picture.width, picture.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(picture.width * scale))
  canvas.height = Math.max(1, Math.round(picture.height * scale))
  const context = canvas.getContext('2d')!
  const draw = (): void => context.drawImage(picture, 0, 0, canvas.width, canvas.height)
  draw()
  // Letters stay sharp in a PNG. A photo would be large in one.
  const png = canvas.toDataURL('image/png')
  if (png.length < 1_500_000) { picture.close(); return { type: 'image/png', data: png.slice(png.indexOf(',') + 1) } }
  // A JPEG has nothing to see through, which would turn black.
  context.fillStyle = '#fff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  draw()
  picture.close()
  const jpeg = canvas.toDataURL('image/jpeg', 0.85)
  return { type: 'image/jpeg', data: jpeg.slice(jpeg.indexOf(',') + 1) }
}

/** Adds pictures to those there are, up to the most that go along. */
export async function addPictures(there: AssistantPicture[], files: File[]): Promise<{ all: AssistantPicture[]; left: number }> {
  const taken = files.slice(0, Math.max(0, MOST_PICTURES - there.length))
  return { all: [...there, ...(await Promise.all(taken.map(readPicture)))], left: files.length - taken.length }
}
