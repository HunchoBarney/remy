// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { Prose } from "./prose"

const html = (text: string) => renderToStaticMarkup(<Prose text={text} />).replace(/ (class|title|rel|target|referrerPolicy)="[^"]*"/g, "")

it("shows lists, code and links as what they are", () => {
  expect(html("Tomorrow **two** things:\n- 11 AM Lunch\n- 3 PM `sync`\n\n1. First\n2. Then")).toBe('<div><p>Tomorrow <strong>two</strong> things:</p><ul><li>11 AM Lunch</li><li>3 PM <code>sync</code></li></ul><ol start="1"><li>First</li><li>Then</li></ol></div>')
  expect(html("See https://sfmta.com/a, or [the form](https://x.com/f).")).toBe('<div><p>See <a href="https://sfmta.com/a">sfmta.com/a</a>, or <a href="https://x.com/f">the form</a>.</p></div>')
  const paris = '<a href="https://en.wikipedia.org/wiki/Paris_(mythology)">'
  expect(html("[Paris](https://en.wikipedia.org/wiki/Paris_(mythology)) (https://en.wikipedia.org/wiki/Paris_(mythology)).")).toBe(`<div><p>${paris}Paris</a> (${paris}en.wikipedia.org/wiki/Paris_(mythology)</a>).</p></div>`)
  expect(html("```ts\nconst a = 1\n\nb()\n```")).toBe("<div><pre>const a = 1\n\nb()</pre></div>")
})

it("never turns words into markup or a link that isn't a web page", () => {
  expect(html('<img src=x onerror="alert(1)"> [open](javascript:alert(1)) 2 * 3 * 4')).toBe('<div><p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt; [open](javascript:alert(1)) 2 * 3 * 4</p></div>')
})

it("loads nothing by itself and links only web pages over https and mail addresses", () => {
  expect(html("![chart](https://x.com/a.png?d=secret) http://x.com/f [Dana](mailto:dana@acme.co)")).toBe('<div><p><a href="https://x.com/a.png?d=secret">chart</a> http://x.com/f <a href="mailto:dana@acme.co">Dana</a></p></div>')
})
