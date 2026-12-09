import type { Config } from "../../config.js";

export function voiceConfigured(voice: Config["voice"]): boolean {
  return Boolean(voice.apiKey);
}
