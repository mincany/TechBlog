import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createMarkdownProcessor, type RehypePlugin } from "@astrojs/markdown-remark";

// The six design files live once, as served raw, in public/gridarena/raw.
// The pages render those same files at build time, so page and raw file cannot differ.
export const DOCS = [
  { slug: "design", file: "DESIGN.md", label: "Top design file", blurb: "The contract, the rulings on conflicts, the build plan, the IAM table, the unverified claims." },
  { slug: "judge", file: "01-judge.md", label: "01 Judge", blurb: "Simulator, policy SDK, invariants, scores." },
  { slug: "agents", file: "02-agents.md", label: "02 Agents", blurb: "Planner, Coder and Critic agents, their tools and prompts." },
  { slug: "orchestration", file: "03-orchestration.md", label: "03 Orchestration", blurb: "The search loop and the sandbox." },
  { slug: "webapp", file: "04-webapp.md", label: "04 Web app", blurb: "HTTP API, data model, sign-in, tool handlers, React app." },
  { slug: "infra", file: "05-infra.md", label: "05 Infrastructure", blurb: "CDK stacks, IAM, auth, CI/CD, observability, spend caps." },
] as const;

export const RAW_DIR = "/gridarena/raw/";

type HtmlNode = { tagName?: string; properties?: { href?: unknown }; children?: HtmlNode[] };

// True when a link target is the reader's own machine (loopback host or a file: address).
function isOwnMachine(href: string) {
  let url: URL;
  try {
    url = new URL(href, "https://site.invalid/");
  } catch {
    return false;
  }
  const host = url.hostname.replace(/\.$/, "");
  return (
    url.protocol === "file:" ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === "0.0.0.0"
  );
}

// The design text names dev addresses such as http://localhost:5173. On a public page such a link
// is dead, so it is shown as the plain text it was written as. Every other link stays a link.
// shortcut: only Markdown links are unlinked. An image, or an <a> typed as raw HTML (it is parsed
// after this step), is kept. The six files have neither; handle them here if one is ever added.
const unlinkOwnMachine: RehypePlugin = () => (tree) => {
  const walk = (node: HtmlNode) => {
    if (!node.children) return;
    node.children = node.children.flatMap((child) => {
      walk(child);
      const href = child.tagName === "a" ? child.properties?.href : undefined;
      return typeof href === "string" && isOwnMachine(href) ? (child.children ?? []) : [child];
    });
  };
  walk(tree as HtmlNode);
};

// smartypants is off so quotes and double dashes in the design text stay exactly as written.
const processor = await createMarkdownProcessor({ smartypants: false, rehypePlugins: [unlinkOwnMachine] });

export async function renderDoc(file: string) {
  const text = readFileSync(join(process.cwd(), "public", "gridarena", "raw", file), "utf-8");
  const { code, metadata } = await processor.render(text);
  const title = metadata.headings.find((h) => h.depth === 1)?.text ?? file;
  return { html: code, title };
}
