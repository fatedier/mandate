import { resolveQwenLiveWsUrl } from "../../../shared/settings.js";
import type { Config } from "../../config.js";

export function voiceConfigured(voice: Config["voice"]): boolean {
  if (!voice.apiKey.trim()) return false;
  if (!voice.model.trim()) return false;
  if (voice.delegationMode === "responses" && !voice.delegationModel.trim()) return false;
  if (voice.provider === "qwen") {
    return Boolean(
      resolveQwenLiveWsUrl({
        region: voice.region,
        workspaceId: voice.workspaceId,
        baseURL: voice.baseURL
      })
    );
  }
  return true;
}
