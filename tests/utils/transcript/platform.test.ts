import { describe, it, expect } from "vitest";
import {
  detectVideoPlatform,
  extractKalturaIds,
  extractYouTubeVideoId,
} from "../../../src/utils/transcript/platform.js";

describe("detectVideoPlatform", () => {
  it("recognizes Kaltura by hostname", () => {
    expect(detectVideoPlatform("https://cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php")).toBe("kaltura");
  });

  it("recognizes a school's own Kaltura (KAF) front end by entry/partner query params", () => {
    expect(
      detectVideoPlatform("https://boilercast.purdue.edu/browseandembed/index/media/entry_id/1_abc123/wid/_456")
    ).toBe("kaltura");
  });

  it("recognizes youtube.com and youtu.be", () => {
    expect(detectVideoPlatform("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("youtube");
    expect(detectVideoPlatform("https://youtu.be/dQw4w9WgXcQ")).toBe("youtube");
  });

  it("recognizes panopto, yuja, echo360, and vimeo", () => {
    expect(detectVideoPlatform("https://purdue.hosted.panopto.com/Panopto/Pages/Viewer.aspx?id=1")).toBe("panopto");
    expect(detectVideoPlatform("https://school.yuja.com/V/Video?v=1")).toBe("yuja");
    expect(detectVideoPlatform("https://echo360.org/media/1/public")).toBe("echo360");
    expect(detectVideoPlatform("https://vimeo.com/12345")).toBe("vimeo");
  });

  it("returns unknown for an unrecognized or unparseable URL", () => {
    expect(detectVideoPlatform("https://example.edu/course/page.html")).toBe("unknown");
    expect(detectVideoPlatform("not a url")).toBe("unknown");
  });

  it("does not misclassify lookalike hostnames as the real platform", () => {
    expect(detectVideoPlatform("https://fakeyoutube.com/watch?v=dQw4w9WgXcQ")).toBe("unknown");
    expect(detectVideoPlatform("https://evil-youtube.com/watch?v=dQw4w9WgXcQ")).toBe("unknown");
    expect(detectVideoPlatform("https://notreallykaltura.com/embed")).toBe("unknown");
    expect(detectVideoPlatform("https://fakepanopto.example.com/Panopto/Pages/Viewer.aspx?id=1")).toBe("unknown");
    expect(detectVideoPlatform("https://notyuja.com/V/Video?v=1")).toBe("unknown");
    expect(detectVideoPlatform("https://fakeecho360.com/media/1/public")).toBe("unknown");
    expect(detectVideoPlatform("https://vimeofake.com/12345")).toBe("unknown");
  });
});

describe("extractKalturaIds", () => {
  it("reads the partner ID from a hosted KAF host when the URL has none (#281)", () => {
    expect(extractKalturaIds("https://983291-6.kaf.kaltura.com/browseandembed/index/media/entryid/1_rwlac4e9/showTitle/false/")).toEqual({
      partnerId: "983291",
      entryId: "1_rwlac4e9",
    });
    expect(extractKalturaIds("https://123456.kaf.kaltura.com/browseandembed/index/media/entryid/1_abc/")).toEqual({
      partnerId: "123456",
      entryId: "1_abc",
    });
  });

  it("doesn't take a partner ID from a host that only looks like hosted KAF", () => {
    expect(extractKalturaIds("https://123456-6.kaf.kaltura.com.evil.example/browseandembed/index/media/entryid/1_abc/")).toBeNull();
    expect(extractKalturaIds("https://123456-6.kaf.example.edu/browseandembed/index/media/entryid/1_abc/")).toBeNull();
    expect(extractKalturaIds("https://kaf.kaltura.com/browseandembed/index/media/entryid/1_abc/")).toBeNull();
  });

  it("still prefers a wid in the URL over the host", () => {
    expect(extractKalturaIds("https://983291-6.kaf.kaltura.com/browseandembed/index/media/entryid/1_abc/wid/_555")?.partnerId).toBe("555");
  });

  it.each([
    ["entry_id and wid from an mwEmbedFrame-style URL", "cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php?wid=_123456&entry_id=1_abcdefg", "123456", "1_abcdefg"],
    ["a partner_id query param without the underscore prefix", "mediaspace.kaltura.com/embed?entryId=1_xyz&partner_id=789", "789", "1_xyz"],
    ["entry ID from a /media/t/ path segment", "mediaspace.kaltura.com/media/t/1_abc999?partnerId=555", "555", "1_abc999"],
  ])("reads %s", (_, url, partnerId, entryId) => {
    expect(extractKalturaIds("https://" + url)).toEqual({ partnerId, entryId });
  });

  it("returns null when either ID is missing", () => {
    expect(extractKalturaIds("https://cdnapisec.kaltura.com/html5/html5lib/v2.9/mwEmbedFrame.php")).toBeNull();
    expect(extractKalturaIds("not a url")).toBeNull();
  });
});

describe("extractYouTubeVideoId", () => {
  it.each([
    ["v= param from a watch URL", "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s"],
    ["path segment from a youtu.be short link", "https://youtu.be/dQw4w9WgXcQ"],
    ["path segment from an /embed/ URL", "https://www.youtube.com/embed/dQw4w9WgXcQ"],
  ])("reads the %s", (_, url) => {
    expect(extractYouTubeVideoId(url)).toBe("dQw4w9WgXcQ");
  });

  it("returns null for a non-YouTube or unparseable URL", () => {
    expect(extractYouTubeVideoId("https://vimeo.com/12345")).toBeNull();
    expect(extractYouTubeVideoId("not a url")).toBeNull();
  });

  it("returns null for a lookalike hostname", () => {
    expect(extractYouTubeVideoId("https://fakeyoutube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(extractYouTubeVideoId("https://evil-youtube.com/watch?v=dQw4w9WgXcQ")).toBeNull();
  });
});

