import { usePersonalAgentStore } from "@/store/personal-agent";
import { useVoiceStore } from "@/store/voice";

export type PersonalAgentIndicator = "voice" | "question" | "held" | "unread" | null;

export const PERSONAL_AGENT_INDICATOR_META: Record<Exclude<PersonalAgentIndicator, null>, { slot: string; label: string; color: string }> = {
  voice: { slot: "personal-agent-voice", label: "Voice on", color: "bg-live" },
  question: { slot: "personal-agent-question", label: "Needs your answer", color: "bg-status-input" },
  held: { slot: "personal-agent-held", label: "Needs you", color: "bg-status-input" },
  unread: { slot: "personal-agent-unread", label: "New reply", color: "bg-status-review" }
};

/** Status dot for the personal agent's main conversation: live voice outranks
 *  unanswered questions/secret requests and held-back tool calls, which outrank
 *  an unseen reply. Shared by the desktop/drawer row and the phone's menu button. */
export function usePersonalAgentIndicator(): PersonalAgentIndicator {
  const agent = usePersonalAgentStore((s) => s.agent);
  const voiceLive = useVoiceStore((s) => s.voiceMode && s.connectionState !== "moved");
  if (voiceLive) return "voice";
  if ((agent?.questions.length ?? 0) > 0 || (agent?.secretRequests ?? 0) > 0) return "question";
  if (agent?.heldBack) return "held";
  if (agent?.named && agent.unread) return "unread";
  return null;
}
