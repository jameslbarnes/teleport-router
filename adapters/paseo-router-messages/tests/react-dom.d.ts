// The browser test page mounts the column with react-dom; its types aren't installed for this one import.
declare module "react-dom/client" {
  import type { ReactNode } from "react";
  export function createRoot(container: Element): { render(node: ReactNode): void; unmount(): void };
}
