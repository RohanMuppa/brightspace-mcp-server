import { describe, it, expect, vi } from "vitest";
import { toolHandler, le, parse } from "./tool-fixtures.js";
import { registerGetVideoTranscript } from "../../src/tools/get-video-transcript.js";
import type { FetchLike } from "../../src/utils/transcript/types.js";
import { resultErrorKind } from "../../src/utils/error-kind.js";

const topic = { courseId: 101, topicId: 55 };
const KALTURA_URL =
  "https://cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php?wid=_123456&entry_id=1_abcdefg";

const KALTURA_WEBVTT = `WEBVTT

00:00:01.000 --> 00:00:04.000
Welcome back to lecture seven.

00:00:04.000 --> 00:00:08.000
Today: pinch-off in a MOSFET.
`;

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function textResponse(body: string) {
  return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
}

/** A fetch stub that answers the Kaltura widget-session/caption-list/serve/media-get sequence. */
function kalturaFetch(overrides: Partial<{ captionAssets: unknown[]; captionText: string; captionList: object }> = {}): FetchLike {
  const captionAssets = overrides.captionAssets ?? [{ id: "cap1", languageCode: "en", isDefault: true }];
  const captionText = overrides.captionText ?? KALTURA_WEBVTT;

  return vi.fn(async (url: string) => {
    if (url.includes("session/action/startWidgetSession")) return jsonResponse({ ks: "widget-ks-token" });
    if (url.includes("caption_captionasset/action/list")) return jsonResponse(overrides.captionList ?? { objects: captionAssets });
    if (url.includes("caption_captionasset/action/serve")) return textResponse(captionText);
    if (url.includes("media/action/get")) return jsonResponse({ name: "Lecture 7", duration: 3000 });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as unknown as FetchLike;
}

function setup(fetchImpl: FetchLike, topicUrl: string | null = KALTURA_URL) {
  const apiClient = {
    origin: "https://purdue.brightspace.com",
    le,
    get: vi.fn(async () => ({ Id: 55, Title: "Lecture 7 recording", Url: topicUrl })),
  };

  return { call: toolHandler(registerGetVideoTranscript, apiClient, fetchImpl), apiClient };
}

function setupPages(topicUrl: string | null, pages: Record<string, string | null>) {
  const { call, apiClient } = setup(kalturaFetch(), topicUrl);
  const getPage = vi.fn(async (path: string) => {
    if (!(path in pages)) throw new Error(`Unexpected getPage: ${path}`);
    return pages[path];
  });
  Object.assign(apiClient, { getPage });
  return { call, getPage };
}

describe("get_video_transcript — Kaltura", () => {
  it("returns the transcript with timestamps, title, and duration for a Kaltura topic", async () => {
    const { call } = setup(kalturaFetch());
    const body = parse(await call({ ...topic }));

    expect(body.hasTranscript).toBe(true);
    expect(body.platform).toBe("kaltura");
    expect(body.title).toBe("Lecture 7");
    expect(body.durationSeconds).toBe(3000);
    expect(body.language).toBe("en");
    expect(body.transcript).toBe(
      "[0:00:01] Welcome back to lecture seven.\n[0:00:04] Today: pinch-off in a MOSFET."
    );
    expect(body.truncated).toBe(false);
  });

  it("explains clearly when the video has no captions, instead of an empty result", async () => {
    const { call } = setup(kalturaFetch({ captionAssets: [] }));
    const result = await call({ ...topic });
    const body = parse(result);

    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/no captions/i);
    expect(result.isError).toBeUndefined();
  });

  it.each([
    { label: "top-level missing entry", captionList: { objectType: "KalturaAPIException", code: "ENTRY_ID_NOT_FOUND", message: "provider diagnostic fixture" }, missing: true },
    { label: "nested list failure", captionList: { error: { code: "CAPTION_LIST_FAILED", message: "provider diagnostic fixture" } }, missing: false },
  ])("keeps $label actionable without returning provider diagnostics", async ({ captionList, missing }) => {
    const { call } = setup(kalturaFetch({ captionList }));
    const result = await call({ ...topic });

    expect(result.isError).toBe(true);
    expect(resultErrorKind(result)).toBe("transport");
    expect(result.content).toHaveLength(2);
    expect(result.content[0].text).toMatch(/^Kaltura rejected the caption list request/);
    expect(result.content[0].text).toContain("Open it in Brightspace directly.");
    if (missing) expect(result.content[0].text).toContain("Entry id not found.");
    expect(JSON.stringify(result)).not.toContain("provider diagnostic fixture");
    expect(JSON.parse(result.content[1].text)).toEqual({
      ...topic,
      videoUrl: KALTURA_URL,
      platform: "kaltura",
      hasTranscript: false,
      reason: "fetch_failed",
      recovery: `Try again in a moment. If it keeps failing, open ${KALTURA_URL} in your browser.`,
    });
  });

  it("pages a long transcript across multiple calls via offset/nextOffset", async () => {
    const { call } = setup(kalturaFetch());

    const first = parse(await call({ ...topic, maxChars: 20 }));
    expect(first.truncated).toBe(true);
    expect(first.transcript).toHaveLength(20);
    expect(first.nextOffset).toBe(20);

    let assembled = first.transcript;
    let offset = first.nextOffset;
    while (offset !== null) {
      const page = parse(await call({ ...topic, maxChars: 20, offset }));
      assembled += page.transcript;
      offset = page.nextOffset;
    }

    expect(assembled).toBe("[0:00:01] Welcome back to lecture seven.\n[0:00:04] Today: pinch-off in a MOSFET.");
  });
});

describe("get_video_transcript — unsupported and unresolved cases", () => {
  it("names the platform when it isn't supported yet", async () => {
    const { call } = setup(kalturaFetch(), null);
    const body = parse(await call({ videoUrl: "https://purdue.hosted.panopto.com/Panopto/Pages/Viewer.aspx?id=1" }));

    expect(body.hasTranscript).toBe(false);
    expect(body.platform).toBe("panopto");
    expect(body.message).toMatch(/Panopto/);
  });

  it("gives a clear message when the content topic has no URL to resolve", async () => {
    const { call } = setup(kalturaFetch(), null);
    const body = parse(await call({ ...topic }));

    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/no URL/i);
  });

  it("requires either videoUrl or courseId+topicId", async () => {
    const { call } = setup(kalturaFetch());
    const result = await call({});
    expect(result.isError).toBe(true);
  });
});

