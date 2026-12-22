import type { SettingsSectionId } from "./settings-nav";

export type SettingsSearchEntry = {
  section: SettingsSectionId;
  label: string;
  /** Where it lives, for the result row's second line. */
  group: string;
  /** Terms someone would plausibly type that the label doesn't contain. */
  keywords?: string;
  /** SettingRow anchor to scroll to. Without one the result just opens the section. */
  anchor?: string;
  /** Present only in the desktop build. */
  desktopOnly?: boolean;
};

/**
 * Hand-maintained index of every reachable setting.
 *
 * It is static rather than collected from rendered rows because only the
 * active section is mounted — a render-time registry could only ever find
 * settings you had already navigated to, which is the opposite of what search
 * is for. The cost is that a renamed field needs its entry updated; the test
 * suite pins section ids and anchor uniqueness, and a stale entry degrades to
 * a missed hit rather than a broken screen.
 */
export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  // General
  { section: "general", group: "Personal agent", label: "Personal agent's name", anchor: "personal-agent-name", keywords: "name rename assistant voice via sidebar global your" },
  { section: "general", group: "Appearance", label: "Theme", anchor: "theme", keywords: "dark light color scheme appearance" },
  { section: "general", group: "Appearance", label: "Chat font size", anchor: "chat-font-size", keywords: "text size font conversation messages prose reading px" },
  { section: "general", group: "Appearance", label: "Interface zoom", anchor: "interface-zoom", keywords: "scale size bigger smaller text display percent", desktopOnly: true },
  { section: "general", group: "Agents", label: "Delegation preferences", anchor: "agent-preferences", keywords: "planning implementation review who handles" },
  { section: "general", group: "Agents", label: "Context compression threshold", anchor: "context-compression", keywords: "tokens budget summarize history manager workers" },
  { section: "general", group: "Agents", label: "Compact idle threads", anchor: "idle-compaction", keywords: "idle compaction prompt cache expires quiet smallest context tokens summarize" },
  { section: "general", group: "Agents", label: "Review tool calls", anchor: "tool-call-review", keywords: "tool-call review approval approve hold back risky command terminal write second look model safety your rules allow ask first permission own words" },
  { section: "general", group: "Background tasks", label: "Run scheduled checks", anchor: "schedules-enabled", keywords: "schedules cron duty pause off toggle" },
  { section: "general", group: "Background tasks", label: "Dream maintenance", anchor: "dream-enabled", keywords: "memory consolidation idle nightly prune maintenance schedule run now trigger manual history log runs applied rejected" },
  { section: "general", group: "Web Access", label: "Listen address", anchor: "web-host", keywords: "host bind ip network 127.0.0.1 lan", desktopOnly: true },
  { section: "general", group: "Web Access", label: "Port", anchor: "web-port", keywords: "server address", desktopOnly: true },
  { section: "general", group: "Storage", label: "Database", anchor: "storage-cleanup", keywords: "cleanup vacuum disk size shrink chat history retention" },

  // Notifications
  { section: "notifications", group: "Notifications", label: "Channels", anchor: "notifications-channels", keywords: "push phone alert notify telegram desktop browser" },
  { section: "notifications", group: "Notifications", label: "Telegram", keywords: "bot phone push notify" },
  { section: "notifications", group: "Notifications", label: "Open links at", anchor: "notifications-link-base", keywords: "address url link phone tunnel" },
  // Providers
  // Each of these exists once per provider, so a hit lands on the provider
  // list (flashed) rather than guessing which provider's field was meant.
  { section: "providers", group: "Providers", label: "Add provider", anchor: "providers", keywords: "new openai google gemini codex cindy kilo opencode custom api compatible acp cli app-server grok antigravity agy droid factory" },
  { section: "providers", group: "Providers", label: "API key", anchor: "providers", keywords: "secret token credentials" },
  { section: "providers", group: "Providers", label: "Base URL", anchor: "providers", keywords: "endpoint host" },
  { section: "providers", group: "Providers", label: "Proxy", anchor: "providers", keywords: "http https socks5 socks5h direct bypass network proxy" },
  { section: "providers", group: "Providers", label: "Organization ID", anchor: "providers", keywords: "kilo org" },
  { section: "providers", group: "Providers", label: "Enabled models", anchor: "providers", keywords: "model id catalog reasoning image input" },
  { section: "providers", group: "Providers", label: "Service tier", anchor: "providers", keywords: "codex acp priority fast flex" },
  { section: "providers", group: "Providers", label: "Billing", anchor: "providers", keywords: "pay per use subscription plan free cost spend charges" },
  { section: "providers", group: "Providers", label: "Price", anchor: "providers", keywords: "model price cost per million tokens price as your price automatic" },
  { section: "providers", group: "Providers", label: "ChatGPT sign-in", anchor: "providers", keywords: "codex oauth login logout account plan usage" },
  { section: "providers", group: "Providers", label: "Cindy sign-in", anchor: "providers", keywords: "cindy oauth sso phone wechat apple google subscription plan balance quota account" },
  { section: "providers", group: "Providers", label: "ACP CLI", anchor: "providers", keywords: "codex app-server grok antigravity agy droid factory command arguments env environment proxy isolated data dir config.toml" },
  { section: "providers", group: "Providers", label: "Quota", anchor: "providers", keywords: "acp codex antigravity agy usage remaining reset limit rate" },

  // Routing
  { section: "routing", group: "Default", label: "Model", anchor: "route-default", keywords: "default llm which model" },
  { section: "routing", group: "Default", label: "Reasoning effort", anchor: "route-default", keywords: "thinking low medium high xhigh" },
  { section: "routing", group: "Default", label: "Fallbacks", anchor: "route-default", keywords: "backup retry secondary model" },
  { section: "routing", group: "Default", label: "Personal agent route", anchor: "route-personal", keywords: "override own per-agent global model reasoning effort fallback" },
  { section: "routing", group: "Default", label: "Voice assistant route", anchor: "route-voiceAssistant", keywords: "override own voice call read-only handoff fast model reasoning effort fallback" },
  { section: "routing", group: "Default", label: "Managers route", anchor: "route-manager", keywords: "override own per-agent thread manager model reasoning effort fallback" },
  { section: "routing", group: "Workers", label: "Workers route", anchor: "route-worker", keywords: "override own per-agent worker coding model reasoning effort fallback" },
  { section: "routing", group: "Dream & Skills", label: "Dream & Skills route", anchor: "route-dream", keywords: "override own dream memory maintenance merge prune brief learned skills review write skill finished work model reasoning effort fallback" },
  { section: "routing", group: "Fast tasks", label: "Fast tasks tier", anchor: "route-fast", keywords: "route override own fast background tier memory extraction extract remember preference knowledge page updates subagent model reasoning effort fallback" },
  { section: "routing", group: "Quick judgements", label: "Decision model", anchor: "route-decision", keywords: "judgement judge decide decisions classifier quick screen manager request stop memory repeat monitor check tool-call review" },
  { section: "routing", group: "Quick judgements", label: "Judgement LLM", anchor: "route-judgementLlm", keywords: "judgement judge llm chat model fallback follow fast quick second look reason manager request stop memory repeat monitor check tool-call review" },
  { section: "routing", group: "Embeddings", label: "Embedding model", anchor: "embedding-model", keywords: "memory recall vector semantic search" },

  // Voice
  // Per-provider voice settings exist once per voice provider, so a hit lands
  // on the Voice providers list (flashed), matching Providers above.
  { section: "voice", group: "Voice providers", label: "Add voice provider", anchor: "voice-providers", keywords: "new openai qwen dashscope aliyun live full duplex service" },
  { section: "voice", group: "Voice providers", label: "Voice", anchor: "voice-providers", keywords: "marin cedar yunshu zhixia xiaoman wanfeng qingyou poxiao maiya wulong xuesong timbre speaker" },
  { section: "voice", group: "Voice providers", label: "Endpoint", anchor: "voice-providers", keywords: "openai azure custom live gateway websocket base url deployment wss qwen region beijing singapore workspace" },
  { section: "voice", group: "Voice providers", label: "Voice model", anchor: "voice-providers", keywords: "gpt-live qwen-audio live audio delegation responses" },
  { section: "voice", group: "Voice providers", label: "Voice API key", anchor: "voice-providers", keywords: "secret token credentials dashscope" },
  { section: "voice", group: "Voice providers", label: "Voice proxy", anchor: "voice-providers", keywords: "http https socks5 socks5h direct bypass network proxy" },
  { section: "voice", group: "Voice providers", label: "Check connection", anchor: "voice-providers", keywords: "test handshake live voice" },
  { section: "voice", group: "Call preferences", label: "Language", anchor: "voice-language", keywords: "locale spoken chinese english" },
  { section: "voice", group: "Call preferences", label: "Max session length", anchor: "voice-max", keywords: "limit minutes" },

  // Skills
  { section: "skills", group: "Skills", label: "Installed skills", keywords: "registry rescan builtin user override" },
  { section: "skills", group: "Skills", label: "Extra skill directories", anchor: "skills-extra-dirs", keywords: "skills extraDirs folder path directory" },

  // Web search
  { section: "web-search", group: "Web search", label: "Search with", anchor: "web-search-use", keywords: "internet web tavily exa searxng backend" },
  { section: "web-search", group: "Web search", label: "Check search", anchor: "web-search-check", keywords: "test" },

  // MCP
  { section: "mcp", group: "MCP", label: "MCP servers", anchor: "mcp-servers", keywords: "mcp model context protocol stdio http streamable tools import mcpServers external server" },

  // Secrets
  { section: "secrets", group: "Secrets", label: "Secrets", keywords: "api key token password credential" }
];

