import argparse
import base64
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

site = Path(__file__).resolve().parents[1]
manifest_path = site / "product-shots.json"


def data_uri(path, mime):
    return f"data:{mime};base64,{base64.b64encode(path.read_bytes()).decode()}"


def share_card(chrome, puppeteer, capture, out):
    logo = data_uri(site / "public/lockup-light.svg", "image/svg+xml")
    font = data_uri(site / "public/fonts/open-runde/open-runde-semibold.woff2", "font/woff2")
    home = data_uri(capture, "image/png")
    with tempfile.TemporaryDirectory() as temp:
        temp = Path(temp)
        html = temp / "card.html"
        html.write_text(
            f"""<!doctype html><html lang="en"><meta charset="utf-8"><style>
@font-face{{font-family:Runde;src:url("{font}")}}
*{{box-sizing:border-box}}
body{{margin:0;width:1200px;height:630px;color:#1d1d1f;font-family:Runde,system-ui,sans-serif;
background:radial-gradient(ellipse at 82% 71%,#e7eeff,transparent 66%),#fbfbfd}}
.logo{{width:158px;position:absolute;left:49px;top:37px}}
.headline{{position:absolute;top:169px;left:56px}}
.eyebrow{{position:absolute;top:-33px;font-size:18px;color:#5f5f66}}
h1{{margin:0;font-size:72px;letter-spacing:-.058em;font-weight:600;line-height:.99}}
p{{font-size:29px;line-height:1.18;color:#4f5059;max-width:385px;margin:25px 0 0}}
.window{{position:absolute;left:531px;top:95px;width:620px;height:auto;
border:1px solid #dddfe8;border-radius:19px;box-shadow:0 25px 70px #212e552c}}
.domain{{position:absolute;bottom:42px;left:56px;font-size:21px;color:#5f5f66}}
</style><body><img class="logo" src="{logo}" alt="Remy"><div class="headline">
<div class="eyebrow">Invite beta on Mac and Windows</div><h1>Three screens.<br>Zero hands.</h1><p>Remy runs your computers for you.</p></div>
<img class="window" src="{home}" alt=""><div class="domain">heyremy.net</div></body></html>""",
            encoding="utf8",
        )
        subprocess.run(
            [
                "node", "-e", """
const [chrome, puppeteer, html, out] = process.argv.slice(1);
(async () => {
  const browser = await require(puppeteer).launch({
    executablePath: chrome, headless: true, timeout: 20000, protocolTimeout: 20000,
    args: ["--disable-features=MacAppCodeSignClone"],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 630, deviceScaleFactor: 1 });
    await page.setContent(require("node:fs").readFileSync(html, "utf8"), { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: out });
    console.log("Rendered gallery share card");
  } finally {
    const process = browser.process();
    await Promise.race([
      browser.close().catch(() => {}),
      new Promise(resolve => setTimeout(resolve, 3000)),
    ]);
    browser.disconnect();
    if (process?.exitCode === null) process.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
""",
                chrome, str(Path(puppeteer).resolve()), str(html), str(out),
            ],
            check=True,
            timeout=75,
        )
    with Image.open(out) as card:
        if card.size != (1200, 630):
            raise ValueError(f"Share card has unexpected size: {card.size}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("gallery", type=Path, help="Pinned gallery export folder")
    parser.add_argument("--chrome", required=True, help="Path to the Chrome executable")
    parser.add_argument("--puppeteer-core", required=True, help="Path to the puppeteer-core module")
    args = parser.parse_args()
    manifest = json.loads(manifest_path.read_bytes())
    home = manifest["home"]
    captures = {}
    for theme, expected in home["captures"].items():
        path = args.gallery / f"home-{theme}.png"
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise ValueError(f"{path} does not match the capture pinned to {home['revision']}")
        with Image.open(path) as img:
            if img.format != "PNG" or img.size != (home["width"], home["height"]):
                raise ValueError(f"{path} is not the pinned-size PNG")
        captures[theme] = path

    with tempfile.TemporaryDirectory() as temp:
        temp = Path(temp)
        generated = {}
        for theme, path in captures.items():
            with Image.open(path) as shot:
                for width in home["widths"]:
                    height = round(width * home["height"] / home["width"])
                    name = f"{theme}-{width}.webp"
                    out = temp / name
                    frame = shot if shot.size == (width, height) else shot.resize(
                        (width, height), Image.Resampling.LANCZOS
                    )
                    frame.save(out, "WEBP", quality=76, method=6)
                    generated[f"media/home-{home['revision'][:7]}/{name}"] = out.read_bytes()
        card = temp / "og-image.png"
        share_card(args.chrome, args.puppeteer_core, captures["light"], card)
        generated["og-image.png"] = card.read_bytes()

    for name, content in generated.items():
        path = site / "public" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    manifest["outputs"] = {
        name: hashlib.sha256(content).hexdigest() for name, content in generated.items()
    }
    manifest_path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf8", newline="\n")


if __name__ == "__main__":
    main()
