import http from "node:http";

/** The first eight bytes of any CFB file, which is how a real .doc begins. */
export function cfbBuffer(): Buffer {
  const buf = Buffer.alloc(2048);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(buf, 0);
  return buf;
}

export function pdfBuffer(padding = 512): Buffer {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(padding)]);
}

export function pdfServer(pdf: Buffer) {
  return http.createServer((req, res) => {
    if (req.url === "/short") {
      // Claims the whole file, sends half of it, then closes the socket.
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": String(pdf.length) });
      res.write(pdf.subarray(0, pdf.length / 2), () => res.socket?.destroy());
    } else if (req.url === "/whole") {
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": String(pdf.length) });
      res.end(pdf);
    } else {
      // No Content-Length (chunked): nothing to compare against.
      res.writeHead(200, { "Content-Type": "application/pdf" });
      res.end(pdf);
    }
  });
}

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** A PDF body of exactly `megabytes` MiB, produced a chunk at a time (including a partial last chunk). */
export function largePdfStream(megabytes: number): ReadableStream<Uint8Array> {
  const chunk = new Uint8Array(1024 * 1024);
  const totalBytes = megabytes * chunk.length;
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new RangeError("PDF stream size must be a non-negative whole byte count");
  }
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      const length = Math.min(chunk.length, totalBytes - sent);
      if (length === 0) return controller.close();
      const body = sent === 0 ? Buffer.concat([Buffer.from("%PDF-1.4\n"), chunk.subarray(9)]) : chunk;
      controller.enqueue(length === body.length ? body : body.subarray(0, length));
      sent += length;
    },
  });
}

export function fileResponse(body: Buffer | ReadableStream<Uint8Array>, headers: Record<string, string>) {
  return new Response(Buffer.isBuffer(body) ? toArrayBuffer(body) : body, { status: 200, headers });
}
