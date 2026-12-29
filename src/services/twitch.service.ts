interface TwitchStreamInfo {
  id: string;
  user_id: string;
  user_name: string;
  game_name: string;
  title: string;
  thumbnail_url: string;
  started_at: string;
  tags: string[];
}

interface TwitchStreamResponse {
  data: TwitchStreamInfo[];
}

interface TwitchChannelResponse {
  data: Array<{
    broadcaster_name: string;
    game_name: string;
    title: string;
    tags: string[];
  }>;
}

interface TwitchUserResponse {
  data: Array<{
    id: string;
    login: string;
    display_name: string;
  }>;
}

interface TwitchEventSubResponse {
  data?: {
    id: string;
  };
  error?: string;
}

interface TwitchAuthResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
}

export class TwitchService {
  private static readonly TWITCH_API_URL = "https://api.twitch.tv/helix";
  private static readonly TWITCH_AUTH_URL = "https://id.twitch.tv/oauth2/token";
  private static readonly EVENTSUB_URL = `${this.TWITCH_API_URL}/eventsub/subscriptions`;

  // stream.online の直後は /streams に配信が反映されていないことがある。
  // waitUntil はレスポンス後約30秒で打ち切られるため、合計はそれより短くする。
  private static readonly STREAM_RETRY_DELAYS_MS = [3000, 6000, 12000];

  private static accessToken: string | null = null;
  private static tokenExpiry: number | null = null;

  /**
   * Webhookリクエストの署名を検証
   */
  static async verifyWebhookRequest(
    env: Env,
    messageId: string,
    timestamp: string,
    signature: string,
    body: string
  ): Promise<boolean> {
    try {
      console.log("Verifying webhook request");
      console.log("Headers received:", {
        messageId,
        timestamp,
        signature
      });

      const message = messageId + timestamp + body;
      console.log("Message to sign:", message);

      const secret = env.TWITCH_SUBSCRIPTION_SECRET;
      const computedSignature = `sha256=${
        await this.computeHmac(message, secret)
      }`;

      console.log("Computed signature:", computedSignature);
      console.log("Received signature:", signature);

      const isValid = computedSignature === signature;
      console.log("Signature verification result:", isValid);

      return isValid;
    } catch (error) {
      console.error("Error verifying webhook request:", error);
      return false;
    }
  }