describe("get_video_transcript — Brightspace LTI quickLinks", () => {
  const QUICKLINK = "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=PU-123&srcou=6606";

  function launchPage(body: string) {
    return `<html><body>${body}<script>document.forms[0].submit();</script></body></html>`;
  }

  async function launch(pages: Record<string, string | null>) {
    const { call, getPage } = setupPages(QUICKLINK, pages);
    return { body: parse(await call({ ...topic })), getPage };
  }

  it("follows the LTI launch form to the Kaltura video and returns its transcript", async () => {
    const { body } = await launch({
      [QUICKLINK]: launchPage(
        `<form id="LtiRequestForm" method="post" action="https://cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php?wid=_123456&amp;entry_id=1_abcdefg">` +
          `<input type="hidden" name="lti_version" value="LTI-1p0" /></form>`
      ),
    });

    expect(body.hasTranscript).toBe(true);
    expect(body.platform).toBe("kaltura");
    expect(body.transcript).toBe(
      "[0:00:01] Welcome back to lecture seven.\n[0:00:04] Today: pinch-off in a MOSFET."
    );
  });

  it("takes the Kaltura partner ID from the LTI consumer key when a school's KAF launch URL omits it", async () => {
    const { body } = await launch({
      [QUICKLINK]: launchPage(
        `<form method="post" action="https://kaf.example.edu/browseandembed/index/media/entry_id/1_abcdefg">` +
          `<input type="hidden" name="oauth_consumer_key" value="123456" /></form>`
      ),
    });

    expect(body.hasTranscript).toBe(true);
    expect(body.platform).toBe("kaltura");
  });

  it("follows a quickLink page that frames the Brightspace tool launch", async () => {
    const { body } = await launch({
      [QUICKLINK]: `<html><body><iframe src="/d2l/le/lti/101/toolLaunch/77?topicId=55&amp;x=1"></iframe></body></html>`,
      "/d2l/le/lti/101/toolLaunch/77?topicId=55&x=1": launchPage(
        `<form method="post" action="https://kaf.kaltura.com/browseandembed/index/media/entry_id/1_abcdefg/wid/_123456"></form>`
      ),
    });

    expect(body.hasTranscript).toBe(true);
  });

  // #281: Purdue's BoilerCast, as Brightspace serves it today. The quickLink
  // page renders a <d2l-lti-launch> element (no form, no iframe), and the tool
  // launch it points at is an LTI 1.3 login form to the school's hosted KAF,
  // whose target_link_uri names only the entry. The partner ID is in the host.
  it("follows a d2l-lti-launch element to an LTI 1.3 Kaltura launch and returns the transcript (#281)", async () => {
    const toolLaunch = "/d2l/le/lti/101/toolLaunch/4315971/533620995";
    const { body, getPage } = await launch({
      [QUICKLINK]:
        `<html><body><d2l-lti-launch lti-launch-url="${toolLaunch}" inside-page="true" link-title="Lecture 1" style="line-height:0"></d2l-lti-launch>` +
        `<script src="https://s.brightspace.com/lib/bsi/2026.9.217/unbundled/lti-launch.js"></script></body></html>`,
      [toolLaunch]: launchPage(
        `<form method='post' id='LtiRequestForm' name='LtiRequestForm' action='https://123456-6.kaf.kaltura.com/hosted/index/oidc-init' enctype='application/x-www-form-urlencoded'>` +
          `<input type='hidden' name='iss' value='https://purdue.brightspace.com' />` +
          `<input type='hidden' name='login_hint' value='fixture-login-hint' />` +
          `<input type='hidden' name='target_link_uri' value='https://123456-6.kaf.kaltura.com/browseandembed/index/media/entryid/1_abcdefg/showDescription/false/showTitle/false/playerSize/608x342/' />` +
          `<input type='hidden' name='lti_deployment_id' value='fixture-deployment' />` +
          `<input type='hidden' name='client_id' value='fixture-client' />` +
          `<input type='hidden' name='lti_message_hint' value='fixture-message-hint' /></form>`
      ),
    });

    expect(getPage.mock.calls.map(([path]) => path)).toEqual([QUICKLINK, toolLaunch]);
    expect(body.platform).toBe("kaltura");
    expect(body.hasTranscript).toBe(true);
    expect(body.transcript).toContain("Welcome back to lecture seven.");
  });

  it("says the LTI link could not be resolved when the page can't be read with the session cookie", async () => {
    const { body } = await launch({ [QUICKLINK]: null });

    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/LTI link/);
  });

  it("strips D2L session params from the unresolved LTI link's videoUrl and message, but fetches the raw URL (#187)", async () => {
    const sessionLink =
      "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=fixture" +
      "&d2lSessionVal=TEST_SESSION&d2lSecureSessionVal=TEST_SECURE";
    const { call, apiClient } = setup(kalturaFetch(), sessionLink);
    const getPage = vi.fn(async () => null);
    Object.assign(apiClient, { getPage });

    const result = await call({ ...topic });
    const body = parse(result);

    // The authenticated request still uses the URL exactly as Brightspace gave it.
    expect(getPage).toHaveBeenCalledWith(sessionLink);
    expect(result.content[0].text).not.toContain("TEST_SESSION");
    expect(result.content[0].text).not.toContain("TEST_SECURE");
    expect(body.videoUrl).toBe("/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=fixture");
    expect(body.message).toContain("ou=101&type=lti&rcode=fixture");
    expect(body.message).not.toMatch(/d2lSessionVal|d2lSecureSessionVal/i);
  });

  it("says the LTI link could not be resolved, rather than calling it an unsupported platform", async () => {
    const { body } = await launch({
      [QUICKLINK]: launchPage(
        `<form method="post" action="https://tool.example.com/lti/login">` +
          `<input type="hidden" name="login_hint" value="abc" /></form>`
      ),
    });

    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/LTI link/);
    expect(body.message).not.toMatch(/supported video platform/);
  });
});

