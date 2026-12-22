export const SETTINGS_SECTION_IDS = [
  "general",
  "notifications",
  "providers",
  "routing",
  "voice",
  "skills",
  "web-search",
  "mcp",
  "secrets"
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTION_IDS)[number];

type SettingsNavItem = {
  id: SettingsSectionId;
  label: string;
  subtitle: string;
};

type SettingsNavGroup = {
  label: string;
  items: ReadonlyArray<SettingsNavItem>;
};

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    label: "Workspace",
    items: [
      { id: "general", label: "General", subtitle: "Personal agent, appearance, agents, background tasks, and storage" },
      { id: "notifications", label: "Notifications", subtitle: "Device alerts, push channels, and link base URL" }
    ]
  },
  {
    label: "Models",
    items: [
      { id: "providers", label: "Providers", subtitle: "API keys, subscriptions, and model catalogs" },
      { id: "routing", label: "Routing", subtitle: "Default chains, per-agent overrides, quick judgements, and embeddings" }
    ]
  },
  {
    label: "Assistants",
    items: [
      { id: "voice", label: "Voice", subtitle: "Realtime voice providers and call preferences" },
      { id: "skills", label: "Skills", subtitle: "Installed skill registry and extra directories" },
      { id: "web-search", label: "Web search", subtitle: "Search backend configuration and live check" },
      { id: "mcp", label: "MCP", subtitle: "External stdio and Streamable HTTP tool servers" },
      { id: "secrets", label: "Secrets", subtitle: "File-backed keys and tokens for agent commands" }
    ]
  }
];

export function settingsNavItem(id: SettingsSectionId): SettingsNavItem {
  for (const group of SETTINGS_NAV_GROUPS) {
    for (const item of group.items) {
      if (item.id === id) return item;
    }
  }
  return SETTINGS_NAV_GROUPS[0]!.items[0]!;
}

export function sectionFromParam(value: string | null): SettingsSectionId {
  return (SETTINGS_SECTION_IDS as readonly string[]).includes(value ?? "")
    ? (value as SettingsSectionId)
    : "general";
}

export function paramForSection(id: SettingsSectionId): string | null {
  return id === "general" ? null : id;
}
