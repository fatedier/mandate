import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Element as HastElement, RootContent } from "hast";
import type { LanguageFn } from "highlight.js";
import { createLowlight } from "lowlight";

const highlighter = createLowlight();

/** Dynamic grammar loaders so initial page load does not download all 28
 *  highlight.js grammars before a fenced code block of that language renders. */
const LANGUAGE_LOADERS: Record<string, () => Promise<{ default: LanguageFn }>> = {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  php: () => import("highlight.js/lib/languages/php"),
  python: () => import("highlight.js/lib/languages/python"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml")
};

const LANGUAGE_ALIASES = new Map<string, string>([
  ["sh", "bash"],
  ["zsh", "bash"],
  ["shellscript", "bash"],
  ["h", "c"],
  ["cc", "cpp"],
  ["c++", "cpp"],
  ["h++", "cpp"],
  ["hpp", "cpp"],
  ["hh", "cpp"],
  ["hxx", "cpp"],
  ["cxx", "cpp"],
  ["cs", "csharp"],
  ["c#", "csharp"],
  ["patch", "diff"],
  ["docker", "dockerfile"],
  ["golang", "go"],
  ["gql", "graphql"],
  ["toml", "ini"],
  ["dotenv", "ini"],
  ["env", "ini"],
  ["jsp", "java"],
  ["js", "javascript"],
  ["jsx", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["json5", "json"],
  ["jsonc", "json"],
  ["jsonl", "json"],
  ["ndjson", "json"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  ["pluto", "lua"],
  ["mk", "makefile"],
  ["mak", "makefile"],
  ["make", "makefile"],
  ["md", "markdown"],
  ["mkdown", "markdown"],
  ["mkd", "markdown"],
  ["py", "python"],
  ["gyp", "python"],
  ["ipython", "python"],
  ["rb", "ruby"],
  ["gemspec", "ruby"],
  ["podspec", "ruby"],
  ["thor", "ruby"],
  ["irb", "ruby"],
  ["rs", "rust"],
  ["console", "shell"],
  ["shellsession", "shell"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["html", "xml"],
  ["xhtml", "xml"],
  ["rss", "xml"],
  ["atom", "xml"],
  ["xjb", "xml"],
  ["xsd", "xml"],
  ["xsl", "xml"],
  ["plist", "xml"],
  ["wsf", "xml"],
  ["svg", "xml"],
  ["svelte", "xml"],
  ["vue", "xml"],
  ["yml", "yaml"]
]);

/** Embedded sublanguages referenced via `subLanguage` inside highlight.js
 *  grammars (e.g. `shell` -> `bash`, `javascript`/`typescript` -> `xml` for
 *  JSX, `dockerfile` -> `bash`). Loaded transitively before marking the parent
 *  language ready so first-render highlighting matches eager registration. */
const LANGUAGE_DEPS: Record<string, readonly string[]> = {
  dockerfile: ["bash"],
  javascript: ["xml", "css", "graphql"],
  markdown: ["xml"],
  shell: ["bash"],
  typescript: ["xml", "css", "graphql"],
  xml: ["css", "javascript"],
  yaml: ["ruby"]
};

const loadedLanguages = new Set<string>();
const inflightGrammars = new Map<string, Promise<boolean>>();
const inflightLanguages = new Map<string, Promise<boolean>>();

/** Safety cap so massive pasted logs fall back to plain text instead of
 *  blocking the main thread during tokenization or streaming updates. */
const MAX_HIGHLIGHT_CHARS = 32_000;
const MAX_HIGHLIGHT_LINES = 600;

function resolveCanonicalLanguage(tag: string | null): string | null {
  if (!tag) return null;
  const lower = tag.trim().toLowerCase();
  if (!lower) return null;
  if (Object.hasOwn(LANGUAGE_LOADERS, lower)) return lower;
  const alias = LANGUAGE_ALIASES.get(lower);
  return alias && Object.hasOwn(LANGUAGE_LOADERS, alias) ? alias : null;
}

function collectRequiredGrammars(canonical: string): string[] {
  const visited = new Set<string>([canonical]);
  const queue = [canonical];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const deps = LANGUAGE_DEPS[current];
    if (!deps) continue;
    for (const dep of deps) {
      if (!visited.has(dep) && Object.hasOwn(LANGUAGE_LOADERS, dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return [...visited];
}

function registerGrammar(canonical: string): Promise<boolean> {
  if (highlighter.registered(canonical)) return Promise.resolve(true);
  const existing = inflightGrammars.get(canonical);
  if (existing) return existing;
  const loader = LANGUAGE_LOADERS[canonical];
  if (!loader) return Promise.resolve(false);
  const promise = loader()
    .then((mod) => {
      if (!highlighter.registered(canonical)) {
        highlighter.register(canonical, mod.default);
      }
      return true;
    })
    .catch(() => false)
    .finally(() => {
      inflightGrammars.delete(canonical);
    });
  inflightGrammars.set(canonical, promise);
  return promise;
}

function loadLanguage(canonical: string): Promise<boolean> {
  if (loadedLanguages.has(canonical)) return Promise.resolve(true);
  const existing = inflightLanguages.get(canonical);
  if (existing) return existing;
  const required = collectRequiredGrammars(canonical);
  const promise = Promise.all(required.map(registerGrammar))
    .then((results) => {
      if (results.every(Boolean)) {
        loadedLanguages.add(canonical);
        return true;
      }
      return false;
    })
    .finally(() => {
      inflightLanguages.delete(canonical);
    });
  inflightLanguages.set(canonical, promise);
  return promise;
}

function exceedsHighlightCap(code: string): boolean {
  if (code.length > MAX_HIGHLIGHT_CHARS) return true;
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > MAX_HIGHLIGHT_LINES) return true;
    }
  }
  return false;
}

function classNameOf(node: HastElement): string | undefined {
  const raw = node.properties?.className;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string").join(" ");
  return undefined;
}

function renderHastNodes(nodes: readonly RootContent[]): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.type === "text") {
      out.push(node.value);
    } else if (node.type === "element") {
      out.push(
        <span key={i} className={classNameOf(node)}>
          {renderHastNodes(node.children)}
        </span>
      );
    }
  }
  return out;
}

/** Memoized syntax highlighter for fenced code blocks. Language grammars load
 *  lazily on first use and stay registered synchronously thereafter; completed
 *  blocks above a streaming cursor keep identical `(code, language)` props and
 *  skip re-tokenization entirely. */
export const HighlightedCode = memo(function HighlightedCode({
  code,
  language
}: {
  code: string;
  language: string | null;
}) {
  const canonical = resolveCanonicalLanguage(language);
  const capped = !canonical || !code || exceedsHighlightCap(code);
  const [readyLang, setReadyLang] = useState<string | null>(() =>
    canonical && loadedLanguages.has(canonical) ? canonical : null
  );
  const isReady = Boolean(canonical && (loadedLanguages.has(canonical) || readyLang === canonical));

  useEffect(() => {
    if (capped || !canonical || loadedLanguages.has(canonical)) return;
    let cancelled = false;
    void loadLanguage(canonical).then((ok) => {
      if (!cancelled && ok) setReadyLang(canonical);
    });
    return () => { cancelled = true; };
  }, [canonical, capped]);

  const rendered = useMemo<ReactNode>(() => {
    if (capped || !canonical || !isReady) return code;
    try {
      const root = highlighter.highlight(canonical, code);
      return renderHastNodes(root.children);
    } catch {
      return code;
    }
  }, [code, canonical, capped, isReady]);

  return <>{rendered}</>;
});
