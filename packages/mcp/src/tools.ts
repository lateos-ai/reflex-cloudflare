// The MCP server: reflex_classify, reflex_decide and reflex_info. A fresh server is
// built for every HTTP request (createMcpHandler's stateless model), so the
// request's mode, and a BYO key with it, never outlives that one request.

import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import contract from "../contract.json";
import info from "./info.generated.json";
import { ENDPOINT_FORMAT, ENDPOINT_HEADER, KEY_HEADER, type Mode } from "./mode";
import { callAdapter, describeTiming, type CallDeps, type CallResult } from "./upstream";

export const COLD_START_NOTE =
  "The first call after the endpoint has been idle can take about 45 s: that is the serverless " +
  "platform starting a GPU container (Reflex itself starts in ~0.4-0.5 s on a T4). Later calls " +
  "on a warm worker take well under a second. Each result shows your wait and the engine's time apart.";

export const HONESTY_RULE =
  "A Runpod serverless cold request is ~42-51 s end to end, mostly the platform; Reflex's own " +
  "process-start-to-first-token is ~0.4-0.5 s on a T4. The engine number is not your wait.";

/// The adapter's limits (sidecar `classify.rs` MAX_LABELS, `systemone.rs` MAX_QUESTIONS).
/// The hosted demo applies tighter ones in its guard.
export const MAX_LABELS = 64;
export const MAX_QUESTIONS = 64;
export const MAX_PROMPT_CHARS = 32_768;
export const MAX_MESSAGES = 32;

export interface ServerOptions {
  mode: Mode;
  deps: CallDeps;
  /// What reflex_info says about the hosted demo.
  hosted: { live: boolean; model: string | null; limits: Record<string, number> | null };
}

const message = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().max(MAX_PROMPT_CHARS),
});

const classifyInput = z
  .object({
    prompt: z
      .string()
      .max(MAX_PROMPT_CHARS)
      .optional()
      .describe("Prompt text, used exactly as given. Set this or `messages`, not both."),
    messages: z
      .array(message)
      .min(1)
      .max(MAX_MESSAGES)
      .optional()
      .describe("Chat messages, rendered with the model's chat template; labels are scored as the start of the reply."),
    labels: z
      .array(z.string().min(1).max(256))
      .min(1)
      .max(MAX_LABELS)
      .describe(
        'Candidate continuations, scored literally. After a prompt ending in a word or colon they usually want a leading space (" yes", not "yes").',
      ),
    temperature: z.number().positive().max(100).optional().describe("Softmax temperature over the label scores (default 1). Changes no label's rank."),
  })
  .refine((v) => (v.prompt === undefined) !== (v.messages === undefined), {
    message: "set exactly one of `prompt` and `messages`",
  });

const question = z.object({
  type: z.enum(["choice", "score", "noul"]).describe("choice: pick an option key; score: a level on a scale; noul: probability of yes."),
  instructions: z.unknown().describe("The question, usually a string."),
  criteria: z
    .unknown()
    .optional()
    .describe("choice: object of option key -> description; score: array of 2+ level descriptions; noul: optional {false, true} descriptions."),
});

const decideInput = z.object({
  state: z.unknown().describe("What the questions are about: a string or any JSON value. Sent to the model as given."),
  questions: z
    .record(z.string().min(1).max(128), question)
    .refine((q) => Object.keys(q).length >= 1, { message: "ask at least one question" })
    .refine((q) => Object.keys(q).length <= MAX_QUESTIONS, { message: `at most ${MAX_QUESTIONS} questions` })
    .describe(
      `An object keyed by question name (at most ${MAX_QUESTIONS}), not an array. Answers come back in the same order; ` +
        'use names that are not plain integers ("q1", not "1"), which JSON parsers reorder.',
    ),
});

const text = (t: string) => ({ type: "text" as const, text: t });

function toolResult(r: CallResult, summary: (body: Record<string, unknown>) => string) {
  if (!r.ok) return { isError: true, content: [text(r.message)] };
  const { timings: _engineTimings, ...result } = r.body;
  const structured = { mode: r.mode, result, timing: r.timing, note: HONESTY_RULE };
  return {
    content: [text(`${summary(result)}\n\n${describeTiming(r.timing)}`), text(JSON.stringify(structured))],
    structuredContent: structured,
  };
}

