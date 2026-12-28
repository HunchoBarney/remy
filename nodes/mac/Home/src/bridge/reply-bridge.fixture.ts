import { expect } from "vitest"
import type { Inbound, Outbound } from "./types"

export function reviewed(receive: (message: Inbound) => void) {
  const ready = new Map<string, object>()
  return (frame: Outbound) => {
    if (frame.type === "feed.prepare" || frame.type === "mail.prepare") {
      const { type, id, ...body } = frame
      const permit = "check-" + id
      if ("resume" in body) {
        expect(type).toBe("mail.prepare")
        expect(body.resume).toBe(true)
        delete body.resume
      }
      ready.set(permit, structuredClone(body))
      receive({ type: type === "feed.prepare" ? "ok" : "mail.ready", id, permit })
    }
    if (frame.type === "feed.commit" || frame.type === "mail.commit") {
      const { id, type, permit, ...body } = frame
      expect(ready.get(permit)).toEqual(body)
      expect(ready.delete(permit)).toBe(true)
    }
    if (frame.type === "feed.send") expect(frame.replies.some(({ item }) => item.startsWith("gmail:"))).toBe(false)
    if (frame.type === "mail.send") expect(frame.compose.thread && !frame.compose.forward).toBeFalsy()
  }
}
