import { createContext } from "react";

/** Whether the canvas around (or the Personal agent's page) is the tab shown:
 *  a panel keeps a tab drawn while another shows, and a hidden one leaves
 *  the keys to what is shown and keeps the reader's place in its frame.
 *  Shown unless a panel says otherwise. */
export const CanvasShownContext = createContext(true);
