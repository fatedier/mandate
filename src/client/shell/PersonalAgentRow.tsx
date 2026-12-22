import { useEffect } from "react";
import { matchPath, useLocation } from "react-router";
import { ChevronRight, Sparkles } from "lucide-react";
import { Fold } from "@/components/Fold";
import { NavButton } from "@/components/NavButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { collapsedLinkClass, expandedLinkClass } from "@/shell/NavItemRow";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { cn } from "@/lib/utils";
import { useSideChatsStore, isSideChatNew } from "@/store/side-chats";
import { useUIStore } from "@/store/ui";
import { SideChatNavRows } from "./SideChatNavRows";
import { ThreadStateMark } from "./ThreadStateMark";
import { PERSONAL_AGENT_INDICATOR_META, usePersonalAgentIndicator, type PersonalAgentIndicator } from "./personal-agent-indicator";

export function PersonalAgentDot({ indicator, floating = false, id }: { indicator: PersonalAgentIndicator; floating?: boolean; id?: string }) {
  if (!indicator) return null;
  const meta = PERSONAL_AGENT_INDICATOR_META[indicator];
  if (floating) {
    return (
      <span
        id={id}
        data-slot={meta.slot}
        role="img"
        aria-label={meta.label}
        title={meta.label}
        className={cn("absolute top-1.5 right-1.5 size-2 rounded-full", meta.color)}
      />
    );
  }
  // Centered inside an 18px slot matching AttentionBadge so dots and count
  // pills share the same right-rail axis down the sidebar.
  return (
    <span
      id={id}
      data-slot={meta.slot}
      role="img"
      aria-label={meta.label}
      className="ml-auto inline-flex size-[18px] shrink-0 items-center justify-center"
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", meta.color)} />
    </span>
  );
}

/** The personal agent's row, pinned above New thread:
 *  its name, or "Personal agent" with New until named; the needs-you dot while a
 *  question it asked the user is unanswered; a dot while an answer or
 *  something it handed off came back unseen. One row for the sidebar and the
 *  phone's drawer. */
export function PersonalAgentRow({ collapsed = false, current, onNavigate }: {
  collapsed?: boolean;
  current: boolean;
  /** Fires on navigation; the phone's drawer closes itself with it. */
  onNavigate?: () => void;
}) {
  const agent = usePersonalAgentStore((s) => s.agent);
  const named = agent?.named ?? false;
  const label = personalAgentLabel(agent);
  const indicator = usePersonalAgentIndicator();
  if (collapsed) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <NavButton
            to="/agent"
            data-slot="personal-agent"
            aria-label={label}
            aria-current={current ? "page" : undefined}
            onClick={onNavigate}
            className={cn(collapsedLinkClass, current && "active")}
          >
            <Sparkles className="h-4 w-4 text-status-review" />
            <PersonalAgentDot indicator={indicator} floating />
          </NavButton>
        </TooltipTrigger>
        <TooltipContent side="right">{label}</TooltipContent>
      </Tooltip>
    );
  }
  const link = (
    <NavButton
      to="/agent"
      data-slot="personal-agent"
      aria-current={current ? "page" : undefined}
      onClick={onNavigate}
      className={cn(expandedLinkClass, "font-semibold text-foreground", current && "active")}
    >
      <Sparkles className="size-4 shrink-0 text-status-review" />
      <span className="min-w-0 truncate">{label}</span>
      {indicator ? (
        <PersonalAgentDot indicator={indicator} />
      ) : !named ? (
        <span data-slot="personal-agent-new" className="ml-auto shrink-0 rounded-full bg-status-review/10 px-1.5 text-2xs font-semibold text-status-review">New</span>
      ) : null}
    </NavButton>
  );
  return <WithSideChats link={link} current={current} onNavigate={onNavigate} />;
}

/** The side chat a page shows, the last that unfolded the group by being
 *  opened: opened again, or another tab of it, it leaves the user's fold be. */
let unfoldedFor: string | null = null;

/** The agent's row with its side chats under it, once it has one: folded by
 *  default, a toggle at the row's end saying how many, and while folded
 *  whether one works (the working mark) or else has something new (the
 *  agent's own new dot). Opening a side chat's page unfolds them. */
function WithSideChats({ link, current, onNavigate }: { link: React.ReactNode; current: boolean; onNavigate?: () => void }) {
  const chats = useSideChatsStore((s) => s.sideChats) ?? [];
  const open = useUIStore((s) => s.personalSideChatsOpen);
  const setOpen = useUIStore((s) => s.setPersonalSideChatsOpen);
  const { pathname } = useLocation();
  const shownChat = matchPath("/agent/side-chats/:threadId", pathname)?.params.threadId ?? null;
  useEffect(() => {
    if (!shownChat || shownChat === unfoldedFor) return;
    unfoldedFor = shownChat;
    useUIStore.getState().setPersonalSideChatsOpen(true);
  }, [shownChat]);
  if (chats.length === 0) return link;
  const working = chats.some((c) => c.working);
  const fresh = !working && chats.some(isSideChatNew);
  return (
    <div className="flex flex-col">
      <div className={cn("flex min-w-0 items-center rounded-sm", current && "bg-sel")}>
        {/* The link keeps its own height: the box beside the toggle takes the width. */}
        <div className={cn("min-w-0 flex-1", current && "[&_[data-slot=personal-agent]]:bg-transparent")}>{link}</div>
        <button
          type="button"
          data-slot="side-chats-toggle"
          aria-expanded={open}
          aria-label={open ? "Hide side chats" : "Show side chats"}
          onClick={() => setOpen(!open)}
          className="flex h-[30px] shrink-0 items-center gap-1 rounded-sm px-2 text-2xs text-faint transition-colors hover:bg-nav-hover hover:text-foreground pointer-coarse:h-9 pointer-coarse:px-2.5"
        >
          {!open && working && <ThreadStateMark dot="working" compact />}
          {!open && fresh && <span role="img" aria-label="New reply" className="size-1.5 shrink-0 rounded-full bg-status-review" />}
          <span className="tabular-nums">{chats.length}</span>
          <ChevronRight aria-hidden className={cn("size-3 shrink-0 transition-transform", open && "rotate-90")} />
        </button>
      </div>
      <Fold open={open}>
        <SideChatNavRows onNavigate={onNavigate} />
      </Fold>
    </div>
  );
}
