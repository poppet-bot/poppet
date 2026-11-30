import { open, unlink } from "node:fs/promises";

export const createServiceFile = async (path: string, contents: string) => {
  const file = await open(path, "wx", 0o600);

  try {
    await file.writeFile(contents);
    await file.sync();
    await file.close();
  } catch (cause) {
    await file.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw cause;
  }
};
