#!/usr/bin/env node
import * as acp from "@agentclientprotocol/sdk";
import { Readable, Writable } from "node:stream";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const ADAL_BIN = process.env.ADAL_BIN || "/opt/homebrew/bin/adal";

class AdalAgent {
  constructor(connection) {
    this.connection = connection;
    this.sessions = new Map();
  }

  async initialize(_params) {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
      },
      agentInfo: {
        name: "adal",
        version: "1.0.0",
      },
    };
  }

  async newSession(_params) {
    const sessionId = randomUUID();
    this.sessions.set(sessionId, {
      adalSessionId: null,
      pendingPrompt: null,
    });
    return { sessionId };
  }

  async authenticate(_params) {
    return {};
  }

  async setSessionMode(_params) {
    return {};
  }

  async prompt(params) {
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new Error(`Session ${params.sessionId} not found`);
    }

    session.pendingPrompt?.abort();
    session.pendingPrompt = new AbortController();

    const userText = extractUserText(params);
    if (!userText) {
      return { stopReason: "end_turn" };
    }

    try {
      await this.runAdal(params.sessionId, session, userText, session.pendingPrompt.signal);
    } catch (err) {
      if (session.pendingPrompt.signal.aborted) {
        return { stopReason: "cancelled" };
      }
      throw err;
    }

    session.pendingPrompt = null;
    return { stopReason: "end_turn" };
  }

  async cancel(params) {
    const session = this.sessions.get(params.sessionId);
    if (session?.pendingPrompt) {
      session.pendingPrompt.abort();
    }
  }

  runAdal(sessionId, session, userText, abortSignal) {
    return new Promise((resolve, reject) => {
      const args = ["-q", userText, "-o", "stream-json", "--yolo"];
      if (session.adalSessionId) {
        args.push("-r", session.adalSessionId);
      }

      const child = spawn(ADAL_BIN, args, {
        stdio: ["ignore", "pipe", "pipe"],
        cwd: process.env.ADAL_CWD || process.cwd(),
      });

      let toolCallCounter = 0;

      const onAbort = () => {
        child.kill("SIGTERM");
        reject(new Error("cancelled"));
      };
      abortSignal.addEventListener("abort", onAbort, { once: true });

      let buffer = "";
      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const event = JSON.parse(trimmed);
            this.handleAdalEvent(sessionId, session, event, toolCallCounter).catch((err) =>
              console.error("Error handling AdaL event:", err)
            );
            if (event.type === "tool_call") toolCallCounter++;
          } catch (err) {
            console.error("Failed to parse AdaL JSON:", trimmed);
          }
        }
      });

      child.stderr.on("data", (chunk) => {
        // AdaL stderr is diagnostic, ignore
      });

      child.on("close", (code) => {
        abortSignal.removeEventListener("abort", onAbort);
        if (buffer.trim()) {
          try {
            const event = JSON.parse(buffer.trim());
            this.handleAdalEvent(sessionId, session, event, toolCallCounter).catch(() => {});
          } catch (_) {}
        }
        resolve();
      });

      child.on("error", (err) => {
        abortSignal.removeEventListener("abort", onAbort);
        reject(err);
      });
    });
  }

  async handleAdalEvent(sessionId, session, event, toolCallCounter) {
    switch (event.type) {
      case "answer":
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: event.content,
            },
          },
        });
        break;

      case "tool_call":
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: `adal_tool_${toolCallCounter}`,
            title: `${event.name}`,
            kind: toolKind(event.name),
            status: "running",
            rawInput: event.args || {},
          },
        });
        break;

      case "tool_result":
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: `adal_tool_${toolCallCounter}`,
            status: event.status === "success" ? "completed" : "error",
            rawOutput: { status: event.status },
          },
        });
        break;

      case "complete":
        if (event.session_id) {
          session.adalSessionId = event.session_id;
        }
        break;
    }
  }
}

function extractUserText(params) {
  if (!params.prompt || params.prompt.length === 0) return null;
  const textParts = params.prompt
    .filter((block) => block.type === "text")
    .map((block) => block.text);
  return textParts.join("\n") || null;
}

function toolKind(name) {
  if (!name) return "other";
  const lower = name.toLowerCase();
  if (lower.includes("read") || lower.includes("search") || lower.includes("grep")) return "read";
  if (lower.includes("edit") || lower.includes("write") || lower.includes("create") || lower.includes("replace")) return "edit";
  if (lower.includes("bash") || lower.includes("terminal") || lower.includes("exec")) return "command";
  return "other";
}

// Wire up stdio
const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin);
const stream = acp.ndJsonStream(output, input);
new acp.AgentSideConnection((conn) => new AdalAgent(conn), stream);