  /**
   * HMAC-SHA256の計算
   */
  static async computeHmac(message: string, secret: string): Promise<string> {
    const encoder = new TextEncoder();
    const keyData = encoder.encode(secret);
    const messageData = encoder.encode(message);

    const cryptoKey = await crypto.subtle.importKey(
      "raw",
      keyData,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const signature = await crypto.subtle.sign(
      "HMAC",
      cryptoKey,
      messageData
    );

    return Array.from(new Uint8Array(signature))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /**
   * TwitchのユーザーIDを取得
   */
  static async getBroadcasterId(env: Env, username: string): Promise<string | null> {
    try {
      const token = await this.getAccessToken(env);
      const response = await fetch(
        `${this.TWITCH_API_URL}/users?login=${username}`,
        {
          headers: {
            "Client-ID": env.TWITCH_CLIENT_ID,
            "Authorization": `Bearer ${token}`,
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Failed to get user data: ${response.statusText}`);
      }

      const data = await response.json() as TwitchUserResponse;

      if (!data.data || data.data.length === 0) {
        return null;
      }

      return data.data[0].id;
    } catch (error) {
      console.error("Error getting broadcaster ID:", error);
      return null;
    }
  }

  /**
   * ストリーム情報を取得
   */
  static async getStreamInfo(env: Env, broadcasterId: string): Promise<TwitchStreamInfo | null> {
    try {
      const token = await this.getAccessToken(env);
      const response = await fetch(
        `${this.TWITCH_API_URL}/streams?user_id=${broadcasterId}`,
        {
          headers: {
            "Client-ID": env.TWITCH_CLIENT_ID,
            "Authorization": `Bearer ${token}`,
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Failed to get stream info: ${response.statusText}`);
      }

      const data = await response.json() as TwitchStreamResponse;

      if (!data.data || data.data.length === 0) {
        return null;
      }

      const streamInfo = data.data[0];

      // サムネイルURLのサイズを400x255に変更
      const thumbnailUrl = streamInfo.thumbnail_url
        .replace('{width}', '400')
        .replace('{height}', '255');

      return {
        ...streamInfo,
        thumbnail_url: thumbnailUrl
      };
    } catch (error) {
      console.error("Error getting stream info:", error);
      return null;
    }
  }

  /**
   * 配信がAPIに反映されるまで、間隔をあけてストリーム情報を取得する
   */
  static async getStreamInfoWithRetry(env: Env, broadcasterId: string): Promise<TwitchStreamInfo | null> {
    for (let attempt = 1; ; attempt++) {
      const streamInfo = await this.getStreamInfo(env, broadcasterId);
      if (streamInfo) {
        console.log(`Got stream info for broadcaster ${broadcasterId} on attempt ${attempt}`);
        return streamInfo;
      }

      const delay = this.STREAM_RETRY_DELAYS_MS[attempt - 1];
      if (delay === undefined) {
        console.warn(`No stream info for broadcaster ${broadcasterId} after ${attempt} attempts`);
        return null;
      }

      await this.sleep(delay);
    }
  }

  static sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * チャンネル情報を取得（配信中でなくても取得できる。サムネイルは無い）
   */
  static async getChannelInfo(env: Env, broadcasterId: string) {
    try {
      const token = await this.getAccessToken(env);
      const response = await fetch(
        `${this.TWITCH_API_URL}/channels?broadcaster_id=${broadcasterId}`,
        {
          headers: {
            "Client-ID": env.TWITCH_CLIENT_ID,
            "Authorization": `Bearer ${token}`,
          },
        }
      );

      if (!response.ok) {
        throw new Error(`Failed to get channel info: ${response.statusText}`);
      }

      const data = await response.json() as TwitchChannelResponse;
      const channel = data.data?.[0];
      if (!channel) {
        return null;
      }

      return {
        user_name: channel.broadcaster_name,
        title: channel.title,
        game_name: channel.game_name,
        tags: channel.tags,
      };
    } catch (error) {
      console.error("Error getting channel info:", error);
      return null;
    }
  }

  private static async getAccessToken(env: Env): Promise<string> {
    // 既存のトークンが有効な場合は再利用
    if (this.accessToken && this.tokenExpiry && Date.now() < this.tokenExpiry) {
      return this.accessToken;
    }

    try {
      const params = new URLSearchParams({
        client_id: env.TWITCH_CLIENT_ID,
        client_secret: env.TWITCH_CLIENT_SECRET,
        grant_type: "client_credentials",
      });

      const response = await fetch(`${this.TWITCH_AUTH_URL}?${params}`, {
        method: "POST",
      });

      if (!response.ok) {
        throw new Error(`Failed to get access token: ${response.statusText}`);
      }

      const data = await response.json() as TwitchAuthResponse;

      // トークンとその有効期限を保存（有効期限の10分前に更新）
      this.accessToken = data.access_token;
      this.tokenExpiry = Date.now() + (data.expires_in - 600) * 1000;

      return this.accessToken;

    } catch (error) {
      console.error("Error getting Twitch access token:", error);
      throw error;
    }
  }

  /**
   * Twitchのストリーム開始/終了イベントをサブスクライブ
   */
  static async subscribeToStreamEvents(env: Env, broadcasterId: string): Promise<boolean> {
    const events = ["stream.online", "stream.offline"];
    const results = await Promise.all(
      events.map(type => this.createEventSubscription(env, broadcasterId, type))
    );

    return results.every(result => result);
  }

  /**
   * 特定のイベントタイプのサブスクリプションを作成
   */
  private static async createEventSubscription(
    env: Env,
    broadcasterId: string,
    type: string
  ): Promise<boolean> {
    try {
      console.log(`Creating subscription for broadcaster ${broadcasterId} with type ${type}`);
      const token = await this.getAccessToken(env);
      const secret = env.TWITCH_SUBSCRIPTION_SECRET;

      const response = await fetch(this.EVENTSUB_URL, {
        method: "POST",
        headers: {
          "Client-ID": env.TWITCH_CLIENT_ID,
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          type,
          version: "1",
          condition: {
            broadcaster_user_id: broadcasterId,
          },
          transport: {
            method: "webhook",
            callback: env.TWITCH_CALLBACK_URL,
            secret: secret,
          },
        }),
      });

      if (response.status === 409) {
        // 別のDiscordサーバーが既に同じ配信者を登録済み。Twitch側のサブスクリプションは
        // broadcaster+typeごとに1つしか存在できないが、通知処理は
        // broadcaster_id -> [guildId, ...] のマッピングで複数ギルドにfan-outする設計なので、
        // 既に存在すること自体は成功として扱ってよい。
        console.log(`Subscription for ${type} already exists for broadcaster ${broadcasterId}, treating as success`);
        return true;
      }

      if (!response.ok) {
        const error = await response.text();
        throw new Error(`Failed to subscribe to ${type}: ${error}`);
      }

      const result = await response.json() as TwitchEventSubResponse;

      if (result.error) {
        throw new Error(`Twitch API error: ${result.error}`);
      }

      console.log(`Successfully subscribed to ${type} events for user ${broadcasterId}`);
      return true;

    } catch (error) {
      console.error(`Failed to subscribe to ${type} events:`, error);
      return false;
    }
  }
}
