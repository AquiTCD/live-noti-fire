import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../../src/index";
import { GuildRepository } from "../../../src/repositories/guild.repository";
import { userRepository } from "../../../src/repositories/user.repository";
import { TwitchService } from "../../../src/services/twitch.service";

const SECRET = "sub-secret";
const BROADCASTER = "111";

const testEnv = {
  KV: env.KV,
  DISCORD_CLIENT_ID: "discord-client",
  DISCORD_CLIENT_SECRET: "discord-secret",
  DISCORD_BOT_TOKEN: "bot-token",
  DISCORD_PUBLIC_KEY: "public-key",
  DISCORD_ALLOWED_GUILD_IDS: "",
  TWITCH_CLIENT_ID: "twitch-client",
  TWITCH_CLIENT_SECRET: "twitch-secret",
  TWITCH_SUBSCRIPTION_SECRET: SECRET,
  TWITCH_CALLBACK_URL: "https://example.workers.dev/twitch/webhooks",
  X_CONSUMER_KEY: "ck",
  X_CONSUMER_SECRET: "cs",
  X_ACCESS_TOKEN: "at",
  X_ACCESS_SECRET: "as",
  X_TARGET_TWITCH_ID: BROADCASTER,
};

const stream = {
  id: "stream-1",
  user_id: BROADCASTER,
  user_name: "Aki",
  game_name: "Apex Legends",
  title: "live title",
  thumbnail_url: "https://example.com/{width}x{height}.jpg",
  started_at: "2026-12-28T06:58:43Z",
  tags: ["FPS"],
};

const channel = {
  broadcaster_name: "Aki",
  game_name: "Apex Legends",
  title: "channel title",
  tags: ["FPS"],
};

let streamResponses: unknown[][];
let channelData: unknown[];
let xStatus: number;
let tweets: string[];
let discordPosts: { content: string; embeds: Array<{ title: string; image?: unknown }> }[];
let delays: number[];
let tasks: Promise<unknown>[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const fetchMock = async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("oauth2/token")) return json({ access_token: "tok", expires_in: 3600 });
  if (url.includes("/helix/streams")) return json({ data: streamResponses.shift() ?? [] });
  if (url.includes("/helix/channels")) return json({ data: channelData });
  if (url.includes("/2/tweets")) {
    tweets.push((JSON.parse(init!.body as string) as { text: string }).text);
    return json({}, xStatus);
  }
  if (url.endsWith("/messages") && init?.method === "POST") {
    const body = JSON.parse(init.body as string);
    if (body.embeds) discordPosts.push(body);
    return json({ id: "message-1" });
  }
  return json({ id: "other", name: "other" });
};

async function sendEvent(type: "stream.online" | "stream.offline", streamId = "stream-1") {
  const body = JSON.stringify({
    subscription: { id: "sub1", type, condition: { broadcaster_user_id: BROADCASTER } },
    event: { id: streamId, broadcaster_user_id: BROADCASTER, broadcaster_user_login: "aki" },
  });
  const messageId = "msg-1";
  const timestamp = "2026-12-28T06:58:43Z";
  const signature = await TwitchService.computeHmac(messageId + timestamp + body, SECRET);

  return app.request(
    "/twitch/webhooks",
    {
      method: "POST",
      body,
      headers: {
        "Twitch-Eventsub-Message-Id": messageId,
        "Twitch-Eventsub-Message-Timestamp": timestamp,
        "Twitch-Eventsub-Message-Signature": `sha256=${signature}`,
        "Twitch-Eventsub-Message-Type": "notification",
      },
    },
    testEnv,
    { waitUntil: (task: Promise<unknown>) => void tasks.push(task), passThroughOnException: () => {}, props: {} }
  );
}

const drain = () => Promise.all(tasks);
const activeFlag = () => env.KV.get(`active_streams:${BROADCASTER}`);

