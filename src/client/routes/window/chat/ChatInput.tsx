import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ArrowLeft, ArrowUp, Clock3, Mic, ImagePlus, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { cn } from "@/lib/utils";
import { useVoiceStore } from "@/store/voice";
import { useUIStore } from "@/store/ui";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useEnterToSend } from "@/hooks/useEnterToSend";
import { useAnsweringAbove } from "./useAnsweringAbove";
import type { AgentChatScope, PendingMessage } from "@/store/agent-chat";
import type { AgentMessageAttachment } from "@shared/agent-message-types";
import type { AgentCommandDto, AgentCommandState } from "@shared/api-contracts";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { CommandList } from "./CommandList";
import { ComposerList } from "./ComposerList";
import { LastShown } from "@/components/Shown";
import { composerOptionId } from "./composer-option-id";
import { mentionQueryAt } from "./mention-draft";
import { useMentionMenu, type MentionSkillScope } from "./mention-sources";
import { registerComposerFocus, useComposerMentionRequests } from "./composer-mention-request";
import type { Mention } from "@shared/mentions";
import type { PageQuote } from "@shared/page-quotes";
import { usePageQuotes, usePageQuotesOf } from "@/store/page-quotes";
import { picksInText, shiftPicks } from "./mention-picks";
import { commandMatches, commandOfDraft, commandOptionId } from "./command-draft";
import { MAX_IMAGE_ATTACHMENTS, readImageAttachment } from "./attachments";
import { AttachmentThumbnails, QueuedMessageLine, QuoteChips } from "./ChatInputParts";
import { scopeKey } from "@/store/agent-chat-utils";
import { errorText } from "@shared/error-text";
import { CHAT_COLUMN_MAX_PX, CHAT_GUTTER_CLASS } from "./chat-column";
import { INPUT_MAX_LINES, INPUT_MIN_HEIGHT_PX, forgetDraft, useAutoFitTextarea, useConversationDraft } from "./composer-hooks";

interface ChatInputProps {
  /** Current chat scope: picks the placeholder. */
  scope?: AgentChatScope;
  /** A send that can fail returns its promise: the draft stays, and nothing
   *  more sends, until it lands (Home's new thread keeps its text if the
   *  thread could not be started). */
  onSend: (content: string, attachments?: AgentMessageAttachment[], mentions?: Mention[], pageQuotes?: PageQuote[]) => unknown;
  onCancel?: () => void;
  busyHint?: boolean;
  queuedMessages?: PendingMessage[];
  onDeleteQueuedMessage?: (localId: string) => void;
  /** "inline": the composer alone, in a page that lays it out itself (Home);
   *  "dock" (default): docked under a transcript, on its column. */
  layout?: "dock" | "inline";
  /** Overrides the scope's placeholder. */
  placeholder?: string;
  /** The send button's name (default "Send message"). */
  sendLabel?: string;
  textareaId?: string;
  autoFocus?: boolean;
  /** Each new value puts the cursor in the composer (autoFocus only works on mount). */
  focusKey?: string;
  /** The commands this conversation's server offers. Absent: every draft is a
   *  message (Home's composer, or a list that has not arrived). */
  commands?: readonly AgentCommandDto[];
  /** What the conversation is doing: which commands the list greys. */
  commandState?: AgentCommandState;
  /** A draft whose first word is one of `commands`: handed over whole, with
   *  its attachment count, instead of onSend. Resolves true when it was taken
   *  (the draft clears); false is a refusal and the draft stays. */
  onCommand?: (text: string, attachments: number) => Promise<boolean>;
  /** Every keystroke and every send: what a line above the composer goes at. */
  onDraftInput?: () => void;
  /** What stands over the composer on its column, under a transcript (the
   *  questions that wait for an answer). Memoised by the caller: a new node
   *  draws the composer again. */
  above?: ReactNode;
  /** Typing @ picks a skill, task, thread, or canvas to mention (a worker's
   *  composer sets `skillsOnly: true`). Memoised by the caller. */
  mentions?: {
    excludeId: string | null;
    agent?: boolean;
    skillScope?: MentionSkillScope;
    projectId?: string | null;
    skillsOnly?: boolean;
  };
  /** What the toolbar holds after its own buttons (the thread's model).
   *  Memoised by the caller. */
  tools?: ReactNode;
  /** False: words only (a task's comment box): no image button, and a
   *  pasted image is not taken. */
  images?: boolean;
  /** Where the draft is kept while the box is gone (a task's comment box,
   *  by its task); absent, the scope's. */
  draftKey?: string;
  /** Each new key starts the draft with this mention picked ("Ask <name>"
   *  in a task's menu), unless it starts so already, and puts the cursor in. */
  prefill?: { key: number; mention: Mention };
  /** Set while the composer is drawn: writes a mention at its caret (a chip's
   *  Mention, composer-mention.tsx). */
  insertRef?: RefObject<((mention: Mention) => void) | null>;
  /** Set while the composer is drawn: fills the composer text and focuses it
   *  without sending (empty-chat starter chips). */
  fillDraftRef?: RefObject<((text: string) => void) | null>;
  /** Externally disables editing, attachments, and sending (e.g. while an
   *  in-flight thread creation survives a modal close/reopen). */
  disabled?: boolean;
  /** Follow the user's `Chat font size` preference (default true for chat
   *  composers; false for task comment boxes whose prose stays fixed). */
  scaleWithChatFont?: boolean;
}

