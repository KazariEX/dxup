import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { dirname, join } from "pathe";
import type { Nuxt } from "nuxt/schema";
import type { EventMap } from "./types";

const responseRE = /^```json \{(?<key>[^}\n]+)\}\r?\n(?<value>[\s\S]*?)\r?\n```(?:\r?\n|$)/gm;

export async function createEventClient(nuxt: Nuxt) {
  const path = join(nuxt.options.buildDir, "dxup/events.md");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "");

  const fd = await open(path, "r");
  let watcher: FSWatcher;
  try {
    watcher = watch(path);
  }
  catch (err) {
    await fd.close();
    throw err;
  }

  const client = new EventEmitter<EventMap>();
  let decoder = new TextDecoder("utf-8");
  let offset = 0;
  let pending = "";
  let dirty = false;
  let closed = false;
  let drainPromise: Promise<void> | undefined;

  function processPending() {
    responseRE.lastIndex = 0;
    let lastIndex = 0;
    const events: [keyof EventMap, any][] = [];

    for (const match of pending.matchAll(responseRE)) {
      lastIndex = match.index + match[0].length;
      const { key, value } = match.groups!;
      try {
        events.push([key as keyof EventMap, JSON.parse(value)]);
      }
      catch {}
    }

    if (lastIndex > 0) {
      pending = pending.slice(lastIndex);
    }

    for (const [key, data] of events) {
      if (closed) {
        return;
      }
      try {
        client.emit(key, data);
      }
      catch {}
    }
  }

  async function runDrain() {
    try {
      while (dirty) {
        dirty = false;
        if (closed) {
          return;
        }
        const stats = await fd.stat();
        if (closed) {
          return;
        }

        if (stats.size < offset) {
          offset = 0;
          pending = "";
          decoder = new TextDecoder("utf-8");
        }

        if (stats.size > offset) {
          const length = stats.size - offset;
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await fd.read(buffer, 0, length, offset);
          if (closed) {
            return;
          }
          if (bytesRead > 0) {
            offset += bytesRead;
            pending += decoder.decode(buffer.subarray(0, bytesRead), { stream: true });
            processPending();
            if (bytesRead < length) {
              dirty = true;
            }
          }
        }
      }
    }
    catch {}
    finally {
      drainPromise = void 0;
      if (dirty && !closed) {
        drain();
      }
    }
  }

  function drain() {
    if (closed) {
      return;
    }
    dirty = true;
    drainPromise ??= runDrain();
  }

  watcher.on("change", () => {
    drain();
  });
  watcher.on("error", () => {});

  nuxt.hook("close", async () => {
    if (closed) {
      return;
    }
    closed = true;
    watcher.close();
    await drainPromise;
    await fd.close();
  });

  return client;
}
