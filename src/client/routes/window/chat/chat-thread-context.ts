import { createContext } from "react";

/** The conversation's threadId for reply bookmarking on every chat surface. */
export const ChatThreadIdContext = createContext<string | null>(null);
