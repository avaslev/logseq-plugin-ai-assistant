import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatCompletion,
  createStreamAccumulator,
  filterChatModels,
  isContextOverflowError,
  listModels,
  LlmError,
  pickModel,
  runToolLoop,
  stripThinkTags,
  type ChatMessage,
  type ToolLoopEvent,
} from "../src/llm";

describe("stripThinkTags", () => {
  it("removes paired think tags", () => {
    expect(stripThinkTags("<think>a\nb</think>Answer")).toBe("Answer");
  });
  it("removes unclosed think section", () => {
    expect(stripThinkTags("Prefix <think>unfinished")).toBe("Prefix");
  });
  it("keeps clean text", () => {
    expect(stripThinkTags("plain")).toBe("plain");
  });
});

let server: Server;
let port: number;

type CompletionHandler = (
  body: Record<string, unknown>
) => { status: number; body: string };

let completionHandler: CompletionHandler;
const receivedBodies: Array<Record<string, unknown>> = [];

function sseEvent(json: unknown): string {
  return `data: ${JSON.stringify(json)}\n\n`;
}

function startServer(): Promise<void> {
  return new Promise((resolve) => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.url === "/v1/models") {
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({
              data: [{ id: "model-a" }, { id: "model-b" }],
            })
          );
          return;
        }
        if (req.url === "/v1/chat/completions") {
          receivedBodies.push(body);
          if (body.model === "stall") return;
          const { status, body: out } = completionHandler(body);
          if (status !== 200) {
            res.statusCode = status;
            res.end(out);
            return;
          }
          res.setHeader("Content-Type", "text/event-stream");
          res.write(out);
          res.end();
          return;
        }
        res.statusCode = 404;
        res.end("not found");
      });
    });
    server.listen(0, () => {
      port = (server.address() as { port: number }).port;
      resolve();
    });
  });
}

const baseUrl = () => `http://127.0.0.1:${port}/v1`;

beforeEach(async () => {
  receivedBodies.length = 0;
  if (!server) await startServer();
});

afterAll(() => {
  server?.close();
  server?.closeAllConnections?.();
});

