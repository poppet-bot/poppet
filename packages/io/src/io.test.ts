import { describe, expect, test } from "bun:test";

import { readBounded, readBoundedText } from "#src/io";

const signal = new AbortController().signal;

const tooLarge = () => new Error("Too large");

describe("io.ts", () => {
  test("when chunks split UTF-8 at the exact byte limit, decodes the complete text", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xc3]));
        controller.enqueue(new Uint8Array([0xa9]));
        controller.close();
      },
    });

    expect(await readBoundedText(stream, 2, tooLarge, signal)).toBe("é");
    expect(stream.locked).toBe(false);
    expect(
      await readBounded(new ReadableStream({ start: (c) => c.close() }), 0, tooLarge, signal),
    ).toEqual(new Uint8Array());
  });

  test("when a stream exceeds its limit by one byte, stops and releases the reader even if cancellation rejects", async () => {
    let reads = 0;
    let cancellations = 0;
    let failures = 0;
    const failure = new Error("Limit exceeded");

    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads++;
          controller.enqueue(new Uint8Array([reads]));
        },
        cancel() {
          cancellations++;

          return Promise.reject(new Error("Cancel failed"));
        },
      },
      { highWaterMark: 0 },
    );

    await expect(
      readBounded(
        stream,
        2,
        () => {
          failures++;

          return failure;
        },
        signal,
      ),
    ).rejects.toBe(failure);
    expect(reads).toBe(3);
    expect(cancellations).toBe(1);
    expect(failures).toBe(1);
    expect(stream.locked).toBe(false);
    stream.getReader().releaseLock();
  });

  test("when interrupted while waiting for bytes, cancels the stream and releases the reader", async () => {
    const controller = new AbortController();
    let cancelled = false;

    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });

    const reading = readBoundedText(stream, 2, tooLarge, controller.signal);
    const reason = new Error("Interrupted");
    controller.abort(reason);

    await expect(reading).rejects.toBe(reason);
    expect(cancelled).toBe(true);
    expect(stream.locked).toBe(false);
  });

  test("when reading fails, preserves the failure and releases the reader", async () => {
    const failure = new Error("Read failed");

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(failure);
      },
    });

    await expect(readBounded(stream, 2, tooLarge, signal)).rejects.toBe(failure);
    expect(stream.locked).toBe(false);
  });

  test("when stream bytes are invalid UTF-8, releases the reader and rejects decoding", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0xff]));
        controller.close();
      },
    });

    await expect(readBoundedText(stream, 1, tooLarge, signal)).rejects.toBeInstanceOf(TypeError);
    expect(stream.locked).toBe(false);
  });
});
