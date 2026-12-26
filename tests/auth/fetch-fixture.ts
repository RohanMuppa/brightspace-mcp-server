interface RecordedCall {
  url: string;
  init: RequestInit;
}

export function stubFetch(
  answer: { status: number; body: string; location?: string } | { throws: Error },
  includeHeaders = false,
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    if ("throws" in answer) throw answer.throws;
    return {
      status: answer.status,
      text: async () => answer.body,
      ...(includeHeaders && { headers: new Headers(answer.location ? { location: answer.location } : {}) }),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

export const BASE_URL = "https://purdue.brightspace.com";
export const COOKIE_HEADER = "d2lSessionVal=aaa; d2lSecureSessionVal=bbb";

