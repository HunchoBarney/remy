/** A file's bytes as base64, to send with a message. */
export const base64 = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader()
  reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "")
  reader.onerror = () => reject(reader.error)
  reader.readAsDataURL(file)
})