export const ChatInput = memo(function ChatInput({
  scope, onSend, onCancel, busyHint, queuedMessages = [], onDeleteQueuedMessage,
  layout = "dock", placeholder: placeholderOverride, sendLabel = "Send message", textareaId, autoFocus, focusKey,
  commands, commandState, onCommand, onDraftInput, above, mentions: mentionTarget, tools, images = true, prefill, draftKey: ownDraftKey, insertRef, fillDraftRef, disabled = false, scaleWithChatFont = true
}: ChatInputProps) {
  const draftKey = ownDraftKey ?? (scope ? scopeKey(scope) : null);
  const { value, setValue, attachments, setAttachments, mentions: picks, setMentions: setPicks } = useConversationDraft(draftKey);
  // The page's items quoted here (the personal agent's page puts them in).
  const pageQuotes = usePageQuotesOf(draftKey);
  const [attachmentError, setAttachmentError] = useState("");
  const taRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const startVoice = useVoiceStore((s) => s.startVoice);
  // Voice is the personal agent's: its composer carries the mic, once set up.
  const voiceConfigured = usePersonalAgentStore((s) => s.agent?.voiceConfigured ?? false);
  const showMic = scope?.type === "personal" && voiceConfigured;
  const isMobile = useIsMobile();
  // A field above the composer being typed in: on a touch screen the
  // composer steps aside for it (globals.css).
  const aboveRef = useRef<HTMLDivElement>(null);
  const answering = useAnsweringAbove(aboveRef, Boolean(above));
  const hasQueued = queuedMessages.length > 0;
  const placeholder = placeholderOverride ?? composerPlaceholder(scope);
  const [sending, setSending] = useState(false);
  // Images still being read: they belong to the message, so it waits for
  // them (Home's send clears its draft when it lands, a late image with it).
  const [reads, setReads] = useState(0);
  // The command list: open for the text that was just typed here, while that
  // is "/" and the start of some command's name. So Esc shuts it until the
  // next keystroke, and a draft the box comes back with, or another
  // conversation's, opens nothing by itself.
  const listId = useId();
  const composerRef = useRef<HTMLDivElement>(null);
  const [pick, setPick] = useState(0);
  const [listFor, setListFor] = useState<string | null>(null);
  const [listKey, setListKey] = useState(draftKey);
  // The @ list: open, as the command list is, for the text just typed here,
  // while the caret is in an @ and some item or category matches.
  const [mentionFor, setMentionFor] = useState<string | null>(null);
  const [mentionPick, setMentionPick] = useState(0);
  // Active Level-2 category submenu (bound to the `@` start offset it opened from),
  // or null at Level 1.
  const [submenu, setSubmenu] = useState<{ kind: string; start: number } | null>(null);
  // An input method composing, and where its letters begin: they may hold
  // its spaces; what was typed before them may not.
  const [composingFrom, setComposingFrom] = useState<number | null>(null);
  const [caret, setCaret] = useState(0);
  if (listKey !== draftKey) {
    setListKey(draftKey);
    setListFor(null);
    setMentionFor(null);
    setSubmenu(null);
  }
  // A command on its way to the server. The box stays live meanwhile
  // (disabling it would drop the cursor), but nothing else is sent.
  const [commandPending, setCommandPending] = useState(false);
  const matches = commands && onCommand && value === listFor ? commandMatches(value, commands) : [];
  const pickedIndex = Math.min(pick, matches.length - 1);
  const picked = matches[pickedIndex];
  const mentionAt = mentionTarget && value === mentionFor ? mentionQueryAt(value, caret, composingFrom) : null;
  if (submenu !== null && (!mentionAt || mentionAt.start !== submenu.start)) {
    setSubmenu(null);
  }
  const effectiveActiveCategory = mentionAt && submenu?.start === mentionAt.start ? submenu.kind : null;
  const mentionContext = useMemo(() => ({
    agent: mentionTarget?.agent === true,
    ...(mentionTarget?.skillScope ? { skillScope: mentionTarget.skillScope } : {}),
    ...(mentionTarget?.projectId !== undefined ? { projectId: mentionTarget.projectId } : {}),
    ...(mentionTarget?.skillsOnly ? { skillsOnly: true } : {})
  }), [mentionTarget?.agent, mentionTarget?.skillScope, mentionTarget?.projectId, mentionTarget?.skillsOnly]);
  const mentionMenu = useMentionMenu(mentionAt?.query ?? null, mentionTarget?.excludeId ?? null, mentionContext, effectiveActiveCategory);
  const mentionItems = mentionMenu.groups.flatMap((group) => group.items);
  // The command list comes first: a draft starting "/" shows commands.
  // In Level 2 (`inSubmenu`), keep the popover open even with 0 matches so the
  // user can see the empty state, edit their filter, or step back to Level 1.
  const showMentions = !picked && (mentionItems.length > 0 || (mentionMenu.inSubmenu && Boolean(mentionAt)));
  const mentionIndex = mentionItems.length > 0 ? Math.min(mentionPick, mentionItems.length - 1) : -1;
  const pickedMentionItem = showMentions && mentionIndex >= 0 ? mentionItems[mentionIndex] : undefined;
  const listOpen = Boolean(picked) || showMentions;
  // Where the caret goes once a pick has rewritten the text: each pick asks
  // once, applied after its render (a pick may leave the text as it was).
  const [caretRequest, setCaretRequest] = useState<{ at: number } | null>(null);
  useLayoutEffect(() => {
    if (caretRequest) taRef.current?.setSelectionRange(caretRequest.at, caretRequest.at);
  }, [caretRequest]);
  // What the box holds now, for a command's answer that comes back later.
  const valueNow = useRef(value);
  useLayoutEffect(() => { valueNow.current = value; }, [value]);
  /** Drills into a Level-2 category submenu; when triggered from a category
   *  keyword shortcut (e.g. `@sk`), clears the category text after `@` so the
   *  submenu starts unfiltered. */
  const enterCategory = (kind: string, clearQuery: boolean) => {
    if (!mentionAt) return;
    if (clearQuery && mentionAt.query.length > 0) {
      const before = value.slice(0, mentionAt.start + 1);
      const after = value.slice(caret);
      const next = before + after;
      setValue(next);
      setMentionFor(next);
      setPicks((current) => shiftPicks(current, value, next, before.length));
      setCaret(before.length);
      setCaretRequest({ at: before.length });
    }
    setSubmenu({ kind, start: mentionAt.start });
    setMentionPick(0);
    taRef.current?.focus();
  };
  const leaveCategory = () => {
    setSubmenu(null);
    setMentionPick(0);
    taRef.current?.focus();
  };
  /** Writes the picked item's "@<title>" in place of the query, one space
   *  after it (none added before whitespace), the caret past that space. */
  const pickMention = (mention: Mention) => {
    if (!mentionAt) return;
    const before = value.slice(0, mentionAt.start);
    const after = value.slice(caret);
    const written = `${before}@${mention.label}${/^\s/.test(after) ? "" : " "}`;
    const at = written.length + (/^\s/.test(after) ? 1 : 0);
    const next = written + after;
    const queryStart = mentionAt.start;
    const queryEnd = caret;
    setValue(next);
    // The query's words, and any pick they were part of, give way to the
    // pick; the rest move with the text. What the pick wrote ends at
    // `written` (a title can repeat the words after it).
    setPicks((current) => [
      ...shiftPicks(current.filter((p) => !(p.start < queryEnd && p.start + 1 + p.mention.label.length > queryStart)), value, next, written.length),
      { mention, start: before.length }
    ]);
    setMentionFor(null);
    setSubmenu(null);
    setMentionPick(0);
    setCaret(at);
    setCaretRequest({ at });
    taRef.current?.focus();
  };
  const selectMentionItem = (key: string) => {
    const item = mentionItems.find((entry) => entry.key === key);
    if (!item) return;
    if (item.type === "category") enterCategory(item.kind, item.clearQuery);
    else pickMention(item.mention);
  };
  /** Writes `@<label>` where the caret was left (at the end of a box never
   *  clicked in, where the browser keeps it), a space before it unless at
   *  the start or after whitespace and one after it unless whitespace
   *  follows; the words around it stay, and the cursor goes past it. */
  const writeMention = (mention: Mention, at: number) => {
    const before = value.slice(0, at);
    const after = value.slice(at);
    const lead = before === "" || /\s$/.test(before) ? "" : " ";
    const written = `${before}${lead}@${mention.label}${/^\s/.test(after) ? "" : " "}`;
    const caretAt = written.length + (/^\s/.test(after) ? 1 : 0);
    const next = written + after;
    setValue(next);
    // A pick whose words the caret was inside is broken by them and goes.
    setPicks((current) => [...shiftPicks(current, value, next, written.length), { mention, start: before.length + lead.length }]);
    setMentionFor(null);
    setSubmenu(null);
    setCaret(caretAt);
    setCaretRequest({ at: caretAt });
  };
  const insertMention = (mention: Mention) => {
    const ta = taRef.current;
    writeMention(mention, Math.min(ta?.selectionEnd ?? value.length, value.length));
    ta?.focus();
  };
  useLayoutEffect(() => {
    if (!insertRef) return;
    insertRef.current = insertMention;
    return () => { insertRef.current = null; };
  });
  useLayoutEffect(() => {
    if (!fillDraftRef) return;
    fillDraftRef.current = (text: string) => {
      setValue(text);
      setPicks([]);
      setListFor(null);
      setMentionFor(null);
      setSubmenu(null);
      setCaret(text.length);
      setCaretRequest({ at: text.length });
      onDraftInput?.();
      taRef.current?.focus();
    };
    return () => { fillDraftRef.current = null; };
  });
  useEffect(() => {
    if (!draftKey) return;
    return registerComposerFocus(draftKey, () => taRef.current?.focus());
  }, [draftKey]);
  const requestedMention = useComposerMentionRequests((s) => draftKey ? s.byDraft[draftKey] : undefined);
  // Like a prefill: the draft changes during the guarded render, then the
  // effect focuses the box and consumes exactly that request. No effect has
  // to set the draft synchronously, and a remount cannot insert it twice.
  const [requestSeen, setRequestSeen] = useState(0);
  if (requestedMention && requestedMention.id !== requestSeen) {
    setRequestSeen(requestedMention.id);
    writeMention(requestedMention.mention, Math.min(caret, value.length));
  }
  useLayoutEffect(() => {
    if (!draftKey || !requestedMention || requestedMention.id !== requestSeen) return;
    useComposerMentionRequests.getState().consume(draftKey, requestedMention.id);
    // A dropdown returns focus to its trigger as it closes. Focus on the next
    // frame, after that restoration; an unmounted box simply has no ref then.
    requestAnimationFrame(() => taRef.current?.focus());
  });
  /** Puts a command in the box. It runs when it is sent, not here. */
  const fill = (name: string) => {
    setValue(name);
    setListFor(null);
    setPick(0);
    taRef.current?.focus();
  };

  // A prefill asked for: the draft starts with its mention, picked. One
  // there when the box first draws counts too: a task opened from a card's
  // Ask starts so.
  const [prefillSeen, setPrefillSeen] = useState(0);
  if (prefill && prefill.key !== prefillSeen) {
    setPrefillSeen(prefill.key);
    const words = `@${prefill.mention.label} `;
    if (!value.startsWith(words)) {
      setValue(words + value);
      setPicks((current) => [{ mention: prefill.mention, start: 0 }, ...current.map((p) => ({ ...p, start: p.start + words.length }))]);
    } else {
      // Written already, perhaps by hand: those words become the mention.
      setPicks((current) => [{ mention: prefill.mention, start: 0 }, ...current.filter((p) => p.start !== 0)]);
    }
    setCaretRequest({ at: words.length });
  }
  useEffect(() => {
    if (prefill?.key) taRef.current?.focus();
  }, [prefill?.key]);

  const chatFontSize = useUIStore((s) => s.chatFontSize);
  useAutoFitTextarea(taRef, value, { resizeKey: scaleWithChatFont ? chatFontSize : undefined });
  useEffect(() => {
    if (focusKey) taRef.current?.focus();
  }, [focusKey]);
  // A quote just picked: the words about it are written here next.
  const quotesSeen = useRef(pageQuotes.length);
  useEffect(() => {
    if (pageQuotes.length > quotesSeen.current) taRef.current?.focus();
    quotesSeen.current = pageQuotes.length;
  }, [pageQuotes.length]);

  const hasDraft = value.trim().length > 0 || attachments.length > 0 || pageQuotes.length > 0;
  const busy = sending || disabled;
  const canSend = !busy && !commandPending && reads === 0 && hasDraft;
  const canCancel = Boolean(busyHint && onCancel && (busy || !hasDraft));
  const showVoiceAction = showMic && !canCancel && !hasDraft && !busy;

  const submit = () => {
    // Enter reaches here without the button: it sends only what Send would.
    if (!canSend) return;
    const trimmed = value.trim();
    const sent = value;
    const quoted = pageQuotes;
    const clear = () => {
      setValue("");
      setAttachments([]);
      setPicks([]);
      setAttachmentError("");
      // Sent while the composer was hidden: its kept draft goes too.
      if (draftKey) forgetDraft(draftKey, sent);
      // The quotes it sent; one picked meanwhile stays.
      if (draftKey && quoted.length > 0) usePageQuotes.getState().sent(draftKey, quoted);
    };
    onDraftInput?.();
    if (commands && onCommand && commandOfDraft(trimmed, commands)) {
      // A command is not a message: the server runs it or refuses it, and a
      // refusal leaves the draft. Taken, its text goes, unless something else
      // was typed meanwhile (it had no images: a command with any is refused).
      const draft = value;
      // Sent: the list has done its part. What the command answers is said
      // on the line above the box, where an open list would lie over it.
      setListFor(null);
      setCommandPending(true);
      onCommand(trimmed, attachments.length)
        .then((taken) => {
          // Taken with the box as it was sent: it empties, and what it named goes with it.
          if (taken && valueNow.current === draft) {
            setValue("");
            setPicks([]);
          }
        }, () => {})
        .finally(() => setCommandPending(false));
      return;
    }
    // Where each pick stands in the box as it is, before the trim.
    const result = onSend(trimmed, attachments, mentionTarget ? picksInText(value, picks) : undefined, quoted.length > 0 ? [...quoted] : undefined);
    if (!(result instanceof Promise)) return clear();
    setSending(true);
    result.then(clear, () => {}).finally(() => setSending(false));
  };

  const { enterSends, isComposing, textareaProps: enterProps } = useEnterToSend(submit);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (showMentions && !isComposing(e.nativeEvent)) {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && mentionItems.length > 0) {
        e.preventDefault();
        setMentionPick((mentionIndex + (e.key === "ArrowDown" ? 1 : mentionItems.length - 1)) % mentionItems.length);
        return;
      }
      if (pickedMentionItem && ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey))) {
        e.preventDefault();
        selectMentionItem(pickedMentionItem.key);
        return;
      }
      if (!pickedMentionItem && mentionMenu.inSubmenu && e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        return;
      }
      if (
        e.key === "ArrowRight" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        pickedMentionItem?.type === "category" &&
        mentionAt &&
        e.currentTarget.selectionStart === e.currentTarget.selectionEnd &&
        (caret >= value.length || /\s/.test(value[caret]!))
      ) {
        e.preventDefault();
        enterCategory(pickedMentionItem.kind, pickedMentionItem.clearQuery);
        return;
      }
      if (
        e.key === "ArrowLeft" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        mentionMenu.inSubmenu &&
        mentionAt?.query === "" &&
        e.currentTarget.selectionStart === e.currentTarget.selectionEnd
      ) {
        e.preventDefault();
        leaveCategory();
        return;
      }
      if (
        e.key === "Backspace" &&
        !e.shiftKey &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        mentionMenu.inSubmenu &&
        mentionAt?.query === "" &&
        e.currentTarget.selectionStart === e.currentTarget.selectionEnd
      ) {
        e.preventDefault();
        leaveCategory();
        return;
      }
    }
    if (picked && !isComposing(e.nativeEvent)) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPick((pickedIndex + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (e.key === "Tab" && !e.shiftKey) {
        e.preventDefault();
        fill(picked.name);
        return;
      }
      // Enter sends what is in the box. A part of a command is completed
      // first, so "/c" Enter never runs anything: a compaction cannot be
      // undone and asks no confirmation.
      if (e.key === "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && value !== picked.name) {
        e.preventDefault();
        fill(picked.name);
        return;
      }
    }
    enterProps.onKeyDown(e);
  };

  const addFiles = async (files: File[]) => {
    // A message already on its way has its images; one added now would be
    // cleared with the draft when it lands, never sent.
    if (busy) return;
    setAttachmentError("");
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    if (imageFiles.length === 0) return;
    if (attachments.length + imageFiles.length > MAX_IMAGE_ATTACHMENTS) {
      setAttachmentError(`Attach up to ${MAX_IMAGE_ATTACHMENTS} images.`);
      return;
    }
    setReads((count) => count + 1);
    try {
      const next = await Promise.all(imageFiles.map(readImageAttachment));
      setAttachments((current) => [...current, ...next]);
    } catch (err) {
      setAttachmentError(errorText(err));
    } finally {
      setReads((count) => count - 1);
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!images) return;
    const files = Array.from(e.clipboardData.files).filter((file) => file.type.startsWith("image/"));
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(files);
  };

  const body = (
    <>
      {hasQueued && (
        <div className="rounded-lg border border-border-soft bg-composer-bg px-2.5 py-2">
          <div className="flex items-center gap-1.5 label-micro text-chrome">
            <Clock3 className="h-3 w-3" />
            <span>Queued</span>
            <span className="text-muted-foreground/70">{queuedMessages.length}</span>
          </div>
          {/* On a touch screen each line is 44px with a 44px remove at its
              end, and the list still shows three before it scrolls. */}
          <div className="mt-1.5 flex max-h-24 flex-col gap-1 overflow-y-auto pointer-coarse:max-h-36">
            {queuedMessages.map((message) => (
              <QueuedMessageLine
                key={message.localId}
                message={message}
                // Taken back only once the server has it (a hand-off waits here
                // while its request is still on its way).
                onDelete={message.status === "queued" && message.cancellable !== false ? onDeleteQueuedMessage : undefined}
              />
            ))}
          </div>
        </div>
      )}
      {attachments.length > 0 && (
        <AttachmentThumbnails
          attachments={attachments}
          disabled={busy}
          onRemove={(id) => { if (!busy) setAttachments((current) => current.filter((item) => item.id !== id)); }}
        />
      )}
      {draftKey && pageQuotes.length > 0 && (
        <QuoteChips quotes={pageQuotes} onRemove={(quote) => usePageQuotes.getState().remove(draftKey, quote)} />
      )}
      {attachmentError && (
        <div className="px-1 text-2xs text-destructive">{attachmentError}</div>
      )}
      <Popover open={listOpen} onOpenChange={(open) => { if (!open) { setListFor(null); setMentionFor(null); setSubmenu(null); } }}>
        <PopoverAnchor asChild>
          <div
            ref={composerRef}
            data-slot="composer"
            className="group/composer @container flex flex-col rounded-xl border border-border-popover bg-composer-bg px-4 pt-3 pb-2.5 shadow-composer transition-[border-color,box-shadow] duration-150 focus-within:border-border-focus focus-within:shadow-composer-focus"
          >
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              multiple
              className="hidden"
              onChange={(e) => {
                const files = Array.from(e.currentTarget.files ?? []);
                e.currentTarget.value = "";
                void addFiles(files);
              }}
            />
            <textarea
              ref={taRef}
              id={textareaId}
              autoFocus={autoFocus}
              disabled={busy}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              // Every keystroke, one that leaves the text as it was among them
              // (a selection typed over): onChange is not told of those.
              onInput={(e) => {
                const typed = e.currentTarget.value;
                setListFor(typed);
                setPick(0);
                setMentionFor(typed);
                setMentionPick(0);
                setCaret(e.currentTarget.selectionStart);
                // A pick whose words this edit touched goes; the rest move
                // with the text. What the edit wrote ends where the caret landed.
                const wroteTo = e.currentTarget.selectionEnd;
                setPicks((current) => shiftPicks(current, value, typed, wroteTo));
                onDraftInput?.();
              }}
              // The caret moved without typing: the @ it is in decides the list.
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
              {...enterProps}
              onCompositionStart={(e) => { enterProps.onCompositionStart(); setComposingFrom(e.currentTarget.selectionStart); }}
              onCompositionEnd={() => { enterProps.onCompositionEnd(); setComposingFrom(null); }}
              onKeyDown={onKeyDown}
              aria-autocomplete={commands || mentionTarget ? "list" : undefined}
              aria-controls={picked || showMentions ? listId : undefined}
              aria-activedescendant={picked
                ? commandOptionId(listId, picked.name)
                : pickedMentionItem ? composerOptionId(listId, pickedMentionItem.key) : undefined}
              onPaste={onPaste}
              rows={1}
              placeholder={placeholder}
              {...DISABLE_TEXT_ASSIST_PROPS}
              data-chat-prose={scaleWithChatFont ? "text" : undefined}
              className="w-full resize-none bg-transparent border-0 outline-none text-sm leading-[1.6] placeholder:text-faint py-0.5 overflow-y-hidden"
              style={{
                minHeight: INPUT_MIN_HEIGHT_PX,
                maxHeight: `calc(${INPUT_MAX_LINES}lh + 0.25rem)`
              }}
            />
            <div data-slot="composer-toolbar" className="mt-2 flex min-w-0 items-center gap-1 pointer-coarse:gap-2.5">
              {images && (
                <div data-slot="composer-icon-actions" className="flex shrink-0 items-center gap-0.5 pointer-coarse:gap-4">
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => fileRef.current?.click()}
                    disabled={busy}
                    aria-label="Attach image"
                    title="Attach image"
                    className="shrink-0 text-chrome hover:text-foreground"
                  >
                    <ImagePlus className="h-4 w-4" />
                  </Button>
                </div>
              )}
              {tools}
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {enterSends && (
                  <span
                    data-slot="composer-enter-hint"
                    className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-2xs text-faint opacity-75 transition-opacity group-focus-within/composer:opacity-100 @max-[24rem]:hidden"
                  >
                    <kbd className="inline-flex h-[18px] items-center justify-center rounded-[5px] border border-border-soft bg-nav-hover px-1 font-sans text-[11px] leading-none text-muted-foreground">
                      ⏎
                    </kbd>{" "}
                    <span>to send</span>
                  </span>
                )}
                {canCancel ? (
                  <button
                    type="button"
                    onClick={onCancel}
                    aria-label="Stop agent"
                    title="Stop agent"
                    className="hit relative flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-sel text-foreground/85 transition-colors hover:bg-foreground/15 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <Square className="size-2.5" fill="currentColor" />
                  </button>
                ) : showVoiceAction ? (
                  <button
                    type="button"
                    onClick={() => startVoice()}
                    aria-label="Start voice"
                    title="Start voice"
                    className="hit relative flex size-7 shrink-0 items-center justify-center rounded-full border border-border-soft bg-sel text-foreground/85 transition-colors hover:border-border hover:bg-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <Mic className="h-3.5 w-3.5" />
                  </button>
                ) : (
                  <Button
                    variant="default"
                    size="icon-xs"
                    disabled={!canSend}
                    onClick={submit}
                    aria-label={sendLabel}
                    title={sendLabel}
                    // Nothing to send: the neutral fill at full strength —
                    // the accent at half strength read as nearly pressable.
                    className={cn(
                      "size-7 shrink-0 rounded-full",
                      !canSend && "border border-border-soft bg-sel text-faint disabled:opacity-100"
                    )}
                  >
                    <ArrowUp className="size-4" strokeWidth={2.2} />
                  </Button>
                )}
              </div>
            </div>
          </div>
        </PopoverAnchor>
        {/* Shut, it fades out as it was (its rows held, out of the
            pointer's way: !, over the inline pointer-events Radix sets in a
            modal sheet) while Radix plays its exit. */}
        <LastShown shown={listOpen}>
          {(picked || showMentions) && (
            <PopoverContent
              side="top"
              // The commands, or what an @ can name: one list at a time.
              data-slot={picked ? "command-list" : "mention-list"}
              // As wide as the composer it belongs to.
              className="w-(--radix-popover-trigger-width) data-[state=closed]:pointer-events-none!"
              // The cursor stays in the textarea: the list is read from there.
              onOpenAutoFocus={(event) => event.preventDefault()}
              onCloseAutoFocus={(event) => event.preventDefault()}
              // Esc is the popover's: it shuts the list from wherever the focus
              // is. One that drops an IME candidate is the IME's (Safari sends it
              // as Escape): the list stays.
              onEscapeKeyDown={(event) => { if (isComposing(event)) event.preventDefault(); }}
              // The composer is the list's own anchor, not "outside" it.
              onInteractOutside={(event) => { if (composerRef.current?.contains(event.target as Node)) event.preventDefault(); }}
            >
              {picked
                ? <CommandList id={listId} commands={matches} picked={pickedIndex} state={commandState ?? "idle"} onPick={fill} />
                : (
                  <ComposerList
                    id={listId}
                    label="Mentions"
                    picked={mentionIndex}
                    rowClassName="items-center gap-2.5"
                    onPick={selectMentionItem}
                    header={
                      mentionMenu.inSubmenu ? (
                        <div data-slot="mention-submenu-header" className="mb-1 flex items-center justify-between gap-2 border-b border-border-soft px-2 pb-1.5">
                          <button
                            type="button"
                            data-slot="mention-back"
                            onMouseDown={(event) => { event.preventDefault(); leaveCategory(); }}
                            className="inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-sel"
                          >
                            <ArrowLeft aria-hidden className="size-3.5 text-chrome" />
                            <span>{mentionMenu.categoryHeading}</span>
                          </button>
                          <span className="truncate text-2xs text-faint">
                            {mentionAt?.query ? `Filtering "${mentionAt.query}"` : "Type to filter"}
                          </span>
                        </div>
                      ) : mentionMenu.isSingleCategoryScope ? (
                        <div data-slot="mention-submenu-header" className="mb-1 flex items-center justify-between gap-2 border-b border-border-soft px-2.5 pb-1.5 text-2xs text-faint">
                          <span className="font-medium text-muted-foreground">{mentionMenu.categoryHeading || "Skills"}</span>
                          <span className="tabular-nums">{mentionMenu.categoryCount}</span>
                        </div>
                      ) : undefined
                    }
                    empty={
                      mentionMenu.inSubmenu ? (
                        <div data-slot="mention-empty" className="px-2.5 py-4 text-center text-xs text-faint">
                          No matching {mentionMenu.categoryHeading.toLowerCase()}
                        </div>
                      ) : undefined
                    }
                    footer={
                      <div data-slot="mention-footer" className="mt-1 flex items-center justify-between gap-2 border-t border-border-soft px-2.5 pt-1.5 text-[11px] text-faint pointer-coarse:hidden">
                        <span>
                          {mentionMenu.inSubmenu
                            ? "↑↓ select · ⏎ insert · ← back · Esc close"
                            : "↑↓ select · ⏎ open · Esc close"}
                        </span>
                        {mentionMenu.inSubmenu ? (
                          <span className="tabular-nums">{mentionMenu.categoryCount}</span>
                        ) : mentionAt?.query ? (
                          <span className="truncate">Searching &ldquo;{mentionAt.query}&rdquo;</span>
                        ) : (
                          <span>Type to search all</span>
                        )}
                      </div>
                    }
                    groups={mentionMenu.groups.map((group) => ({
                      ...(group.heading ? { heading: group.heading } : {}),
                      options: group.items.map((item) => ({
                        key: item.key,
                        content: item.content,
                        ...(item.attributes ? { attributes: item.attributes } : {})
                      })),
                      ...(group.footer ? { footer: group.footer } : {})
                    }))}
                  />
                )}
            </PopoverContent>
          )}
        </LastShown>
      </Popover>
    </>
  );
  // Home lays the composer out itself; under a transcript it docks on the
  // transcript's column.
  if (layout === "inline") return <div className="flex flex-col gap-1.5">{body}</div>;

  return (
    // The transcript above keeps a scrollbar gutter whether or not it
    // scrolls (zero with overlay scrollbars), and centres its column in what
    // is left. This box reserves the same gutter (same scrollbar width) so
    // the composer centres on the same line and the edges meet (chat-column.ts).
    // It hides overflow, so it must not shrink below the composer: the
    // transcript gives up the height instead, as it did before the box.
    // With something above the composer the box may shrink, and only that
    // gives: on a short screen a tall question scrolls in what is left
    // rather than push the composer off it.
    <div data-slot="composer-box" data-answering={answering || undefined} className={cn("overflow-hidden bg-background [scrollbar-gutter:stable]", above ? "flex min-h-0 flex-col" : "shrink-0")}>
      <div
        className={cn("flex flex-col gap-1.5 bg-background pt-2", above && "min-h-0", CHAT_GUTTER_CLASS)}
        style={{
          // The transcript's gutter (CHAT_GUTTER_CLASS), so the edges meet.
          paddingLeft: "max(env(safe-area-inset-left), var(--chat-gutter))",
          paddingRight: "max(env(safe-area-inset-right), var(--chat-gutter))",
          paddingBottom: `max(env(safe-area-inset-bottom), ${isMobile ? "0.75rem" : "1.25rem"})`,
          maxWidth: `calc(${CHAT_COLUMN_MAX_PX}px + 2 * var(--chat-gutter))`,
          marginLeft: "auto",
          marginRight: "auto",
          width: "100%",
          boxSizing: "border-box"
        }}
      >
        {above && <div ref={aboveRef} data-slot="composer-above" className="flex min-h-0 flex-col">{above}</div>}
        {/* On a touch screen it steps aside while a field above it is typed
            in (useAnsweringAbove, globals.css): the keyboard can leave too
            little room for both. */}
        <div data-slot="composer-area" className="flex flex-col gap-1.5">{body}</div>
      </div>
    </div>
  );
});

function composerPlaceholder(scope: AgentChatScope | undefined): string {
  switch (scope?.type) {
    case "worker": return "Message the worker…";
    case "manager": return "Message the manager…";
    case "personal": return "Ask about any thread or worker, or tell one what to do";
    case "side_chat": return "Reply in this side chat";
    default: return "Message…";
  }
}
