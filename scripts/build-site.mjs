// The website: site/ as it is, plus one page for every guide in docs/.
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { Marked } from "marked";

const out = "dist/site";
const repo = "https://github.com/cobalt-sync/cobalt-sync";
const guides = [
  ["index", "Get started"],
  ["using", "Everyday use"],
  ["self-hosting", "Server with Docker"],
  ["unraid", "Server on Unraid"],
  ["recovery", "Recovery"],
  ["security", "Security"],
];
const address = (name) => (name === "index" ? "./" : name);
const escape = (text) =>
  text.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
// The same anchors as on GitHub, so links work in both places.
const anchor = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
function link(href) {
  const [file, hash] = href.split("#");
  const end = hash ? "#" + hash : "";
  if (!file || /^(https?|mailto):/.test(file)) return href;
  if (file.startsWith("../")) return repo + "/blob/main/" + file.slice(3) + end;
  const name = file.replace(/\.md$/, "");
  if (!guides.some(([guide]) => guide === name))
    throw Error("Link to an unknown guide: " + href);
  return address(name) + end;
}

function page({ name, title, summary, body, headings }) {
  const menu = guides
    .map(([guide, label]) => {
      const here = guide === name;
      const sections = here
        ? `<ul>${headings.map(([id, text]) => `<li><a href="#${id}">${text}</a></li>`).join("")}</ul>`
        : "";
      return `<li><a href="/docs/${guide === "index" ? "" : guide}"${here ? ' aria-current="page"' : ""}>${label}</a>${sections}</li>`;
    })
    .join("\n");
  const url =
    "https://cobaltsync.app/docs/" + (name === "index" ? "" : (name ?? ""));
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${title} — Cobalt Sync</title>
    <meta name="description" content="${summary}" />
    <meta name="theme-color" content="#ffffff" />
    ${name ? `<link rel="canonical" href="${url}" />` : '<meta name="robots" content="noindex" />'}
    <link rel="icon" href="/cobalt.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/style.css" />
    <link rel="stylesheet" href="/docs.css" />
  </head>
  <body class="docs">
    <a class="skip" href="#main">Skip to content</a>
    <header class="bar">
      <a class="brand" href="/"
        ><img src="/cobalt.svg" width="32" height="32" alt="" />Cobalt Sync</a
      >
      <a class="github" href="${repo}">GitHub</a>
    </header>
    <div class="columns">
      <aside aria-label="Guides"><ul>
${menu}
      </ul></aside>
      <main id="main">
${body}
      </main>
    </div>
  </body>
</html>
`;
}

await rm(out, { recursive: true, force: true });
await cp("site", out, { recursive: true });
await mkdir(out + "/docs");
for (const [name] of guides) {
  const source = await readFile("docs/" + name + ".md", "utf8");
  const headings = [];
  const marked = new Marked({
    renderer: {
      heading({ tokens, depth, text }) {
        const html = this.parser.parseInline(tokens);
        const id = anchor(text);
        if (depth === 2) headings.push([id, html]);
        return `<h${depth} id="${id}">${html}</h${depth}>\n`;
      },
      link({ href, tokens }) {
        return `<a href="${escape(link(href))}">${this.parser.parseInline(tokens)}</a>`;
      },
      table(token) {
        const cells = (row, tag) =>
          `<tr>${row.map((c) => `<${tag}>${this.parser.parseInline(c.tokens)}</${tag}>`).join("")}</tr>`;
        return `<div class="table" tabindex="0" role="region" aria-label="Table"><table><thead>${cells(token.header, "th")}</thead><tbody>${token.rows.map((r) => cells(r, "td")).join("")}</tbody></table></div>\n`;
      },
    },
  });
  const body = marked.parse(source);
  const [, title, summary] = source.match(/^# (.+)\n\n(.+)\n/);
  const plain = summary.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  await writeFile(
    `${out}/docs/${name}.html`,
    page({
      name,
      title: escape(title),
      summary: escape(plain),
      body,
      headings,
    }),
  );
}
await writeFile(
  out + "/404.html",
  page({
    title: "Page not found",
    summary: "This page does not exist.",
    body: '<h1>Page not found</h1><p>Go to the <a href="/docs/">guides</a> or the <a href="/">home page</a>.</p>',
  }),
);
console.log("Website in " + out);