describe("get_video_transcript — absolute same-origin quickLinks (#190)", () => {
  const PATH = "/d2l/common/dialogs/quickLink/quickLink.d2l?ou=101&type=lti&rcode=FIXTURE";
  const ABSOLUTE = `https://purdue.brightspace.com${PATH}`;
  const LAUNCH =
    `<html><body><form id="LtiRequestForm" method="post" ` +
    `action="https://cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php?wid=_123456&amp;entry_id=1_abcdefg">` +
    `<input type="hidden" name="lti_version" value="LTI-1p0" /></form></body></html>`;

  it("resolves an absolute same-origin quickLink topic URL through the authenticated launch", async () => {
    const { call, getPage } = setupPages(ABSOLUTE, { [PATH]: LAUNCH });
    const body = parse(await call({ ...topic }));

    expect(getPage).toHaveBeenCalledWith(PATH);
    expect(body.hasTranscript).toBe(true);
    expect(body.platform).toBe("kaltura");
  });

  it("resolves an absolute same-origin quickLink passed directly as videoUrl", async () => {
    const { call, getPage } = setupPages(null, { [PATH]: LAUNCH });
    const body = parse(await call({ videoUrl: ABSOLUTE }));

    expect(getPage).toHaveBeenCalledWith(PATH);
    expect(body.hasTranscript).toBe(true);
  });

  it("resolves the relative equivalent the same way", async () => {
    const { call, getPage } = setupPages(PATH, { [PATH]: LAUNCH });
    const body = parse(await call({ ...topic }));

    expect(getPage).toHaveBeenCalledWith(PATH);
    expect(body.hasTranscript).toBe(true);
  });

  it("strips session params from an unresolved absolute quickLink but requests the raw path", async () => {
    const raw = `${ABSOLUTE}&d2lSessionVal=TEST_SESSION`;
    const { call, getPage } = setupPages(raw, { [`${PATH}&d2lSessionVal=TEST_SESSION`]: null });
    const result = await call({ ...topic });
    const body = parse(result);

    expect(getPage).toHaveBeenCalledWith(`${PATH}&d2lSessionVal=TEST_SESSION`);
    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/LTI link/);
    expect(result.content[0].text).not.toContain("TEST_SESSION");
    expect(body.videoUrl).toBe(ABSOLUTE);
  });

  it("follows an absolute same-origin tool launch framed by the quickLink page", async () => {
    const { call } = setupPages(PATH, {
      [PATH]: `<iframe src="https://purdue.brightspace.com/d2l/le/lti/101/toolLaunch/77?topicId=55"></iframe>`,
      "/d2l/le/lti/101/toolLaunch/77?topicId=55": LAUNCH,
    });
    const body = parse(await call({ ...topic }));

    expect(body.hasTranscript).toBe(true);
  });

  it("does not follow a framed /d2l/ link on another origin", async () => {
    const { call, getPage } = setupPages(PATH, {
      [PATH]: `<iframe src="https://purdue.brightspace.com.evil.example/d2l/le/lti/101/toolLaunch/77"></iframe>`,
    });
    const body = parse(await call({ ...topic }));

    expect(getPage).toHaveBeenCalledTimes(1);
    expect(body.hasTranscript).toBe(false);
    expect(body.message).toMatch(/LTI link/);
  });

  it.each([
    ["a lookalike host", `https://purdue.brightspace.com.evil.example${PATH}`],
    ["an http: downgrade", `http://purdue.brightspace.com${PATH}`],
    ["a userinfo trick", `https://purdue.brightspace.com@evil.example${PATH}`],
    ["a different port", `https://purdue.brightspace.com:8443${PATH}`],
    ["a different Brightspace", `https://other.brightspace.com${PATH}`],
  ])("never sends an authenticated request for a quickLink on %s", async (_label, url) => {
    const { call, getPage } = setupPages(url, {});
    const body = parse(await call({ ...topic }));

    expect(getPage).not.toHaveBeenCalled();
    expect(body.hasTranscript).toBe(false);
    expect(body.platform).toBe("unknown");
  });
});

