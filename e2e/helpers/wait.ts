import { errors, type ElementHandle, type Frame, type Locator, type Page } from "playwright";

type LocatorOptions = Parameters<Locator["waitFor"]>[0];
type SelectorOptions = Parameters<Page["waitForSelector"]>[1];
type WaitOptions = LocatorOptions & SelectorOptions;
type PresentOptions = SelectorOptions & { state?: "attached" | "visible" };
type AbsentOptions = SelectorOptions & { state: "detached" | "hidden" };
type SelectorHandle = ElementHandle<SVGElement | HTMLElement>;

/** Keeps Playwright's conditions, deadline, and timeout error. Parallel short waits
 * avoid the long polling backoff, so the same condition is checked more often. */
function waitInSlices<Result>(
  wait: (options?: WaitOptions) => Promise<Result>,
  options?: WaitOptions,
  dispose?: (result: Result) => Promise<void> | undefined
): Promise<Result> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const succeed = async (result: Result) => {
      if (settled) {
        await dispose?.(result);
        return;
      }
      settled = true;
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    void wait(options).then(succeed, fail).catch(fail);
    const sliceOptions = { ...options, timeout: 400 };
    async function look() {
      while (!settled) {
        try {
          return succeed(await wait(sliceOptions));
        } catch (error) {
          if (!(error instanceof errors.TimeoutError)) throw error;
        }
      }
    }
    void look().catch(fail);
  });
}

export function waitFor(locator: Locator, options?: LocatorOptions): Promise<void> {
  return waitInSlices((lookOptions) => locator.waitFor(lookOptions), options);
}

export function waitForSelector<K extends keyof HTMLElementTagNameMap>(
  target: Page | Frame, selector: K, options?: PresentOptions
): Promise<ElementHandle<HTMLElementTagNameMap[K]>>;
export function waitForSelector(target: Page | Frame, selector: string, options?: PresentOptions): Promise<SelectorHandle>;
export function waitForSelector(target: Page | Frame, selector: string, options: AbsentOptions): Promise<null>;
export function waitForSelector<K extends keyof HTMLElementTagNameMap>(
  target: Page | Frame, selector: K, options: SelectorOptions | undefined
): Promise<ElementHandle<HTMLElementTagNameMap[K]> | null>;
export function waitForSelector(target: Page | Frame, selector: string, options: SelectorOptions | undefined): Promise<SelectorHandle | null>;
export function waitForSelector(target: Page | Frame, selector: string, options?: SelectorOptions): Promise<SelectorHandle | null> {
  return waitInSlices(
    (lookOptions) => lookOptions === undefined ? target.waitForSelector(selector) : target.waitForSelector(selector, lookOptions),
    options,
    (handle) => handle?.dispose()
  );
}
