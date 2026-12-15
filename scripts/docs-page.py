#!/usr/bin/env python3
"""Rebuild the site's /docs page from docs/README.md.

    python3 scripts/docs-page.py

Every ```mermaid block is rendered to SVG by mermaid-cli in headless Chrome
(CHROME, default /usr/bin/google-chrome; scratch files in DOCS_WORK, default a
new directory under /var/tmp), the markdown is converted with python3's
`markdown` module, and the result is written to app/docs/content.ts: the page
ships prebuilt HTML and SVG, with no Mermaid or markdown code at runtime.
Links to other files of the repository point at the public repository.
"""
import html
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import markdown

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "docs/README.md"
OUT = ROOT / "app/docs/content.ts"
REPO = "https://github.com/Ansh-699/longtail-buffer/blob/main/"
CHROME = os.environ.get("CHROME", "/usr/bin/google-chrome")
# The site's colours (app/globals.css), so the diagrams sit on its white cards.
# Labels are measured in a wide font and drawn on the page in the site's
# narrower Manrope (app/globals.css, .diagram), centred in the space measured,
# so no label is cut off whatever the visitor's fonts.
FONT = "DejaVu Sans, Verdana, sans-serif"
MERMAID = {
    "theme": "base", "fontFamily": FONT,
    "themeVariables": {
        "fontFamily": FONT, "fontSize": "15px",
        "primaryColor": "#ecf6f3", "primaryBorderColor": "#006e60", "primaryTextColor": "#092d2e",
        "secondaryColor": "#f4f9f7", "tertiaryColor": "#ffffff", "lineColor": "#496665",
        "textColor": "#092d2e", "clusterBkg": "#f4f9f7", "clusterBorder": "#b6e2d8",
        "actorBkg": "#ecf6f3", "actorBorder": "#006e60", "noteBkgColor": "#dcf8ee", "noteBorderColor": "#63d6bd",
        "edgeLabelBackground": "#ffffff",
    },
    "flowchart": {"htmlLabels": False, "curve": "basis", "nodeSpacing": 34, "rankSpacing": 44},
    "sequence": {"mirrorActors": False, "actorMargin": 24, "width": 128, "boxMargin": 8,
                 "actorFontFamily": FONT, "messageFontFamily": FONT, "noteFontFamily": FONT},
}


def render(blocks, labels, work):
    """One SVG per block, ids made unique so several can share a page."""
    (work / "config.json").write_text(json.dumps(MERMAID))
    (work / "puppeteer.json").write_text(json.dumps({"executablePath": CHROME, "args": ["--no-sandbox", "--headless=new"]}))
    svgs = []
    for i, block in enumerate(blocks, 1):
        src, svg = work / f"diagram-{i}.mmd", work / f"diagram-{i}.svg"
        src.write_text(block)
        subprocess.run(
            ["npx", "-y", "@mermaid-js/mermaid-cli@11", "-q", "-p", work / "puppeteer.json", "-c", work / "config.json",
             "-b", "transparent", "-I", f"docs-diagram-{i}", "-i", src, "-o", svg],
            check=True, env={**os.environ, "PUPPETEER_SKIP_DOWNLOAD": "1"},
        )
        text = re.sub(r"<\?xml[^>]*>\s*", "", svg.read_text())
        # Natural width as a CSS variable: the page scales a diagram down to
        # its column, and on a phone scrolls it sideways instead of shrinking it.
        width = float(re.search(r'viewBox="[-\d.]+ [-\d.]+ ([\d.]+)', text).group(1))
        root = re.match(r"<svg[^>]*>", text).group(0)
        tidy = re.sub(r' (width|style|role|aria-roledescription)="[^"]*"', "", root)
        tidy = tidy.replace("<svg", f'<svg style="--w:{round(width)}px" role="img" aria-label="{html.escape(labels[i - 1])}"', 1)
        svgs.append(text.replace(root, tidy, 1))
    return svgs


def main():
    text = SOURCE.read_text()
    # The page has its own contents list beside the text.
    text = re.sub(r"\n## Contents\n.*?(?=\n## )", "\n", text, flags=re.S)
    title = re.match(r"# (.+)\n", text).group(1)
    text = text[text.index("\n") + 1:]
    blocks = re.findall(r"```mermaid\n(.*?)```", text, flags=re.S)
    # Each diagram is labelled with the heading it sits under.
    labels = [f"Diagram: {re.findall(r'^#{2,3} (.+)$', text[:m.start()], flags=re.M)[-1]}"
              for m in re.finditer(r"```mermaid\n", text)]
    text = re.sub(r"```mermaid\n.*?```", lambda m, n=iter(range(1, 999)): f"\nDIAGRAM{next(n)}\n", text, flags=re.S)

    md = markdown.Markdown(extensions=["tables", "fenced_code", "toc"], extension_configs={"toc": {"toc_depth": "2-3"}})
    body = md.convert(text)
    toc = [{"id": h["id"], "name": h["name"], "children": [{"id": c["id"], "name": c["name"]} for c in h["children"]]} for h in md.toc_tokens]

    work = Path(os.environ.get("DOCS_WORK") or tempfile.mkdtemp(prefix="buffer-docs-", dir="/var/tmp"))
    work.mkdir(parents=True, exist_ok=True)
    for i, svg in enumerate(render(blocks, labels, work), 1):
        body = body.replace(f"<p>DIAGRAM{i}</p>", f'<figure class="diagram">{svg}</figure>')
    assert "DIAGRAM" not in body, "a diagram placeholder was left in the page"

    def link(m):
        href = m.group(1)
        if re.match(r"[a-z]+:|#", href):
            return m.group(0)
        path, _, anchor = href.partition("#")
        target = os.path.normpath(os.path.join("docs", path))
        return f'href="{REPO}{target}{"#" + anchor if anchor else ""}"'

    body = re.sub(r'href="([^"]+)"', link, body)
    body = re.sub(r'<a href="(https?:[^"]+)"', r'<a href="\1" target="_blank" rel="noreferrer"', body)
    body = body.replace("<table>", '<div class="scroll"><table>').replace("</table>", "</table></div>")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(
        "// Generated by scripts/docs-page.py from docs/README.md. Do not edit: run the script.\n"
        f"export const title = {json.dumps(title)};\n"
        f"export const toc: readonly {{ id: string; name: string; children: readonly {{ id: string; name: string }}[] }}[] = {json.dumps(toc, indent=1)};\n"
        f"export const html = {json.dumps(body, ensure_ascii=False)};\n"
    )
    print(f"{OUT.relative_to(ROOT)}: {len(blocks)} diagrams, {len(toc)} sections, {OUT.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
