import { createContext, createElement, lazy, type ComponentProps, type ReactNode } from "react";

const lazyToolCallDetails = lazy(() =>
  import("./ToolCallDetails").then((m) => ({ default: m.ToolCallDetails }))
);

export type ToolCallDetailsProps = ComponentProps<typeof lazyToolCallDetails>;

/** Renders the lazy ToolCallDetails chunk by default; tests may provide a
 *  controlled lazy renderer to verify delayed chunk mounting deterministically. */
export const ToolCallDetailsRendererContext = createContext<(props: ToolCallDetailsProps) => ReactNode>(
  (props) => createElement(lazyToolCallDetails, props)
);
