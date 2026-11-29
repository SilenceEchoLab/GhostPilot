import readline from "node:readline";
import process from "node:process";

const PROTOCOL_VERSION = "2024-11-05" as const;
const SERVER_NAME = "wb-e2e-selfcheck" as const;
const SERVER_VERSION = "1.0.0" as const;

const args = new Set(process.argv.slice(2));
const corruptStdout = args.has("--corrupt-stdout");
const hangPing = args.has("--hang-ping");

interface JsonRpcRequestLine {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface SelfcheckToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_DEFINITIONS: readonly SelfcheckToolDef[] = [
  {
    name: "browser_snapshot",
    description: "Capture page URL, title, numbered element tree, network summary, and optional screenshot/SoM.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        includeScreenshot: { type: "boolean" },
        som: { type: "boolean" }
      },
      required: ["tabId"]
    }
  },
  {
    name: "browser_interact",
    description: "Execute click, hover, type, scroll, drag, or press_key interaction via CDP and return action diff.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        op: { type: "string", enum: ["click", "hover", "type", "scroll", "drag", "press_key"] },
        elementId: { type: "number" },
        point: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"]
        },
        text: { type: "string" },
        key: { type: "string" },
        modifiers: { type: "array", items: { type: "string" } },
        deltaX: { type: "number" },
        deltaY: { type: "number" },
        targetElementId: { type: "number" },
        targetPoint: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" } },
          required: ["x", "y"]
        },
        timeoutMs: { type: "number" }
      },
      required: ["tabId", "op"]
    }
  },
  {
    name: "browser_eval_js",
    description: "Evaluate a JavaScript expression in the main frame or specified frameId.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        expression: { type: "string" },
        frameId: { type: "string" }
      },
      required: ["tabId", "expression"]
    }
  },
  {
    name: "browser_network",
    description: "List recent network entries or retrieve response body by requestId.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        action: { type: "string", enum: ["list", "get_body"] },
        requestId: { type: "string" }
      },
      required: ["tabId", "action"]
    }
  },
  {
    name: "browser_upload",
    description: "Set local file paths on a file input element via CDP DOM.setFileInputFiles.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        elementId: { type: "number" },
        filePaths: { type: "array", items: { type: "string" } }
      },
      required: ["tabId", "elementId", "filePaths"]
    }
  },
  {
    name: "browser_tabs",
    description: "Manage Chromium tabs (list, open, close, activate).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "open", "close", "activate"] },
        url: { type: "string" },
        tabId: { type: "number" }
      },
      required: ["action"]
    }
  },
  {
    name: "browser_handover",
    description: "Suspend execution for manual user takeover and resume upon completion notification.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number" },
        reason: { type: "string" }
      },
      required: ["tabId", "reason"]
    }
  }
];

const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((tool) => tool.name));

function writeResponse(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeResult(id: string | number | null, result: unknown): void {
  writeResponse({
    jsonrpc: "2.0",
    id,
    result
  });
}

function writeError(id: string | number | null, code: number, message: string): void {
  writeResponse({
    jsonrpc: "2.0",
    id,
    error: { code, message }
  });
}

function handleToolCall(
  id: string | number | null,
  params: Record<string, unknown> | undefined
): void {
  const name = typeof params?.name === "string" ? params.name : "";
  const toolArgs =
    typeof params?.arguments === "object" && params.arguments !== null
      ? (params.arguments as Record<string, unknown>)
      : {};

  if (!TOOL_NAMES.has(name)) {
    writeError(id, -32602, `Invalid params: unknown tool "${name}"`);
    return;
  }

  if (name === "browser_snapshot") {
    if (toolArgs.som === true && toolArgs.includeScreenshot !== true) {
      writeResult(id, {
        content: [
          {
            type: "text",
            text: "ERR_INVALID_PARAMS: som=true requires includeScreenshot=true"
          }
        ],
        isError: true
      });
      return;
    }

    writeResult(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            selfcheck: true,
            tool: "browser_snapshot",
            url: "about:blank",
            title: "Selfcheck Snapshot",
            elements: "[1] button \"Selfcheck\"",
            network: []
          })
        }
      ],
      isError: false
    });
    return;
  }

  if (name === "browser_tabs") {
    writeResult(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            selfcheck: true,
            tool: "browser_tabs",
            tabs: [
              {
                tabId: 1,
                url: "about:blank",
                title: "Selfcheck Tab",
                active: true
              }
            ]
          })
        }
      ],
      isError: false
    });
    return;
  }

  writeResult(id, {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          selfcheck: true,
          tool: name,
          args: toolArgs
        })
      }
    ],
    isError: false
  });
}

process.stderr.write("[selfcheck-server] ready\n");

if (corruptStdout) {
  process.stdout.write("CORRUPT_NON_JSON_STDOUT\n");
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

rl.on("line", (line) => {
  if (line.trim().length === 0) {
    return;
  }

  let parsed: JsonRpcRequestLine;
  try {
    parsed = JSON.parse(line) as JsonRpcRequestLine;
  } catch {
    writeError(null, -32700, "Parse error");
    return;
  }

  if (typeof parsed !== "object" || parsed === null || parsed.jsonrpc !== "2.0") {
    writeError(null, -32600, "Invalid Request");
    return;
  }

  const hasId = "id" in parsed && parsed.id !== undefined;
  const id = hasId ? (parsed.id as string | number | null) : null;
  const method = typeof parsed.method === "string" ? parsed.method : "";
  const params =
    typeof parsed.params === "object" && parsed.params !== null
      ? (parsed.params as Record<string, unknown>)
      : undefined;

  if (!hasId) {
    // Notification (e.g., notifications/initialized): no response
    return;
  }

  if (method === "initialize") {
    writeResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION
      }
    });
    return;
  }

  if (method === "ping") {
    if (hangPing) {
      return;
    }
    writeResult(id, {});
    return;
  }

  if (method === "tools/list") {
    writeResult(id, {
      tools: TOOL_DEFINITIONS
    });
    return;
  }

  if (method === "tools/call") {
    handleToolCall(id, params);
    return;
  }

  writeError(id, -32601, `Method not found: ${method}`);
});

rl.on("close", () => {
  process.exit(0);
});