describe("createStreamAccumulator", () => {
  it("accumulates content deltas in order", () => {
    const deltas: string[] = [];
    const acc = createStreamAccumulator((text) => deltas.push(text));
    acc.processLine(sseEvent({ choices: [{ delta: { content: "Hel" } }] }));
    acc.processLine("");
    acc.processLine("data: [DONE]");
    acc.processLine(sseEvent({ choices: [{ delta: { content: "lo" } }] }));
    acc.processLine("data: not-json");
    const result = acc.result();
    expect(result.content).toBe("Hello");
    expect(deltas).toEqual(["Hel", "Hello"]);
    expect(result.toolCalls).toEqual([]);
    expect(result.finishReason).toBeNull();
  });

  it("captures finish_reason from the stream", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(
      sseEvent({
        choices: [{ delta: { content: "cut" }, finish_reason: "length" }],
      })
    );
    expect(acc.result().finishReason).toBe("length");
  });

  it("accumulates reasoning_content separately from content", () => {
    const reasoningDeltas: string[] = [];
    const acc = createStreamAccumulator(
      () => {},
      (text) => reasoningDeltas.push(text)
    );
    acc.processLine(
      sseEvent({ choices: [{ delta: { reasoning_content: "let me think" } }] })
    );
    acc.processLine(
      sseEvent({ choices: [{ delta: { content: "The answer" } }] })
    );
    const result = acc.result();
    expect(result.reasoning).toBe("let me think");
    expect(result.content).toBe("The answer");
    expect(reasoningDeltas).toEqual(["let me think"]);
  });

  it("strips <think> tags from content and treats them as reasoning", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(
      sseEvent({
        choices: [
          { delta: { content: "<think>hmm</think>The visible answer" } },
        ],
      })
    );
    const result = acc.result();
    expect(result.content).toBe("The visible answer");
    expect(result.reasoning).toBe("hmm");
  });

  it("handles <think> tags split across chunks", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(sseEvent({ choices: [{ delta: { content: "<thi" } }] }));
    acc.processLine(
      sseEvent({ choices: [{ delta: { content: "nk>deep</think>OK" } }] })
    );
    const result = acc.result();
    expect(result.content).toBe("OK");
    expect(result.reasoning).toBe("deep");
  });

  it("treats unclosed <think> as reasoning at stream end", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(sseEvent({ choices: [{ delta: { content: "<think>cut" } }] }));
    const result = acc.result();
    expect(result.content).toBe("");
    expect(result.reasoning).toBe("cut");
  });

  it("streams reasoning incrementally while inside <think>", () => {
    const reasoningDeltas: string[] = [];
    const acc = createStreamAccumulator(
      () => {},
      (text) => reasoningDeltas.push(text)
    );
    acc.processLine(
      sseEvent({ choices: [{ delta: { content: "<think>step one and " } }] })
    );
    expect(reasoningDeltas.length).toBe(1);
    acc.processLine(
      sseEvent({ choices: [{ delta: { content: "step two </think>Done" } }] })
    );
    const result = acc.result();
    expect(result.reasoning).toBe("step one and step two");
    expect(result.content).toBe("Done");
    expect(reasoningDeltas.length).toBeGreaterThan(1);
  });

  it("streams text containing a lone '<' without stalling", () => {
    const deltas: string[] = [];
    const acc = createStreamAccumulator((text) => deltas.push(text));
    acc.processLine(sseEvent({ choices: [{ delta: { content: "a < b" } }] }));
    acc.processLine(sseEvent({ choices: [{ delta: { content: " and c" } }] }));
    expect(deltas).toEqual(["a < b", "a < b and c"]);
    expect(acc.result().content).toBe("a < b and c");
  });

  it("streams '<div>' content without stalling", () => {
    const deltas: string[] = [];
    const acc = createStreamAccumulator((text) => deltas.push(text));
    acc.processLine(sseEvent({ choices: [{ delta: { content: "x " } }] }));
    acc.processLine(sseEvent({ choices: [{ delta: { content: "<di" } }] }));
    acc.processLine(sseEvent({ choices: [{ delta: { content: "v>y" } }] }));
    expect(deltas).toEqual(["x ", "x <di", "x <div>y"]);
    expect(acc.result().content).toBe("x <div>y");
  });

  it("merges split tool_calls by index", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(
      sseEvent({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "search", arguments: '{"qu' },
                },
                {
                  index: 1,
                  id: "call_2",
                  function: { name: "get_page", arguments: "" },
                },
              ],
            },
          },
        ],
      })
    );
    acc.processLine(
      sseEvent({
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: 'ery":"logseq"}' } },
                { index: 1, function: { arguments: '{"page":"x"}' } },
              ],
            },
          },
        ],
      })
    );
    const { toolCalls } = acc.result();
    expect(toolCalls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "search", arguments: '{"query":"logseq"}' },
      },
      {
        id: "call_2",
        type: "function",
        function: { name: "get_page", arguments: '{"page":"x"}' },
      },
    ]);
  });
  it("captures usage from OpenAI-compatible chunks", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(
      sseEvent({
        choices: [{ delta: { content: "hi" } }],
        usage: { prompt_tokens: 120, completion_tokens: 7 },
      })
    );
    expect(acc.result().usage).toEqual({
      promptTokens: 120,
      completionTokens: 7,
    });
  });

  it("captures Ollama prompt_eval_count/eval_count", () => {
    const acc = createStreamAccumulator(() => {});
    acc.processLine(
      sseEvent({
        choices: [{ delta: { content: "hi" } }],
        prompt_eval_count: 64,
        eval_count: 3,
      })
    );
    expect(acc.result().usage).toEqual({
      promptTokens: 64,
      completionTokens: 3,
    });
  });
});

