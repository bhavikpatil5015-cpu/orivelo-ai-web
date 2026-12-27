import type { Metadata } from "next";
import { WebContainerConsole } from "@/components/workspace/webcontainer-console";

export const metadata: Metadata = {
  title: "WebContainer Runtime",
  description:
    "Isolated cross-origin WebContainer runtime evaluation shell for Orivelo AI.",
  robots: { index: false, follow: false },
};

export default function WebContainerRuntimePage() {
  return <WebContainerConsole />;
}
