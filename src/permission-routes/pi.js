"use strict";

const { sendPiPermissionAllow } = require("./shared");

// ── Pi extension legacy PermissionRequest branch ──
// Pi is state-only in Clawd. Current extensions never POST /permission.
// A pre-state-only managed extension may still be loaded in an existing
// Pi process, so return "allow" to preserve Pi's native YOLO behavior
// instead of turning Clawd fallback into a terminal confirmation prompt.
function handlePiPermission(routeCtx) {
  const { ctx, res, data, recordRequestHookEvent } = routeCtx;
  const toolName =
    typeof data.tool_name === "string" && data.tool_name ? data.tool_name : "unknown";
  if (ctx.doNotDisturb) {
    recordRequestHookEvent.droppedByDnd();
  } else if (typeof ctx.isAgentEnabled === "function" && !ctx.isAgentEnabled("pi")) {
    recordRequestHookEvent.droppedByDisabled();
  } else {
    recordRequestHookEvent.accepted();
  }
  ctx.permLog(`pi state-only -> allow native YOLO fallback (tool=${toolName})`);
  sendPiPermissionAllow(res);
}

module.exports = { handlePiPermission };
