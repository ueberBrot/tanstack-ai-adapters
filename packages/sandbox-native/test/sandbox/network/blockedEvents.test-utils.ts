import {
  chat,
  defineChatMiddleware,
  EventType,
  toolDefinition,
} from "@tanstack/ai";
import type { ChatMiddleware, StreamChunk } from "@tanstack/ai";
import { provideSandbox, SandboxCapability } from "@tanstack/ai-sandbox";
import type { SandboxHandle } from "@tanstack/ai-sandbox";
import { fakeText } from "@tanstack/ai/testing";
import { uuidV4Unsafe } from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

const decodeRequest = Schema.decodeUnknownSync(
  Schema.Struct({
    host: Schema.String,
    port: Schema.Int,
    reason: Schema.String,
    sandboxId: Schema.String,
  }),
  { onExcessProperty: "error" }
);

export const inSandbox = (sandbox: SandboxHandle) =>
  defineChatMiddleware({
    name: "in-sandbox",
    provides: [SandboxCapability],
    setup: (run) => {
      provideSandbox(run, sandbox);
    },
  });

export class HeldRun {
  readonly chunks: StreamChunk[] = [];
  readonly #abort = new AbortController();
  readonly #work = Promise.withResolvers<string>();
  readonly #stream: AsyncIterator<StreamChunk>;
  #fails = false;

  constructor(...middleware: ChatMiddleware[]) {
    const adapter = fakeText();

    adapter.setResponses([
      { toolCalls: [{ name: "work" }] },
      () => {
        if (this.#fails) {
          throw new Error("the model failed");
        }

        return { text: "done" };
      },
    ]);

    const work = toolDefinition({
      description: "Works.",
      inputSchema: { properties: {}, type: "object" },
      name: "work",
    }).server(async () => await this.#work.promise);

    this.#stream = chat({
      abortController: this.#abort,
      debug: false,
      messages: [{ content: "Work.", role: "user" }],
      threadId: uuidV4Unsafe(),
      tools: [work],
      adapter,
      middleware,
    })[Symbol.asyncIterator]();
  }

  get events() {
    return this.chunks.flatMap((chunk) =>
      chunk.type === "CUSTOM" && chunk.name === "sandbox.network.blocked"
        ? [decodeRequest(chunk.value)]
        : []
    );
  }

  has(type: EventType) {
    return this.chunks.some((chunk) => chunk.type === type);
  }

  async readUntil(isEnough: () => boolean) {
    if (isEnough()) {
      return;
    }

    const next = await this.#stream.next();

    if (next.done === true) {
      return;
    }

    this.chunks.push(next.value);

    await this.readUntil(isEnough);
  }

  async start() {
    await this.readUntil(() => this.has(EventType.RUN_STARTED));
  }

  async nextEvents(count: number) {
    const wanted = this.events.length + count;

    await this.readUntil(() => this.events.length >= wanted);
  }

  async finish() {
    this.#work.resolve("worked");

    await this.readUntil(() => false);
  }

  async fail() {
    this.#fails = true;

    try {
      await this.finish();
    } catch (error) {
      if (!(error instanceof Error && error.message === "the model failed")) {
        throw error;
      }
    }
  }

  async abort() {
    this.#abort.abort();

    await this.finish();
  }

  async leave() {
    this.#work.resolve("worked");

    await this.#stream.return?.();
  }
}