describe("stream.online notification", () => {
  beforeEach(async () => {
    const list = await env.KV.list();
    await Promise.all(list.keys.map((k) => env.KV.delete(k.name)));
    await userRepository.register(env.KV, BROADCASTER, "discord-1", "guild-1");
    await GuildRepository.setNotifyChannel(env.KV, "guild-1", "channel-1");

    streamResponses = [];
    channelData = [channel];
    xStatus = 201;
    tweets = [];
    discordPosts = [];
    delays = [];
    tasks = [];
    vi.stubGlobal("fetch", vi.fn(fetchMock));
    vi.spyOn(TwitchService, "sleep").mockImplementation(async (ms) => void delays.push(ms));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("notifies X and Discord without waiting when the stream is already visible", async () => {
    streamResponses = [[stream]];

    expect((await sendEvent("stream.online")).status).toBe(200);
    await drain();

    expect(delays).toEqual([]);
    expect(tweets).toHaveLength(1);
    expect(tweets[0]).toContain("live title");
    expect(discordPosts).toHaveLength(1);
  });

  it("retries when the stream is not visible yet", async () => {
    streamResponses = [[], [stream]];

    await sendEvent("stream.online");
    await drain();

    expect(delays).toEqual([3000]);
    expect(tweets).toHaveLength(1);
    expect(discordPosts).toHaveLength(1);
    expect(discordPosts[0].embeds[0].image).toBeDefined();
  });

  it("falls back to channel information after all retries", async () => {
    await sendEvent("stream.online");
    await drain();

    expect(delays).toEqual([3000, 6000, 12000]);
    expect(tweets).toHaveLength(1);
    expect(tweets[0]).toContain("channel title");
    expect(discordPosts).toHaveLength(1);
    expect(discordPosts[0].embeds[0].title).toBe("channel title");
    expect(discordPosts[0].embeds[0].image).toBeUndefined();
  });

  it("logs an error and sends nothing when the channel lookup also fails", async () => {
    channelData = [];
    const errorLog = vi.spyOn(console, "error");

    await sendEvent("stream.online");
    await drain();

    expect(tweets).toEqual([]);
    expect(discordPosts).toEqual([]);
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining(BROADCASTER));
  });

  it("responds 200 before the retry wait finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(TwitchService, "sleep").mockImplementation(() => gate);
    streamResponses = [[], [stream]];

    const res = await sendEvent("stream.online");

    expect(res.status).toBe(200);
    expect(discordPosts).toEqual([]);
    release();
    await drain();
    expect(discordPosts).toHaveLength(1);
  });

  it("notifies only once when the same event is redelivered", async () => {
    streamResponses = [[stream], [stream]];

    await sendEvent("stream.online");
    await sendEvent("stream.online");
    await drain();

    expect(tweets).toHaveLength(1);
    expect(discordPosts).toHaveLength(1);
  });

  it("does not leave the active flag behind when the stream ends during the wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(TwitchService, "sleep").mockImplementation(() => gate);
    streamResponses = [[], [stream]];

    await sendEvent("stream.online");
    await sendEvent("stream.offline");
    release();
    await drain();

    expect(await activeFlag()).toBeNull();
  });

  it("notifies only once when the stream restarts during the wait", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let waiting!: () => void;
    const sleeping = new Promise<void>((resolve) => (waiting = resolve));
    vi.spyOn(TwitchService, "sleep").mockImplementation(() => {
      waiting();
      return gate;
    });
    const restarted = { ...stream, id: "stream-2" };
    streamResponses = [[], [restarted], [restarted]];

    await sendEvent("stream.online", "stream-1");
    await sleeping;
    await sendEvent("stream.offline");
    await sendEvent("stream.online", "stream-2");
    await tasks[1];
    release();
    await drain();

    expect(tweets).toHaveLength(1);
    expect(discordPosts).toHaveLength(1);
  });

  it("still notifies Discord when posting to X fails", async () => {
    streamResponses = [[stream]];
    xStatus = 403;

    await sendEvent("stream.online");
    await drain();

    expect(discordPosts).toHaveLength(1);
  });
});
