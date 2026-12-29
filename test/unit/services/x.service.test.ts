import { afterEach, describe, expect, it, vi } from "vitest";
import { XService } from "../../../src/services/x.service";

const FIXED_PARAMS = {
  oauth_consumer_key: "consumerKey123",
  oauth_nonce: "nonce123",
  oauth_signature_method: "HMAC-SHA1",
  oauth_timestamp: "1700000000",
  oauth_token: "accessToken123",
  oauth_version: "1.0",
};

describe("XService.generateSignature (OAuth 1.0a HMAC-SHA1)", () => {
  it("matches a known-good signature for fixed inputs", async () => {
    const signature = await XService.generateSignature(
      "POST",
      "https://api.twitter.com/2/tweets",
      FIXED_PARAMS,
      "consumerSecret456",
      "accessSecret456"
    );
    expect(signature).toBe("megkeM982V59AHEJdDP1VKA4C1o=");
  });

  it("changes when a param value changes", async () => {
    const baseline = await XService.generateSignature(
      "POST",
      "https://api.twitter.com/2/tweets",
      FIXED_PARAMS,
      "consumerSecret456",
      "accessSecret456"
    );
    const tampered = await XService.generateSignature(
      "POST",
      "https://api.twitter.com/2/tweets",
      { ...FIXED_PARAMS, oauth_nonce: "tampered-nonce" },
      "consumerSecret456",
      "accessSecret456"
    );
    expect(tampered).not.toBe(baseline);
  });
});

describe("XService.postStreamTweet hashtag", () => {
  const env = {
    X_CONSUMER_KEY: "ck",
    X_CONSUMER_SECRET: "cs",
    X_ACCESS_TOKEN: "at",
    X_ACCESS_SECRET: "as",
  } as unknown as Env;

  async function tweetFor(gameName: string): Promise<string> {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    await XService.postStreamTweet(env, "title", "https://twitch.tv/aki", gameName);
    return (JSON.parse(fetchMock.mock.calls[0][1].body as string) as { text: string }).text;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("removes symbols that would cut the hashtag short", async () => {
    expect(await tweetFor("Fatal Fury: City of the Wolves")).toContain("\n#FatalFuryCityoftheWolves\n");
  });

  it("keeps Japanese characters including the long vowel mark", async () => {
    expect(await tweetFor("モンスターハンター・ワイルズ")).toContain("\n#モンスターハンターワイルズ\n");
  });

  it("converts numerals that X does not accept in hashtags", async () => {
    expect(await tweetFor("ファイナルファンタジーⅦ リメイク")).toContain("\n#ファイナルファンタジーVIIリメイク\n");
  });

  it("drops trademark symbols instead of turning them into letters", async () => {
    expect(await tweetFor("NieR:Automata™")).toContain("\n#NieRAutomata\n");
  });

  it("omits a hashtag made only of digits", async () => {
    expect(await tweetFor("1942")).not.toContain("#");
  });

  it("omits the hashtag when nothing usable remains", async () => {
    expect(await tweetFor("!?")).not.toContain("#");
  });
});