export type SettingsSearchResult = SettingsSearchEntry & { score: number };

/**
 * Rank entries against a query. Word-prefix beats substring, and a hit in the
 * label beats one in the keywords, so typing "port" puts the Port field above
 * everything that merely mentions ports in passing.
 */
export function searchSettings(
  query: string,
  opts: { desktop: boolean; index?: readonly SettingsSearchEntry[] } = { desktop: false }
): SettingsSearchResult[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const index = opts.index ?? SETTINGS_SEARCH_INDEX;

  const results: SettingsSearchResult[] = [];
  for (const entry of index) {
    if (entry.desktopOnly && !opts.desktop) continue;
    const label = entry.label.toLowerCase();
    const haystack = `${label} ${entry.group.toLowerCase()} ${entry.keywords ?? ""}`;

    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      if (label.startsWith(term)) score += 6;
      else if (new RegExp(`\\b${escapeRegExp(term)}`).test(label)) score += 4;
      else if (label.includes(term)) score += 3;
      else if (haystack.includes(term)) score += 1;
      else {
        matchedAll = false;
        break;
      }
    }
    if (matchedAll) results.push({ ...entry, score });
  }

  // Stable within a score: the index order is authored deliberately, so equal
  // matches keep the reading order of the settings themselves.
  return results
    .map((entry, i) => ({ entry, i }))
    .sort((a, b) => b.entry.score - a.entry.score || a.i - b.i)
    .map(({ entry }) => entry);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