describe("isContextOverflowError", () => {
  it("recognises provider overflow messages", () => {
    expect(
      isContextOverflowError(
        new LlmError(400, "LLM request failed: maximum context length is 8192")
      )
    ).toBe(true);
    expect(
      isContextOverflowError(
        new LlmError(400, "the input length exceeds the context length")
      )
    ).toBe(true);
    expect(isContextOverflowError(new LlmError(413, "too large"))).toBe(true);
  });

  it("ignores unrelated errors", () => {
    expect(isContextOverflowError(new LlmError(401, "unauthorized"))).toBe(
      false
    );
    expect(isContextOverflowError(new Error("maximum context length"))).toBe(
      false
    );
  });
});

describe("pickModel", () => {
  it("prefers requested model when available", () => {
    expect(pickModel("b", ["a", "b"], "a")).toBe("b");
  });
  it("falls back to default when requested is unavailable", () => {
    expect(pickModel("gone", ["a", "b"], "b")).toBe("b");
  });
  it("uses first available when default is missing", () => {
    expect(pickModel(null, ["a", "b"], "zzz")).toBe("a");
  });
  it("keeps requested model when the list is empty", () => {
    expect(pickModel("custom", [], "")).toBe("custom");
  });
  it("returns fallback when everything else is empty", () => {
    expect(pickModel(null, [], "local")).toBe("local");
    expect(pickModel(null, [], "")).toBe("");
  });
});

describe("filterChatModels", () => {
  it("drops embedding and reranking models", () => {
    expect(
      filterChatModels([
        "text-embedding-3-small",
        "nomic-embed-text",
        "bge-reranker-v2",
        "gpt-4o-mini",
        "llama-3.1-8b",
      ])
    ).toEqual(["gpt-4o-mini", "llama-3.1-8b"]);
  });

  it("deduplicates and keeps order", () => {
    expect(filterChatModels(["b", "a", "b", ""])).toEqual(["b", "a"]);
  });
});

describe("listModels", () => {
  it("returns model ids from the API", async () => {
    const models = await listModels(baseUrl(), "");
    expect(models).toEqual(["model-a", "model-b"]);
  });
});

describe("chatCompletion timeouts", () => {
  it("rejects when the server does not respond", async () => {
    await expect(
      chatCompletion({
        baseUrl: baseUrl(),
        apiKey: "",
        model: "stall",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 50,
      })
    ).rejects.toBeInstanceOf(LlmError);
  });
});

describe("chatCompletion streaming", () => {
  afterEach(() => {
    completionHandler = () => ({ status: 200, body: "" });
  });

  it("streams text deltas into onDelta and returns full content", async () => {
    completionHandler = () => ({
      status: 200,
      body:
        sseEvent({ choices: [{ delta: { content: "Hel" } }] }) +
        sseEvent({ choices: [{ delta: { content: "lo world" } }] }) +
        "data: [DONE]\n\n",
    });
    const deltas: string[] = [];
    const result = await chatCompletion({
      baseUrl: baseUrl(),
      apiKey: "",
      model: "model-a",
      messages: [{ role: "user", content: "hi" }],
      onDelta: (text) => deltas.push(text),
    });
    expect(result.content).toBe("Hello world");
    expect(deltas).toEqual(["Hel", "Hello world"]);
    expect(receivedBodies[0].stream).toBe(true);
    expect(receivedBodies[0].stream_options).toEqual({ include_usage: true });
    expect(receivedBodies[0].model).toBe("model-a");
    expect(receivedBodies[0].max_tokens).toBeUndefined();
  });

  it("sends max_tokens when provided and reports finish_reason", async () => {
    completionHandler = () => ({
      status: 200,
      body:
        sseEvent({ choices: [{ delta: { content: "partial" } }] }) +
        sseEvent({
          choices: [{ delta: {}, finish_reason: "length" }],
        }) +
        "data: [DONE]\n\n",
    });
    const result = await chatCompletion({
      baseUrl: baseUrl(),
      apiKey: "",
      model: "model-a",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 1024,
    });
    expect(receivedBodies[0].max_tokens).toBe(1024);
    expect(result.finishReason).toBe("length");
  });

  it("sends tools only when non-empty", async () => {
    completionHandler = () => ({
      status: 200,
      body: sseEvent({ choices: [{ delta: { content: "ok" } }] }),
    });
    await chatCompletion({
      baseUrl: baseUrl(),
      apiKey: "",
      model: "model-a",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(receivedBodies[0].tools).toBeUndefined();
    await chatCompletion({
      baseUrl: baseUrl(),
      apiKey: "",
      model: "model-a",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          type: "function",
          function: {
            name: "t",
            description: "",
            parameters: { type: "object", properties: {} },
          },
        },
      ],
    });
    expect(Array.isArray(receivedBodies[1].tools)).toBe(true);
  });

  it("throws LlmError with status on HTTP error", async () => {
    completionHandler = () => ({ status: 401, body: "unauthorized" });
    await expect(
      chatCompletion({
        baseUrl: baseUrl(),
        apiKey: "bad",
        model: "model-a",
        messages: [{ role: "user", content: "hi" }],
      })
    ).rejects.toMatchObject({ status: 401 });
  });
});

