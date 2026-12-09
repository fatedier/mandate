import { createContext } from "react";

/** Scrolls to and flashes a question line when the user clicks an answer quote.
 *  Provided by `ChatMessageList` with a stable callback identity. */
export const JumpToQuestionContext = createContext<((questionId: string) => void) | undefined>(undefined);
