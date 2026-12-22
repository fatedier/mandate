import { createContext, type ComponentProps, type ComponentType } from "react";
import type { Drawer } from "vaul";

export interface BottomSheetPrimitives {
  Title: ComponentType<ComponentProps<typeof Drawer.Title>>;
  Close: ComponentType<ComponentProps<typeof Drawer.Close>>;
}

export const BottomSheetPrimitivesContext = createContext<BottomSheetPrimitives | null>(null);
