import type { ComponentPropsWithRef, MouseEvent } from "react";
import { createPath, useHref, useLocation, useNavigate, useResolvedPath, type To } from "react-router";
import { cn } from "@/lib/utils";

export interface NavButtonProps extends Omit<ComponentPropsWithRef<"button">, "type"> {
  /** Destination route. Left-click navigates in-app; Cmd/Ctrl-click and middle-click open a new tab. */
  to: To;
  /** Replace the current history entry instead of pushing. */
  replace?: boolean;
  /** Mirror React Router's `NavLink`: add the `active` class and `aria-current="page"` when the route matches. */
  matchRoute?: boolean;
  /** When `matchRoute` is true, require an exact pathname match instead of a prefix match. */
  end?: boolean;
}

function isNavPathActive(currentPathname: string, targetPathname: string, end: boolean): boolean {
  const current = currentPathname.toLowerCase();
  const target = targetPathname.toLowerCase();
  if (current === target) return true;
  if (end) return false;
  const normalized = target.endsWith("/") ? target : `${target}/`;
  return current.startsWith(normalized);
}

/**
 * In-app navigation button for sidebar and list rows: renders a `<button>` so
 * browsers do not paint the bottom-left URL status bar on hover (which covers
 * bottom-anchored sidebar controls like Settings), while preserving in-app
 * navigation and Cmd/Ctrl-click / middle-click new-tab opens.
 */
export function NavButton({
  to,
  replace,
  matchRoute = false,
  end = false,
  className,
  onClick,
  onAuxClick,
  onMouseDown,
  "aria-current": ariaCurrent,
  ...buttonProps
}: NavButtonProps) {
  const navigate = useNavigate();
  const href = useHref(to);
  const location = useLocation();
  const resolved = useResolvedPath(to);
  const active = matchRoute && isNavPathActive(location.pathname, resolved.pathname, end);

  const openInNewTab = () => {
    window.open(href, "_blank", "noopener");
  };

  const handleMouseDown = (event: MouseEvent<HTMLButtonElement>) => {
    onMouseDown?.(event);
    if (!event.defaultPrevented && event.button === 1) {
      // Prevent middle-click autoscroll so onAuxClick opens a new tab cleanly.
      event.preventDefault();
    }
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick?.(event);
    if (event.defaultPrevented) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) {
      openInNewTab();
      return;
    }
    if (event.button === 0 && !event.altKey) {
      // Match React Router's Link: clicking the current URL replaces instead of
      // pushing a duplicate history entry.
      const shouldReplace = replace ?? createPath(location) === createPath(resolved);
      void navigate(to, { replace: shouldReplace });
    }
  };

  const handleAuxClick = (event: MouseEvent<HTMLButtonElement>) => {
    onAuxClick?.(event);
    if (event.defaultPrevented) return;
    if (event.button === 1) {
      event.preventDefault();
      openInNewTab();
    }
  };

  return (
    <button
      type="button"
      data-nav-to={href}
      aria-current={ariaCurrent ?? (active ? "page" : undefined)}
      className={cn("cursor-pointer text-left", active && "active", className)}
      onMouseDown={handleMouseDown}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
      {...buttonProps}
    />
  );
}
