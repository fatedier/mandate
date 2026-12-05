import { createContext } from "react";

/** False inside a page kept mounted while another shows (shell/KeptPage):
 *  what it would put in the shell's shared places, the header's title and
 *  actions, is left out until it shows again. */
export const PageShownContext = createContext(true);

/** True under shell/KeptPage for its whole kept lifetime, including while
 *  React Activity hides it. Unlike PageShownContext, this does not mean
 *  "visible now": it means an effect cleanup is a hide, not a real unmount. */
export const PageKeptContext = createContext(false);
