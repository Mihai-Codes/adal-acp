#!/usr/bin/env node
/**
 * Comprehensive edge case tests for adal-acp bridge.
 * Tests: tool calls, multi-turn, cancellation, error handling, empty input, long output.
 */
import { spawn } from "node:child_process";

let requestId = 0;
let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function jsonRpc(method, params) {
  return JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }) + "\n";
}

function startBridge() {
  const child = spawn("node", ["index.mjs"], {
    cwd: new URL(".", import.meta.url).pathname,
    stdio: ["pipe", "pipe", "pipe"],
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
        if (msg.id !== undefined && msg.id !== null) responses.push(msg);
        else notifications.push(msg);
      } catch (_) {}
    }
  });

  child.stderr.on("data", () => {});

  function waitFor(id, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        const idx = responses.findIndex((r) => r.id === id);
        if (idx >= 0) return resolve(responses.splice(idx, 1)[0]);
        if (Date.now() - start > timeoutMs) return reject(new Error(`Timeout id=${id}`));
        setTimeout(check, 50);
      };
      check();
    });
  }

  function getNotifications() {
    return notifications.splice(0, notifications.length);
  }

  return { child, waitFor, getNotifications, send: (s) => child.stdin.write(s) };
}

function assert(condition, message) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ ${message}`);
  } else {
    failedTests++;
    console.error(`  ✗ FAILED: ${message}`);
  }
}

async function runTests() {
  const bridge = startBridge();

  // --- Test 1: Initialize ---
  console.log("\n=== Test 1: Initialize handshake ===");
  const initId = requestId + 1;
  bridge.send(jsonRpc("initialize", {
    protocolVersion: 1,
    clientCapabilities: { "fs.readTextFile": true, terminal: true },
    clientInfo: { name: "test-suite", version: "1.0.0" },
  }));
  const initResp = await bridge.waitFor(initId);
  assert(initResp.result !== undefined, "Initialize returns result");
  assert(initResp.result.protocolVersion === 1, "Protocol version is 1");
  assert(initResp.result.agentInfo.name === "adal", "Agent name is 'adal'");
  assert(initResp.result.agentCapabilities !== undefined, "Has agent capabilities");

  // --- Test 2: New session ---
  console.log("\n=== Test 2: New session ===");
  const newId = requestId + 1;
  bridge.send(jsonRpc("session/new", {
    cwd: new URL(".", import.meta.url).pathname,
    mcpServers: [],
  }));
  const newResp = await bridge.waitFor(newId);
  const sessionId = newResp.result?.sessionId;
  assert(sessionId !== undefined, "Session has ID");
  assert(typeof sessionId === "string" && sessionId.length > 0, "Session ID is non-empty string");

  // --- Test 3: Simple prompt with answer ---
  console.log("\n=== Test 3: Simple prompt ===");
  bridge.getNotifications(); // clear
  const p1Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "What is 2+2? Reply with just the number." }],
  }));
  const p1Resp = await bridge.waitFor(p1Id, 60000);
  assert(p1Resp.result?.stopReason === "end_turn", "Simple prompt returns end_turn");
  const textNotifs1 = bridge.getNotifications().filter(
    (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk"
  );
  assert(textNotifs1.length > 0, "Received text notification(s)");
  const fullText1 = textNotifs1.map((n) => n.params.update.content.text).join("");
  assert(fullText1.includes("4"), "Answer contains '4'");

  // --- Test 4: Prompt with tool calls (file read) ---
  console.log("\n=== Test 4: Tool call prompt ===");
  bridge.getNotifications(); // clear
  const p2Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Read the file package.json and tell me the version field value." }],
  }));
  const p2Resp = await bridge.waitFor(p2Id, 90000);
  assert(p2Resp.result?.stopReason === "end_turn", "Tool call prompt returns end_turn");
  const allNotifs2 = bridge.getNotifications();
  const toolCalls = allNotifs2.filter(
    (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "tool_call"
  );
  const toolUpdates = allNotifs2.filter(
    (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "tool_call_update"
  );
  const textNotifs2 = allNotifs2.filter(
    (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk"
  );
  assert(toolCalls.length > 0, "Received tool_call notification(s)");
  assert(toolUpdates.length > 0, "Received tool_call_update notification(s)");
  assert(textNotifs2.length > 0, "Received answer text after tool call");
  const fullText2 = textNotifs2.map((n) => n.params.update.content.text).join("");
  assert(fullText2.includes("1.0.0"), "Answer mentions version 1.0.0");
  if (toolCalls.length > 0) {
    const tc = toolCalls[0].params.update;
    assert(tc.toolCallId !== undefined, "Tool call has ID");
    assert(typeof tc.title === "string", "Tool call has title");
    assert(["read", "edit", "command", "other"].includes(tc.kind), "Tool call has valid kind");
  }

  // --- Test 5: Multi-turn conversation (session resume) ---
  console.log("\n=== Test 5: Multi-turn conversation ===");
  bridge.getNotifications(); // clear
  const p3Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "What was the version number from the file you just read? Reply with just the number." }],
  }));
  const p3Resp = await bridge.waitFor(p3Id, 60000);
  assert(p3Resp.result?.stopReason === "end_turn", "Multi-turn prompt returns end_turn");
  const textNotifs3 = bridge.getNotifications().filter(
    (n) => n.method === "session/update" && n.params?.update?.sessionUpdate === "agent_message_chunk"
  );
  const fullText3 = textNotifs3.map((n) => n.params.update.content.text).join("");
  assert(fullText3.includes("1.0.0"), "Multi-turn remembers previous context");

  // --- Test 6: Empty prompt ---
  console.log("\n=== Test 6: Empty prompt ===");
  const p4Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId,
    prompt: [],
  }));
  const p4Resp = await bridge.waitFor(p4Id, 10000);
  assert(p4Resp.result?.stopReason === "end_turn", "Empty prompt returns end_turn gracefully");

  // --- Test 7: Second session (isolation) ---
  console.log("\n=== Test 7: Session isolation ===");
  const new2Id = requestId + 1;
  bridge.send(jsonRpc("session/new", {
    cwd: new URL(".", import.meta.url).pathname,
    mcpServers: [],
  }));
  const new2Resp = await bridge.waitFor(new2Id);
  const sessionId2 = new2Resp.result?.sessionId;
  assert(sessionId2 !== sessionId, "Second session has different ID");

  // --- Test 8: Invalid session ID ---
  console.log("\n=== Test 8: Invalid session ===");
  const p5Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId: "nonexistent-session-id",
    prompt: [{ type: "text", text: "hello" }],
  }));
  const p5Resp = await bridge.waitFor(p5Id, 10000);
  assert(p5Resp.error !== undefined, "Invalid session returns error");

  // --- Test 9: Authenticate (no-op) ---
  console.log("\n=== Test 9: Authenticate ===");
  const authId = requestId + 1;
  bridge.send(jsonRpc("authenticate", { methodId: "api_key" }));
  const authResp = await bridge.waitFor(authId, 5000);
  assert(authResp.result !== undefined, "Authenticate returns result");

  // --- Test 10: Session cancel ---
  console.log("\n=== Test 10: Cancel ===");
  bridge.getNotifications();
  const p6Id = requestId + 1;
  bridge.send(jsonRpc("session/prompt", {
    sessionId: sessionId2,
    prompt: [{ type: "text", text: "Write a 500 word essay about programming languages." }],
  }));
  // Cancel after 2 seconds
  await new Promise((r) => setTimeout(r, 2000));
  bridge.send(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId: sessionId2 },
  }) + "\n");
  const p6Resp = await bridge.waitFor(p6Id, 30000);
  assert(
    p6Resp.result?.stopReason === "cancelled" || p6Resp.result?.stopReason === "end_turn",
    `Cancel: got stopReason=${p6Resp.result?.stopReason} (cancelled or end_turn both ok)`
  );

  // --- Summary ---
  console.log(`\n${"=".repeat(50)}`);
  console.log(`Results: ${passedTests}/${totalTests} passed, ${failedTests} failed`);
  if (failedTests === 0) {
    console.log("🎉 All tests passed!");
  } else {
    console.log("❌ Some tests failed!");
  }

  bridge.child.kill();
  process.exit(failedTests > 0 ? 1 : 0);
}

runTests().catch((err) => {
  console.error("Test suite error:", err);
  process.exit(1);
});
