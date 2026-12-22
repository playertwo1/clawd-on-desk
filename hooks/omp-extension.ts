// Clawd on Desk <-> OMP (oh-my-pi) bridge.
//
// Shared process-tree walking, terminal detection, and loopback HTTP posting
// live in hooks/pi-family-extension-runtime.js. Everything OMP-specific lives
// in hooks/omp-extension-core.js.
//
// Installed by hooks/omp-install.js into ~/.omp/agent/extensions/clawd-on-desk/.

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import coreModule from "./omp-extension-core.js";
import runtimeModule from "./pi-family-extension-runtime.js";

const core = ((coreModule as any).default || coreModule) as any;
const runtime = ((runtimeModule as any).default || runtimeModule) as any;

export default function clawdOmpExtension(omp: ExtensionAPI): void {
  runtime.attachExtension(omp, core);
}
