/** A buffer file-type recognises as a PDF, so the allowlist lets it through. */
export function pdfBuffer(size = 512): Buffer {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(size)]);
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** A PDF body of `megabytes` MB produced a chunk at a time, never whole in memory. */
export function largePdfStream(megabytes: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent === megabytes) return controller.close();
      controller.enqueue(sent === 0 ? Buffer.concat([Buffer.from("%PDF-1.4\n"), chunk.subarray(9)]) : chunk);
      sent += 1;
    },
  });
}

export function fileResponse(body: Buffer | ReadableStream<Uint8Array>, headers: Record<string, string>) {
  return new Response(Buffer.isBuffer(body) ? toArrayBuffer(body) : body, { status: 200, headers });
}
