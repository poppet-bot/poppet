const collectBytes = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
  signal?: AbortSignal,
): Promise<Uint8Array> => {
  signal?.throwIfAborted();
  const reader = stream.getReader();

  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };

  signal?.addEventListener("abort", abort, { once: true });
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;

  try {
    while (true) {
      const item = await reader.read();

      signal?.throwIfAborted();

      if (item.done) {
        break;
      }

      bytes += item.value.byteLength;

      if (bytes > maxBytes) {
        throw tooLarge();
      }

      chunks.push(item.value);
    }

    return new Uint8Array(Buffer.concat(chunks));
  } finally {
    signal?.removeEventListener("abort", abort);

    if (!signal?.aborted) {
      await reader.cancel().catch(() => undefined);
    }

    reader.releaseLock();
  }
};

export const readBounded: (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
  signal: AbortSignal,
) => Promise<Uint8Array> = collectBytes;

export const readBoundedText = async (
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  tooLarge: () => Error,
  signal: AbortSignal,
): Promise<string> =>
  new TextDecoder("utf-8", { fatal: true }).decode(
    await readBounded(stream, maxBytes, tooLarge, signal),
  );

export const readProcessText = async (
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  pipe: "stdout" | "stderr",
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> =>
  new TextDecoder("utf-8", { fatal: true }).decode(
    await collectBytes(child[pipe], maxBytes, tooLarge),
  );
