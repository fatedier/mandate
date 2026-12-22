import { useNavigate } from "react-router";
import { toast } from "sonner";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { threadHref } from "@/lib/worker-href";
import { errorText } from "@shared/error-text";
import type { AgentMessageAttachment } from "@shared/agent-message-types";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { forgetDraft } from "@/routes/window/chat/composer-hooks";
import type { Mention } from "@shared/mentions";
import { NEW_THREAD_DRAFT_KEY, useNewThreadDialogStore } from "@/store/new-thread-dialog";

/** Starts a thread with its first message. No project
 *  picker: the manager infers the project when it starts a worker. It is the
 *  thread's own composer, laid out inside NewThreadDialog: the same card and
 *  send button, its draft persists across close/reopen, and its first message
 *  can carry images and @ mentions. */
const NEW_THREAD_MENTIONS = { excludeId: null, skillScope: "manager" as const };

export function NewThreadComposer({ autoFocus = false, focusKey, onCreated }: {
  autoFocus?: boolean;
  /** Each new value puts the cursor in the composer (autoFocus only works on mount). */
  focusKey?: string;
  /** Called once the thread is created, before navigating to it (closes the dialog). */
  onCreated?: () => void;
}) {
  const navigate = useNavigate();
  const create = useManagerThreadsStore((s) => s.create);
  const creating = useNewThreadDialogStore((s) => s.creating);
  // Returns its promise: the composer keeps what was typed until the thread
  // exists, and keeps it if the thread could not be started.
  const start = async (content: string, attachments?: AgentMessageAttachment[], mentions?: Mention[]) => {
    const dialog = useNewThreadDialogStore.getState();
    if (dialog.creating) throw new Error("Thread creation already in progress");
    dialog.setCreating(true);
    try {
      const thread = await create({ content, attachments, mentions });
      forgetDraft(NEW_THREAD_DRAFT_KEY);
      onCreated?.();
      navigate(threadHref(thread.id));
    } catch (e) {
      toast.error(errorText(e, "Could not start the thread"));
      throw e;
    } finally {
      useNewThreadDialogStore.getState().setCreating(false);
    }
  };
  return (
    <>
      <label htmlFor="new-thread-composer" className="sr-only">New thread</label>
      <ChatInput
        layout="inline"
        draftKey={NEW_THREAD_DRAFT_KEY}
        textareaId="new-thread-composer"
        placeholder="Start a new thread"
        sendLabel="Start thread"
        autoFocus={autoFocus}
        focusKey={focusKey}
        disabled={creating}
        onSend={start}
        mentions={NEW_THREAD_MENTIONS}
      />
    </>
  );
}
