#!/usr/bin/env node
/**
 * Simulates Zed's ACP client to test the adal-acp bridge.
 * Spawns index.mjs as a child process and sends JSON-RPC over stdio.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

let requestId = 0;

function jsonRpcRequest(method, params) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: ++requestId,
    method,
    params,
  }) + "\n";
}

async function runTest() {
  const child = spawn("node", ["index.mjs"], {
    cwd: new URL(".", import.meta.url).pathname,
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, ADAL_CWD: new URL(".", import.meta.url).pathname },
  });

  const responses = [];
  const notifications = [];
  let buffer = "";

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id !== undefined && msg.id !== null) {
          responses.push(msg);
        } else {
          notifications.push(msg);
        }
      } catch (err) {
        console.error("Parse error:", trimmed);
      }
    }
  });

  function waitForResponse(id, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const idx = responses.findIndex((r) => r.id === id);
        if (idx >= 0) {
          resolve(responses.splice(idx, 1)[0]);
          return;
        }
        if (Date.now() - start > timeoutMs) {
          reject(new Error(`Timeout waiting for response id=${id}`));
          return;
        }
        setTimeout(check, 50);
      };
      const start = Date.now();
      check();
    });
  }

  console.log("=== Test: initialize ===");
  const initId = requestId + 1;
  child.stdin.write(jsonRpcRequest("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "test-client", version: "0.0.1" },
  }));
  const initResp = await waitForResponse(initId);
  console.log("Response:", JSON.stringify(initResp.result, null, 2));
  assert(initResp.result.agentInfo.name === "adal", "Agent name should be 'adal'");

  console.log("\n=== Test: session/new ===");
  const newId = requestId + 1;
  child.stdin.write(jsonRpcRequest("session/new", {
    cwd: new URL(".", import.meta.url).pathname,
    mcpServers: [],
  }));
  const newResp = await waitForResponse(newId);
  const sessionId = newResp.result.sessionId;
  console.log("Session ID:", sessionId);
  assert(sessionId, "Should have a session ID");

  console.log("\n=== Test: prompt (simple math) ===");
  const promptId = requestId + 1;
  child.stdin.write(jsonRpcRequest("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "What is 2+2? Reply with just the number." }],
  }));
  const promptResp = await waitForResponse(promptId, 60000);
  console.log("Prompt response:", JSON.stringify(promptResp.result));
  assert(promptResp.result.stopReason === "end_turn", "Should end turn");

  // Check notifications for the answer
  const textNotifs = notifications.filter(
    (n) => n.method === "session/update" &&
           n.params?.update?.sessionUpdate === "agent_message_chunk"
  );
  console.log(`Received ${textNotifs.length} text chunk notification(s)`);
  if (textNotifs.length > 0) {
    const text = textNotifs.map((n) => n.params.update.content.text).join("");
    console.log("Agent said:", text);
    assert(text.includes("4"), "Answer should contain '4'");
  }

  console.log("\n=== All tests passed! ===");
  child.kill();
  process.exit(0);
}

function assert(condition, message) {
  if (!condition) {
    console.error("ASSERTION FAILED:", message);
    process.exit(1);
  }
  console.log("  ✓", message);
}

runTest().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
