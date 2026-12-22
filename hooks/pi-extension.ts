import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import coreModule from "./pi-extension-core.js";
import runtimeModule from "./pi-family-extension-runtime.js";

const core = ((coreModule as any).default || coreModule) as any;
const runtime = ((runtimeModule as any).default || runtimeModule) as any;

export default function clawdPiExtension(pi: ExtensionAPI): void {
  runtime.attachExtension(pi, core);
}
