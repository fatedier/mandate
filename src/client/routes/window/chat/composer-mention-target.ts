import { createContext } from "react";
import type { Mention } from "@shared/mentions";

/** Where a chip's Mention goes (ChipMenu): the composer of the conversation
 *  the chip is drawn in, while that composer is there and takes mentions. */
export interface ComposerMentionTarget {
  /** Writes the mention at the composer's caret and puts the cursor after it. */
  insert(mention: Mention): void;
  /** The conversation the composer is in: its own chip offers no Mention. */
  excludeId: string | null;
}

export const ComposerMention = createContext<ComposerMentionTarget | null>(null);
