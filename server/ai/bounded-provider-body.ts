export async function readBoundedProviderBody(
  response: Response,
  providerLabel: string,
  limit: number
): Promise<Buffer> {
  const declared = Number(response.headers?.get?.("content-length") || "0");
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${providerLabel} response exceeds size cap`);
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > limit) {
          void reader.cancel().catch(() => undefined);
          throw new Error(`${providerLabel} response exceeds size cap`);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const arrayBuffer = await response.arrayBuffer();
  if (arrayBuffer.byteLength > limit) {
    throw new Error(`${providerLabel} response exceeds size cap`);
  }
  return Buffer.from(arrayBuffer);
}
