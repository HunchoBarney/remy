import { expect, it } from "vitest"
import { quickTodo, readWhen } from "./quick-todo"

const june = (day: number, hour = 0, minute = 0, second = 0) => new Date(2026, 5, day, hour, minute, second).getTime()
/** A Wednesday, at noon. */
const now = june(17, 12)

it.each([
  ["Pay Greg back today at 5pm", "Pay Greg back", june(17, 17)],
  ["Pay Greg back at 5pm today", "Pay Greg back", june(17, 17)],
  ["Call Mom tomorrow at 5", "Call Mom", june(18, 17)],
  ["Call tomorrow at noon", "Call", june(18, 12)],
  ["Call at noon tomorrow", "Call", june(18, 12)],
  ["Run 5k tomorrow", "Run 5k", june(18, 23, 59, 59)],
  ["Pay rent by Friday", "Pay rent", june(19, 23, 59, 59)],
  ["Buy bread, tomorrow.", "Buy bread", june(18, 23, 59, 59)],
  ["Send the form June 30", "Send the form", june(30, 23, 59, 59)],
  ["Send the form by 6/30", "Send the form", june(30, 23, 59, 59)],
  ["Submit it by midnight Friday", "Submit it", june(19, 23, 59, 59)],
  ["Submit it tomorrow at midnight", "Submit it", june(18, 23, 59, 59)],
  ["Call Ruby tomorrow at 5pm", "Call Ruby", june(18, 17)],
  ["Call Ruby on Friday", "Call Ruby", june(19, 23, 59, 59)],
  ["Paint the door black tomorrow", "Paint the door black", june(18, 23, 59, 59)],
  ["Take the bins out tonight", "Take the bins out tonight", june(17, 23, 59, 59)],
])("takes the day off the end of “%s”", (text, title, due) => {
  expect(quickTodo(text, now)).toEqual({ title, due })
})

it.each([
  "Buy stamps", "Read 1984", "Call the 24 hour vet", "Upgrade node to 24.1", "Ask May", "Look at the sun", "Friday",
  "Move lunch to Friday", "Water the plants every Friday", "Prepare slides for tomorrow", "Fix what broke yesterday", "Friday dinner plans",
  "Send notes today at 9am", "Vacation Friday to Sunday", "Call Ann Friday or Monday", "Finish taxes next week", "Buy plywood 3/4", "Get size 6 1/2", "Rate the film 10/10", "Shop Black Friday", "Shop Cyber Monday at 9am", "Watch Freaky Friday", "Send the form June 1",
])("leaves “%s” as he typed it", (text) => {
  expect(quickTodo(text, now)).toEqual({ title: text })
})

it("tells a day from a time", () => {
  expect(readWhen("Pay rent Friday", now)).toEqual({ title: "Pay rent", start: june(19), timed: false })
  expect(readWhen("Pay rent Friday at 9am", now)).toEqual({ title: "Pay rent", start: june(19, 9), timed: true })
})
