import { useEffect, useState } from "react"

/** True while the window is shown and focused; always-on effects stop when it isn't, so a Home left open in the background draws nothing. */
export function useAwake() {
  const read = () => !document.hidden && document.hasFocus()
  const [awake, setAwake] = useState(read)
  useEffect(() => {
    const update = () => setAwake(read())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])
  return awake
}
