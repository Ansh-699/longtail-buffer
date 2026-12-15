import type { Metadata } from "next";

import { Shell } from "@/components/ui.tsx";
import { html, title, toc } from "./content.ts";

export const metadata: Metadata = {
  title: "Buffer docs",
  description: "How Buffer works end to end on Solana devnet: the system, the user journey, the program, CoinGecko data, the services, guards and deployment.",
};

/** The contents of docs/README.md, prebuilt by scripts/docs-page.py: diagrams are inline SVG. */
function Contents() {
  return (
    <ol>
      {toc.map((section) => (
        <li key={section.id}>
          <a href={`#${section.id}`}>{section.name}</a>
          {section.children.length > 0 && (
            <ol>
              {section.children.map((child) => (
                <li key={child.id}>
                  <a href={`#${child.id}`}>{child.name}</a>
                </li>
              ))}
            </ol>
          )}
        </li>
      ))}
    </ol>
  );
}

export default function Docs() {
  return (
    <Shell>
      <div className="intro">
        <h1>{title}</h1>
        <p className="lede">The whole system on one page: what runs where, the journey from faucet to withdrawal, the program, how CoinGecko data is used, and what happens when something fails.</p>
      </div>
      <div className="docs">
        <details className="tocMobile">
          <summary>On this page</summary>
          <Contents />
        </details>
        <article className="card wide doc" dangerouslySetInnerHTML={{ __html: html }} />
        <nav className="toc" aria-label="On this page">
          <h2>On this page</h2>
          <Contents />
        </nav>
      </div>
    </Shell>
  );
}