describe("runToolLoop", () => {
  it("executes tools and feeds results back until final answer", async () => {
    completionHandler = (body) => {
      const messages = body.messages as ChatMessage[];
      const hasToolResult = messages.some((m) => m.role === "tool");
      if (hasToolResult) {
        return {
          status: 200,
          body:
            sseEvent({
              choices: [
                { delta: { content: "Found: logseq is great ((abc))" } },
              ],
            }) + "data: [DONE]\n\n",
        };
      }
      return {
        status: 200,
        body:
          sseEvent({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_x",
                      function: {
                        name: "search_graph",
                        arguments: '{"query":"logseq"}',
                      },
                    },
                  ],
                },
              },
            ],
          }) + "data: [DONE]\n\n",
      };
    };

    const executed: Array<{ name: string; args: string }> = [];
    const loop = await runToolLoop({
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "find logseq" },
      ],
      tools: [],
      send: (messages) =>
        chatCompletion({
          baseUrl: baseUrl(),
          apiKey: "",
          model: "model-a",
          messages,
        }),
      execTool: async (call) => {
        executed.push({ name: call.function.name, args: call.function.arguments });
        return JSON.stringify({ blocks: [{ uuid: "abc", content: "logseq" }] });
      },
    });

    expect(executed).toEqual([
      { name: "search_graph", args: '{"query":"logseq"}' },
    ]);
    expect(loop.content).toBe("Found: logseq is great ((abc))");
    expect(loop.roundsExhausted).toBe(false);
    const assistantWithTools = loop.messages.find(
      (m) => m.role === "assistant" && m.tool_calls
    );
    expect(assistantWithTools).toBeDefined();
    const toolMessage = loop.messages.find((m) => m.role === "tool");
    expect(toolMessage?.tool_call_id).toBe("call_x");
    expect(toolMessage?.content).toContain("abc");
  });

  it("stops after maxIterations and wraps up without tools", async () => {
    const loopingCall = {
      id: "call_loop",
      type: "function" as const,
      function: { name: "t", arguments: "{}" },
    };
    let calls = 0;
    const send = async () => {
      calls += 1;
      return {
        content: "",
        toolCalls: [
          {
            ...loopingCall,
            id: `call_loop_${calls}`,
            function: {
              ...loopingCall.function,
              arguments: JSON.stringify({ i: calls }),
            },
          },
        ],
      };
    };
    const sendFinalMessages: ChatMessage[][] = [];
    const sendFinal = async (messages: ChatMessage[]) => {
      sendFinalMessages.push(messages);
      return { content: "Partly done; ran out of rounds", toolCalls: [] };
    };
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      send,
      sendFinal,
      execTool: async () => "ok",
      maxIterations: 5,
    });
    expect(calls).toBe(5);
    expect(loop.iterations).toBe(6);
    expect(loop.roundsExhausted).toBe(true);
    expect(loop.content).toBe("Partly done; ran out of rounds");
    const wrapUp = sendFinalMessages[0];
    const last = wrapUp[wrapUp.length - 1];
    expect(last.role).toBe("user");
    expect(last.content).toContain("budget is exhausted");
    expect(wrapUp.some((m) => m.role === "tool")).toBe(true);
  });

  it("falls back to send for the wrap-up when sendFinal is absent", async () => {
    const loopingCall = {
      id: "call_loop",
      type: "function" as const,
      function: { name: "t", arguments: "{}" },
    };
    let calls = 0;
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      send: async () => {
        calls += 1;
        return {
          content: calls > 2 ? "final report" : "",
          toolCalls: calls > 2 ? [] : [{ ...loopingCall }],
        };
      },
      execTool: async () => "ok",
      maxIterations: 2,
    });
    expect(calls).toBe(3);
    expect(loop.roundsExhausted).toBe(true);
    expect(loop.content).toBe("final report");
    expect(loop.iterations).toBe(3);
  });

  it("emits request and tool lifecycle events", async () => {
    const events: ToolLoopEvent[] = [];
    let round = 0;
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      send: async () => {
        round += 1;
        if (round === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "c1",
                type: "function",
                function: {
                  name: "search_graph",
                  arguments: '{"query":"logseq"}',
                },
              },
            ],
          };
        }
        return { content: "done", toolCalls: [] };
      },
      execTool: async () => "12345",
      onEvent: (event) => events.push(event),
    });

    expect(events.map((event) => event.type)).toEqual([
      "request",
      "tool-start",
      "tool-end",
      "request",
    ]);
    expect(events[0]).toMatchObject({ iteration: 1, maxIterations: 5 });
    expect(events[1]).toMatchObject({
      call: { function: { name: "search_graph" } },
    });
    expect(events[2]).toMatchObject({ ok: true, outputLength: 5 });
    expect(events[3]).toMatchObject({ iteration: 2, maxIterations: 5 });
    expect(loop.iterations).toBe(2);
  });

  it("reports tool failures in the tool-end event", async () => {
    const events: ToolLoopEvent[] = [];
    await runToolLoop({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "t", arguments: "{}" },
          },
        ],
      }),
      execTool: async () => {
        throw new Error("boom");
      },
      maxIterations: 1,
      onEvent: (event) => events.push(event),
    });

    const end = events.find((event) => event.type === "tool-end");
    expect(end).toMatchObject({ ok: false });
  });

  const searchSpec = {
    type: "function" as const,
    function: {
      name: "search_graph",
      description: "search",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number" },
        },
        required: ["query"],
      },
    },
  };

  it("repairs fenced JSON and coerces argument types", async () => {
    let received = "";
    await runToolLoop({
      messages: [{ role: "user", content: "find logseq" }],
      tools: [searchSpec],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "search_graph",
              arguments: '```json\n{"query":"logseq","limit":"5",}\n```',
            },
          },
        ],
      }),
      execTool: async (call) => {
        received = call.function.arguments;
        return "ok";
      },
    });
    expect(JSON.parse(received)).toEqual({ query: "logseq", limit: 5 });
  });

  it("returns a validation error instead of calling a tool with missing fields", async () => {
    const execTool = vi.fn(async () => "ok");
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "find logseq" }],
      tools: [searchSpec],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search_graph", arguments: "{}" },
          },
        ],
      }),
      execTool,
    });
    expect(execTool).not.toHaveBeenCalled();
    const toolMessage = loop.messages.find((m) => m.role === "tool");
    expect(toolMessage?.content).toContain('missing required "query"');
    expect(toolMessage?.content).toContain("Expected: query: string (required)");
  });

  it("compacts long tool results before returning them to the model", async () => {
    const raw = JSON.stringify({
      blocks: Array.from({ length: 50 }, (_, i) => ({
        uuid: `u${i}`,
        content: "x".repeat(2000),
      })),
    });
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "find logseq" }],
      tools: [],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search_graph", arguments: "{}" },
          },
        ],
      }),
      execTool: async () => raw,
    });
    const toolMessage = loop.messages.find((m) => m.role === "tool")!;
    expect(toolMessage.content!.length).toBeLessThan(raw.length);
    expect(toolMessage.content).toContain("more items");
    expect(toolMessage.content).toContain("truncated");
    expect(() => JSON.parse(toolMessage.content!)).not.toThrow();
  });

  it("keeps a get_block full=true read verbatim", async () => {
    const content = "z".repeat(5000);
    const raw = JSON.stringify({ uuid: "u1", content });
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "read the block" }],
      tools: [],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: {
              name: "get_block",
              arguments: '{"uuid":"u1","full":true}',
            },
          },
        ],
      }),
      execTool: async () => raw,
    });
    const toolMessage = loop.messages.find((m) => m.role === "tool")!;
    expect(JSON.parse(toolMessage.content!)).toEqual({ uuid: "u1", content });
    expect(toolMessage.content).not.toContain("truncated");
  });

  it("still compacts a get_block call without full=true", async () => {
    const raw = JSON.stringify({ uuid: "u1", content: "z".repeat(5000) });
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "read the block" }],
      tools: [],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "get_block", arguments: '{"uuid":"u1"}' },
          },
        ],
      }),
      execTool: async () => raw,
    });
    const toolMessage = loop.messages.find((m) => m.role === "tool")!;
    expect(toolMessage.content).toContain("truncated");
  });

  it("detects repeated tool calls and forces a final answer", async () => {
    const events: ToolLoopEvent[] = [];
    const execTool = vi.fn(async () => "same result");
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "find logseq" }],
      tools: [],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search_graph", arguments: '{"query":"x"}' },
          },
        ],
      }),
      sendFinal: async () => ({ content: "Here is what I found", toolCalls: [] }),
      execTool,
      onEvent: (event) => events.push(event),
    });
    expect(execTool).toHaveBeenCalledTimes(2);
    expect(loop.repeated).toBe(true);
    expect(loop.roundsExhausted).toBe(false);
    expect(loop.content).toBe("Here is what I found");
    expect(events.some((event) => event.type === "repeat")).toBe(true);
    expect(loop.messages.at(-1)?.content).toContain("Stop using tools");
  });

  it("stops after rounds without any new call and wraps up", async () => {
    const events: ToolLoopEvent[] = [];
    const execTool = vi.fn(async () => "ok");
    // Missing required "query": the call never executes, so no round makes
    // progress and the model never trips the identical-call repeat detector.
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "find logseq" }],
      tools: [searchSpec],
      send: async () => ({
        content: "",
        toolCalls: [
          {
            id: "c1",
            type: "function",
            function: { name: "search_graph", arguments: "{}" },
          },
        ],
      }),
      sendFinal: async () => ({ content: "Partly done", toolCalls: [] }),
      execTool,
      onEvent: (event) => events.push(event),
    });
    expect(execTool).not.toHaveBeenCalled();
    expect(loop.stalled).toBe(true);
    expect(loop.repeated).toBe(false);
    expect(loop.roundsExhausted).toBe(false);
    expect(loop.content).toBe("Partly done");
    expect(events.some((event) => event.type === "stall")).toBe(true);
    expect(loop.messages.at(-1)?.content).toContain("added nothing new");
  });

  it("keeps looping while rounds bring new calls", async () => {
    const execTool = vi.fn(async () => "ok");
    let sends = 0;
    const loop = await runToolLoop({
      messages: [{ role: "user", content: "work" }],
      tools: [],
      send: async () => {
        sends += 1;
        if (sends > 4) return { content: "done", toolCalls: [] };
        // rounds: A, A (seen), B (new), B (seen) — progress resets the
        // counter, so the loop must not stop even though half the rounds
        // repeated an earlier call.
        const value = sends <= 2 ? 1 : 2;
        return {
          content: "",
          toolCalls: [
            {
              id: `c${sends}`,
              type: "function",
              function: { name: "t", arguments: JSON.stringify({ i: value }) },
            },
          ],
        };
      },
      execTool,
    });
    expect(execTool).toHaveBeenCalledTimes(4);
    expect(loop.stalled).toBe(false);
    expect(loop.repeated).toBe(false);
    expect(loop.roundsExhausted).toBe(false);
    expect(loop.content).toBe("done");
    expect(loop.iterations).toBe(5);
  });
});