function classifySummary(body: Record<string, unknown>): string {
  const labels = Array.isArray(body.labels) ? (body.labels as { label?: string; probability?: number }[]) : [];
  const ranked = labels
    .map((l) => `${JSON.stringify(l.label)} ${typeof l.probability === "number" ? l.probability.toFixed(3) : "?"}`)
    .join(", ");
  return `Top label: ${JSON.stringify(body.label)}. Probabilities: ${ranked}.${body.warning ? ` Note: ${body.warning}` : ""}`;
}

function decideSummary(body: Record<string, unknown>): string {
  const answers = (body.answers ?? {}) as Record<string, Record<string, unknown>>;
  const lines = Object.entries(answers).map(([name, a]) => {
    if (a.type === "choice") return `${name}: ${JSON.stringify(a.choice)} (confidence ${Number(a.confidence).toFixed(2)})`;
    if (a.type === "score") return `${name}: score ${Number(a.score).toFixed(2)} (confidence ${Number(a.confidence).toFixed(2)})`;
    if (a.type === "noul") return `${name}: p(yes) ${Number(a.noul).toFixed(3)}`;
    return `${name}: ${JSON.stringify(a)}`;
  });
  return `Answers:\n${lines.join("\n")}`;
}

/// reflex_info's payload: everything but `hosted` is fixed at build time from the
/// pinned engine docs (apps/docs writes info.generated.json; its test checks it).
export function infoPayload(opts: Pick<ServerOptions, "hosted">) {
  return {
    server: { name: contract.name, version: contract.version },
    tools: {
      reflex_classify: "Score candidate labels as continuations of a prompt in one forward pass (POST /v1/classify).",
      reflex_decide: "Typed answers (choice, score, noul) from a decision model (POST /v1/systemone).",
      reflex_info: "This description. Uses no GPU.",
    },
    modes: {
      bring_your_own_endpoint: {
        headers: { [ENDPOINT_HEADER]: ENDPOINT_FORMAT, [KEY_HEADER]: "your Runpod API key" },
        notes: "Calls go to your endpoint and your Runpod bill, not the demo's budget. The key is used for the one upstream call and never logged, stored or echoed. Only Runpod endpoint URLs are accepted.",
        deploy_guide: info.links.deploy_guide,
      },
      hosted_demo: opts.hosted.live
        ? { live: true, model: opts.hosted.model, limits: opts.hosted.limits, notes: "No auth. A small daily GPU budget and a per-address rate limit; identical requests are served from cache." }
        : { live: false, notes: "Not live yet. Use your own endpoint." },
    },
    cold_start: { note: COLD_START_NOTE, rule: HONESTY_RULE },
    models: info.models,
    measurements: info.claims,
    pinned_engine_docs: info.pin,
    links: info.links,
  };
}

export function buildServer(opts: ServerOptions): McpServer {
  const server = new McpServer({ name: contract.name, title: contract.title, version: contract.version });
  const desc = (what: string) => `${what}\n\n${COLD_START_NOTE}`;

  server.registerTool(
    "reflex_classify",
    {
      title: "Classify with Reflex",
      description: desc(
        "Scores each candidate label as a continuation of the prompt, in one forward pass on a GPU, and returns each label's probability (relative to this label set) and the most probable label. Nothing is generated. Labels of different token lengths are not directly comparable; the result says so when that applies.",
      ),
      inputSchema: classifyInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const payload: Record<string, unknown> = { labels: args.labels };
      if (args.prompt !== undefined) payload.prompt = args.prompt;
      if (args.messages !== undefined) payload.messages = args.messages;
      if (args.temperature !== undefined) payload.temperature = args.temperature;
      return toolResult(await callAdapter("/v1/classify", payload, opts.mode, opts.deps), classifySummary);
    },
  );

  server.registerTool(
    "reflex_decide",
    {
      title: "Decide with Reflex",
      description: desc(
        "Answers typed questions about a state with a decision model (lev, OpenJev or Nemotron-3.5-Decision; the endpoint must serve one): `choice` picks an option, `score` rates on a scale, `noul` gives the probability of yes. The request shape is llama.cpp's /v1/systemone.",
      ),
      inputSchema: decideInput,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const payload = { state: args.state ?? null, questions: args.questions };
      return toolResult(await callAdapter("/v1/systemone", payload, opts.mode, opts.deps), decideSummary);
    },
  );

  server.registerTool(
    "reflex_info",
    {
      title: "About Reflex",
      description:
        "Supported models, measured cold-start numbers (each with n, date, GPU and source), how to use your own endpoint, and links. Uses no GPU and answers instantly.",
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const payload = infoPayload(opts);
      return { content: [text(JSON.stringify(payload, null, 2))], structuredContent: payload };
    },
  );

  return server;
}