describe("get_video_transcript — YouTube refusals carry an actionable reason (#283)", () => {
  const WATCH_URL = "https://www.youtube.com/watch?v=jZLtbye--sg";
  const BOT_CHECK = { playabilityStatus: { status: "LOGIN_REQUIRED", reason: "Sign in to confirm you're not a bot" } };

  function youtubeFetch(player: unknown, caption = ""): FetchLike {
    return vi.fn(async (url: string) =>
      url.includes("youtubei/v1/player") ? jsonResponse(player) : textResponse(caption)
    ) as unknown as FetchLike;
  }

  const youtube = (player: unknown) => setup(youtubeFetch(player), null).call({ videoUrl: WATCH_URL });

  /** The structured block that follows the human-readable error text. */
  function details(result: any) {
    return JSON.parse(result.content[1].text);
  }

  it("labels a sign-in/bot check as such, with the source URL and a browser recovery path", async () => {
    const result = await youtube(BOT_CHECK);

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/sign-in/i);
    const body = details(result);
    expect(body.reason).toBe("sign_in_required");
    expect(body.platform).toBe("youtube");
    expect(body.videoUrl).toBe(WATCH_URL);
    expect(body.hasTranscript).toBe(false);
    expect(body.recovery).toContain(WATCH_URL);
    expect(body.recovery).toMatch(/Show transcript/);
    // The dev activity log's category (#327).
    expect(resultErrorKind(result)).toBe("providerBlocked");
  });

  it("labels a caption download YouTube blocked as access_blocked, not as missing captions", async () => {
    const tracks = [{ baseUrl: "https://www.youtube.com/api/timedtext?v=vid&exp=xpe&fmt=srv3", languageCode: "en" }];
    const player = { playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: tracks } } };
    const result = await youtube(player);

    expect(result.isError).toBe(true);
    expect(details(result).reason).toBe("access_blocked");
    expect(resultErrorKind(result)).toBe("providerBlocked");
  });

  it("labels a video with no caption tracks as no_captions, still a non-error answer", async () => {
    const player = { playabilityStatus: { status: "OK" }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
    const result = await youtube(player);
    const body = parse(result);

    expect(result.isError).toBeUndefined();
    expect(body.hasTranscript).toBe(false);
    expect(body.reason).toBe("no_captions");
    expect(body.videoUrl).toBe(WATCH_URL);
  });
});
