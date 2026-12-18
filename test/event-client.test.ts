import { Buffer } from "node:buffer";
import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "pathe";
import { afterEach, describe, expect, it } from "vitest";
import type { Nuxt } from "nuxt/schema";
import { createEventClient } from "../packages/nuxt/src/event/client";
import type { EventMap } from "../packages/nuxt/src/event/types";

type RenamePayload = EventMap["components:rename"][0];

function formatBlock(key: string, data: unknown) {
  return `\`\`\`json {${key}}\n${JSON.stringify(data, null, 2)}\n\`\`\`\n`;
}

function createMockNuxt(buildDir: string) {
  const closeHooks: (() => Promise<void> | void)[] = [];
  const nuxt = {
    options: { buildDir },
    hook(name: string, fn: () => Promise<void> | void) {
      if (name === "close") {
        closeHooks.push(fn);
      }
    },
  } as unknown as Nuxt;

  async function close() {
    for (const fn of closeHooks) {
      await fn();
    }
  }

  return { nuxt, close };
}

function waitForCount<T>(items: T[], count: number, timeoutMs = 2000) {
  return new Promise<T[]>((resolve, reject) => {
    if (items.length >= count) {
      resolve(items);
      return;
    }
    const deadline = Date.now() + timeoutMs;
    const interval = setInterval(() => {
      if (items.length >= count) {
        clearInterval(interval);
        resolve(items);
      }
      else if (Date.now() >= deadline) {
        clearInterval(interval);
        reject(new Error(`Timed out waiting for ${count} events (received ${items.length})`));
      }
    }, 10);
  });
}

describe("createEventClient", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  async function setup() {
    const buildDir = await mkdtemp(join(tmpdir(), "dxup-event-client-"));
    const { nuxt, close } = createMockNuxt(buildDir);
    const client = await createEventClient(nuxt);
    const eventsPath = join(buildDir, "dxup/events.md");

    cleanups.push(async () => {
      await close();
      await rm(buildDir, { recursive: true, force: true });
    });

    return { client, eventsPath, close };
  }

  it("emits parsed events on file append", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const payload: RenamePayload = {
      fileName: "/app/components/Foo.vue",
      references: {
        "/app/pages/index.vue": [{ textSpan: { start: 10, length: 3 } }],
      },
    };
    await appendFile(eventsPath, formatBlock("components:rename", payload));

    await waitForCount(received, 1);
    expect(received).toEqual([payload]);
  });

  it("handles multiple rapid consecutive writes without loss or duplication", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const payloads: RenamePayload[] = Array.from({ length: 10 }, (_, i) => ({
      fileName: `/app/components/Comp${i}.vue`,
      references: {},
    }));

    for (const payload of payloads) {
      await appendFile(eventsPath, formatBlock("components:rename", payload));
    }

    await waitForCount(received, payloads.length);
    expect(received).toEqual(payloads);
  });

  it("handles multiple blocks coalesced in a single write", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const first: RenamePayload = { fileName: "/app/components/First.vue", references: {} };
    const second: RenamePayload = { fileName: "/app/components/Second.vue", references: {} };

    await appendFile(
      eventsPath,
      formatBlock("components:rename", first) + formatBlock("components:rename", second),
    );

    await waitForCount(received, 2);
    expect(received).toEqual([first, second]);
  });

  it("buffers partial writes and split multi-byte UTF-8 chunks until complete", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const sentinel: RenamePayload = {
      fileName: "/app/components/Sentinel.vue",
      references: {},
    };
    const payload: RenamePayload = {
      fileName: "/app/components/组件.vue",
      references: {},
    };
    const raw = Buffer.from(formatBlock("components:rename", payload), "utf-8");
    const splitAt = raw.indexOf(Buffer.from("组件", "utf-8")) + 1;

    await appendFile(
      eventsPath,
      Buffer.concat([
        Buffer.from(formatBlock("components:rename", sentinel), "utf-8"),
        raw.subarray(0, splitAt),
      ]),
    );
    await waitForCount(received, 1);
    expect(received).toEqual([sentinel]);

    await appendFile(eventsPath, raw.subarray(splitAt));

    await waitForCount(received, 2);
    expect(received).toEqual([sentinel, payload]);
  });

  it("ignores empty change events and malformed blocks without stalling", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const now = new Date();
    await utimes(eventsPath, now, now);
    await appendFile(eventsPath, "```json {components:rename}\n{invalid json\n```\n");

    const valid: RenamePayload = { fileName: "/app/components/Valid.vue", references: {} };
    await appendFile(eventsPath, formatBlock("components:rename", valid));

    await waitForCount(received, 1);
    expect(received).toEqual([valid]);
  });

  it("recovers after file truncation and rewrite", async () => {
    const { client, eventsPath } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    const first: RenamePayload = {
      fileName: "/app/components/LongInitialComponentName.vue",
      references: { "/app/pages/index.vue": [{ textSpan: { start: 1, length: 20 } }] },
    };
    await appendFile(eventsPath, formatBlock("components:rename", first));
    await waitForCount(received, 1);

    const afterTruncate: RenamePayload = { fileName: "/a.vue", references: {} };
    await writeFile(eventsPath, formatBlock("components:rename", afterTruncate));
    await waitForCount(received, 2);

    expect(received).toEqual([first, afterTruncate]);
  });

  it("stops emitting after close and tolerates repeated close calls", async () => {
    const { client, eventsPath, close } = await setup();
    const received: RenamePayload[] = [];
    client.on("components:rename", (data) => {
      received.push(data);
    });

    await close();
    await close();

    const payload: RenamePayload = { fileName: "/app/components/AfterClose.vue", references: {} };
    await appendFile(eventsPath, formatBlock("components:rename", payload));

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received).toEqual([]);
  });
});
