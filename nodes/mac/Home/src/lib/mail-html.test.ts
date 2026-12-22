// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { cleanMail, mailPage, pretends, webLink } from "./mail-html"

const page = (html: string, options = {}) => mailPage(cleanMail(html, options), options)
const body = (html: string, options = {}) => cleanMail(html, options).html

describe("hostile mail", () => {
  it.each([
    ["scripts", '<p>Hi</p><script>alert(1)</script>'],
    ["handlers", '<p onclick="alert(1)" onmouseover=alert(1)>Hi</p><body onload="alert(1)">'],
    ["a broken picture", '<img src=x onerror="alert(1)">'],
    ["svg", '<svg onload="alert(1)"><script>alert(1)</script><image href="https://evil.example/x"/><foreignObject><img src="https://evil.example/y"></foreignObject></svg>'],
    ["math", '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;"></mglyph></table></mtext></math>'],
    ["frames", '<iframe src="https://evil.example"></iframe><object data="https://evil.example"></object><embed src="https://evil.example"><iframe srcdoc="<script>alert(1)</script>"></iframe>'],
    ["templates", '<template><script>alert(1)</script></template>'],
    ["forms", '<form action="https://evil.example"><input name="p" autofocus onfocus="alert(1)"><button formaction="javascript:alert(1)">Go</button></form>'],
    ["head tricks", '<head><base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><link rel="stylesheet" href="https://evil.example/a.css"></head>'],
    ["comments", '<!--[if mso]><img src="https://evil.example/x"><![endif]--><p>Hi</p>'],
  ])("removes %s", (_, html) => {
    expect(body(html)).not.toMatch(/script|onload|onerror|onclick|onfocus|evil\.example|<(?:svg|math|iframe|object|embed|form|input|button|base|meta|link|template)/i)
  })

  it("keeps only links that go to the web or to an address", () => {
    for (const href of ["javascript:alert(1)", "jav&#x61;script:alert(1)", " java\nscript:alert(1)", "&#1;javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:x", "file:///etc/passwd", "//evil.example", "/local", "#top", "blob:https://x.example/1"]) {
      expect(body('<a href="' + href + '">Open</a>')).toBe("<a>Open</a>")
    }
    expect(body('<a href="https://ok.example/a?b=1&amp;c=2" onclick="x()" ping="https://evil.example">Open</a>')).toBe('<a href="https://ok.example/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">Open</a>')
    expect(webLink("mailto:ana@example.com?subject=Hi")).toBe("mailto:ana@example.com?subject=Hi")
  })

  it("asks for nothing until he shows pictures, and never for a tracking pixel", () => {
    const html = '<img src="https://img.example/a.jpg" srcset="https://img.example/b.jpg 2x" width="600"><img src="https://track.example/o.gif" width="1" height="1"><img src="https://track.example/p.gif" style="display:none"><img src="//img.example/c.png"><table background="https://img.example/bg.png"><tr><td background="https://img.example/bg2.png">Hi</td></tr></table>'
    const hidden = cleanMail(html)
    expect(hidden.html).not.toMatch(/https?:|\/\//)
    expect(hidden.blocked).toBe(1)
    const shown = cleanMail(html, { pictures: true })
    expect([...shown.html.matchAll(/https:[^"]+/g)].map((match) => match[0])).toEqual(["https://img.example/a.jpg"])
    expect(shown.blocked).toBe(0)
  })

  it("lets no style fetch, cover the page or grow with the frame", () => {
    const clean = cleanMail('<style>body{background:#eee} @import url("https://evil.example/a.css"); @import "https://evil.example/b;c.css"; @font-face{font-family:x;src:url(https://evil.example/f.woff)} .a{background:url(https://evil.example/1.png);color:#a33} .b{background-image:\\75 rl(https://evil.example/2.png)} .c{background:image-set("https://evil.example/3.png" 1x)} .d{position:fixed;top:0;min-height:100vh;padding:4px} @media (max-width:480px){.a{background:URL( "https://evil.example/4.png" );width:100%}} @media (prefers-color-scheme:dark){.a{color:#fff}} @supports (display:grid){.a{color:red}}</style><div class="a" style="background:#fff url(https://evil.example/5.png);position:absolute;list-style:url(\'https://evil.example/6.png\');--x:url(https://evil.example/7.png);width:expression(alert(1))">Hi</div>')
    const all = clean.css + clean.html + clean.attributes
    expect(all).not.toMatch(/evil|url|import|font-face|image-set|expression|fixed|absolute|100vh|prefers|\\/i)
    expect(clean.css).toContain("padding:4px")
    expect(clean.css).toContain("@media (max-width:480px){.a{background:none;width:100%}")
  })

  it("can't break out of its own style or attributes", () => {
    const clean = cleanMail('<body style="color:red" class="x&quot;><script>alert(1)</script>"><style>.a{color:red}&lt;/style><img src=x onerror=alert(1)>{} .b{content:"</sty" "le><script>"}</style><p>Hi</p>')
    const built = mailPage(clean)
    expect(built).not.toMatch(/<script|onerror/)
    expect(built.match(/<\/style>/g)).toHaveLength(2)
  })

  it("puts the policy before anything the sender wrote", () => {
    const built = page("<p>Hi</p>")
    expect(built.indexOf("Content-Security-Policy")).toBeLessThan(built.indexOf("<style>"))
    expect(built).toContain("default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'")
    expect(page("<p>Hi</p>", { pictures: true })).toContain("img-src data: https:;")
  })
})

describe("reading", () => {
  it("lets typed mail follow the theme and leaves designed mail as it was made", () => {
    const typed = cleanMail('<div style="color:#000;background:#ffffff;font-family:Arial">Hi <span style="color:rgb(31, 73, 125)">there</span> <b style="color:#c0392b">now</b></div>')
    expect(typed.plain).toBe(true)
    expect(typed.html).toBe('<div style="font-family:Arial">Hi <span style="color:rgb(31, 73, 125)">there</span> <b style="color:#c0392b">now</b></div>')
    expect(cleanMail('<b style="color:#c0392b">now</b>', { dark: true }).html).toBe('<b style="color:rgb(224,156,149)">now</b>')
    const designed = cleanMail('<body bgcolor="#f2efe9"><div style="background:#ffffff;color:#000">Hi</div></body>')
    expect(designed.plain).toBe(false)
    expect(designed.attributes).toBe(' bgcolor="#f2efe9"')
    expect(designed.html).toContain("color:#000")
    expect(mailPage(designed, { dark: true })).toContain('<html class="">')
  })

  it("folds what a reply quotes, but not a forward or an answer written below it", () => {
    const quote = '<div class="gmail_quote"><div>On Monday, Ana wrote:</div><blockquote>Earlier</blockquote></div>'
    expect(cleanMail("<div>New</div>" + quote).quoted).toBe(true)
    expect(cleanMail("<div>New</div>" + quote).html).toContain('class="gmail_quote remy-quote"')
    expect(cleanMail(quote).quoted).toBe(false)
    expect(cleanMail("<div>FYI</div>" + quote + "<p>My answer is below</p>").quoted).toBe(false)
    expect(cleanMail('<div>FYI</div><div class="gmail_quote">---------- Forwarded message ---------<br>From: Ana</div>').quoted).toBe(false)
    expect(cleanMail('<p>New</p><hr><div id="divRplyFwdMsg">From: Ana</div><div>Earlier</div>').html.match(/remy-quote/g)).toHaveLength(3)
  })

  it("names pictures inside the message so they can be fetched one by one", () => {
    const clean = cleanMail('<img src="cid:logo%40studio" width="80"><img src="data:image/png;base64,AAAA"><img src="data:image/svg+xml,<svg/>">')
    expect(clean.cids).toEqual(["logo@studio"])
    expect(clean.html).toContain('data-cid="logo@studio"')
    expect(clean.html).not.toContain("svg")
  })

  it("says where a link really goes when its words name another site", () => {
    expect(pretends("https://accounts.northwind.example/sign-in", "https://login.evil.example/n")).toBe("login.evil.example")
    expect(pretends("northwind.example", "https://www.northwind.example/a")).toBeUndefined()
    expect(pretends("Northwind.example", "https://mail.northwind.example/a")).toBeUndefined()
    expect(pretends("Open statement", "https://evil.example")).toBeUndefined()
  })
})
