const SIDE = 320
/** The most a contact's picture may take, as a data URL. The brain refuses a bigger one. */
const MOST = 120_000

/** The middle of a picture he chose, small enough to keep with a contact. */
export async function squarePicture(file: Blob): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const { naturalWidth: width, naturalHeight: height } = image
    const from = Math.min(width, height)
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = Math.min(SIDE, from)
    const pen = canvas.getContext("2d")!
    pen.fillStyle = "#fff"
    pen.fillRect(0, 0, canvas.width, canvas.height)
    pen.drawImage(image, (width - from) / 2, (height - from) / 2, from, from, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.86, 0.7, 0.5]) {
      const picture = canvas.toDataURL("image/jpeg", quality)
      if (picture.startsWith("data:image/jpeg;base64,") && picture.length <= MOST) return picture
    }
    throw new Error("Too big")
  } finally {
    URL.revokeObjectURL(url)
  }
}
