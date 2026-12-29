import type { Context } from "hono";
import { userRepository } from "../repositories/user.repository";
import { GuildRepository } from "../repositories/guild.repository";
import { DiscordService } from "../services/discord.service";
import { NotificationRepository } from "../repositories/notification.repository";
import { TwitchService } from "../services/twitch.service";
import { ActiveStreamRepository } from "../repositories/active-stream.repository";
import { XService } from "../services/x.service";
import { XPostHistoryRepository } from "../repositories/x-post-history.repository";
import { buildStreamEmbed, matchesNotificationRules } from "../utils/stream-notification";

interface StreamEvent {
  subscription: {
    id: string;
    type: string;
    version: string;
    status: string;
    condition: {
      broadcaster_user_id: string;
    };
    transport: {
      method: string;
      callback: string;
    };
    created_at: string;
  };
  event: {
    id?: string; // stream.online のみ（配信ID）
    broadcaster_user_id: string;
    broadcaster_user_login: string;
    broadcaster_user_name: string;
    type?: string;
    started_at?: string;
  };
}

type AppContext = Context<{ Bindings: Env }>;

export class TwitchController {
  /**
   * Webhookエンドポイントの処理
   */
  static async handleWebhook(c: AppContext) {
    const env = c.env;
    const kv = env.KV;
    try {
      // Twitchからのリクエストヘッダーを取得
      const messageId = c.req.header("Twitch-Eventsub-Message-Id");
      const timestamp = c.req.header("Twitch-Eventsub-Message-Timestamp");
      const signature = c.req.header("Twitch-Eventsub-Message-Signature");
      const messageType = c.req.header("Twitch-Eventsub-Message-Type");

      if (!messageId || !timestamp || !signature || !messageType) {
        console.error("Missing required Twitch headers");
        return c.json({ error: "Missing required headers" }, 400);
      }

      // リクエストボディを取得
      const rawBody = await c.req.text();
      const payload = JSON.parse(rawBody);

      console.log("Received Twitch webhook:", messageType);

      // Verificationリクエストの処理
      if (messageType === "webhook_callback_verification") {
        console.log("Received verification request");
        return new Response(payload.challenge, {
          status: 200,
          headers: {
            "Content-Type": "text/plain"
          }
        });
      }

      // 通知とRevocationの場合の処理
      if (messageType === "notification" || messageType === "revocation") {
        const streamPayload = payload as StreamEvent;
        console.log("Received webhook payload:", {
          type: messageType,
          subscriptionType: streamPayload.subscription.type,
          subscriptionId: streamPayload.subscription.id,
          event: streamPayload.event
        });

        // リクエストの署名を検証
        const isValid = await TwitchService.verifyWebhookRequest(
          env,
          messageId,
          timestamp,
          signature,
          rawBody
        );

        if (!isValid) {
          console.error("Invalid webhook signature");
          return c.json({ error: "Invalid signature" }, 401);
        }

        // Revocationの場合は処理を終了
        if (messageType === "revocation") {
          console.log(`Subscription revoked: ${streamPayload.subscription.id}`);
          return c.json({ message: "Revocation processed" }, 200);
        }

        // 以降は通知処理
        const broadcasterId = streamPayload.subscription.condition.broadcaster_user_id;
        const streamUrl = `https://twitch.tv/${streamPayload.event.broadcaster_user_login}`;

        // ブロードキャスターに関連付けられたギルドを取得
        const guildIds = await userRepository.getGuildsByTwitchId(kv, broadcasterId);
        if (!guildIds || guildIds.length === 0) {
          console.log(`No guilds found for broadcaster ${broadcasterId}`);
          return c.json({ message: "No guilds found" }, 200);
        }

        if (streamPayload.subscription.type === "stream.online") {
          // すでに配信中なら通知しない
          const isActive = await ActiveStreamRepository.isActive(kv, broadcasterId);
          if (isActive) {
            console.log(`Already notified for broadcaster ${broadcasterId}`);
            return c.json({ message: "Already notified" }, 200);
          }

          // 配信中として記録
          // (待機後に書くと、待機中の stream.offline より後になりフラグが残る)
          const streamId = streamPayload.event.id!;
          await ActiveStreamRepository.setActive(kv, broadcasterId, streamId);

          // Twitchには先に応答し、通知はバックグラウンドで行う
          c.executionCtx.waitUntil(
            TwitchController.notifyStreamOnline(env, broadcasterId, streamId, streamUrl, guildIds)
          );
        } else if (streamPayload.subscription.type === "stream.offline") {
          // 配信中フラグを無条件で削除（offlineイベント時はstreamInfoがnullになるため）
          await ActiveStreamRepository.deleteActive(kv, broadcasterId);

          // 各ギルドの通知メッセージにリアクションを追加
          const reactionPromises = guildIds.map(async (guildId) => {
            try {
              // 保存された通知メッセージの情報を取得
              const notification = await NotificationRepository.getNotification(kv, broadcasterId, guildId);
              if (!notification) {
                console.log(`No notification found for broadcaster ${broadcasterId} in guild ${guildId}`);
                return;
              }

              // メッセージに配信終了のリアクションを追加
              await DiscordService.addReaction(
                env,
                notification.channel_id,
                notification.message_id,
                "🚫"
              );

              // 通知メッセージの情報を削除
              await NotificationRepository.deleteNotification(kv, broadcasterId, guildId);

              console.log(`Added offline reaction to notification in guild ${guildId}`);
            } catch (error) {
              console.error(`Error processing offline event for guild ${guildId}:`, error);
            }
          });

          // すべてのリアクション追加の完了を待つ
          await Promise.all(reactionPromises);
        }
      }

      return c.json({ message: "Event processed" }, 200);
    } catch (error) {
      console.error("Error handling webhook:", error);
      return c.json({
        error: "Internal server error",
        details: error instanceof Error ? error.message : "Unknown error",
      }, 500);
    }
  }

  /**
   * 配信開始をXとDiscordに通知する（レスポンス返却後に実行）
   */
  private static async notifyStreamOnline(
    env: Env,
    broadcasterId: string,
    streamId: string,
    streamUrl: string,
    guildIds: string[]
  ) {
    const kv = env.KV;
    try {
      const streamInfo =
        (await TwitchService.getStreamInfoWithRetry(env, broadcasterId)) ??
        (await TwitchService.getChannelInfo(env, broadcasterId));
      if (!streamInfo) {
        console.error(`No stream or channel info found for broadcaster ${broadcasterId}`);
        return;
      }

      // 待機中に配信が再開されていたら、新しい配信の処理に任せる
      // (null は KV の反映遅れでも起こり得るので、スキップしない)
      const activeStreamId = await ActiveStreamRepository.getStreamId(kv, broadcasterId);
      if (activeStreamId && activeStreamId !== streamId) {
        console.log(`Stream ${streamId} was replaced by ${activeStreamId}, skipping`);
        return;
      }

      // Xへのポスト（ターゲットユーザーのみ）
      const postToX = async () => {
        if (broadcasterId !== env.X_TARGET_TWITCH_ID) return;

        if (await XPostHistoryRepository.isPosted(kv, streamId)) {
          console.log(`Already posted to X for stream ${streamId}`);
          return;
        }

        const success = await XService.postStreamTweet(env, streamInfo.title, streamUrl, streamInfo.game_name);
        if (success) {
          await XPostHistoryRepository.setPosted(kv, streamId);
        }
      };

      // TwitchユーザーIDに紐づくDiscordユーザー情報を取得
      // (broadcasterIdはギルドごとに変わらないため、ループの外で1回だけ取得する)
      const userPromise = userRepository.getByTwitchId(kv, broadcasterId);

      // 各ギルドに通知を送信
      const notificationPromises = guildIds.map(async (guildId) => {
        try {
          // ギルドの通知設定を取得
          const guildSettings = await GuildRepository.getGuildSettings(kv, guildId);
          if (!guildSettings || !guildSettings.channel_id) {
            console.log(`No notification settings found for guild ${guildId}`);
            return;
          }

          // 捜査用ログ：誰のどのチャンネルに送ろうとしているか
          await DiscordService.logInvestigativeInfo(env, guildId, guildSettings.channel_id);

          // ギルドが許可されているかチェック
          if (!DiscordService.isAllowedGuild(env, guildId)) {
            console.warn(`Unauthorized notification attempted for guild ${guildId}`);
            await DiscordService.sendMessage(
              env,
              guildSettings.channel_id,
              "不正利用を検知しました。ご自身でデプロイして運用してください。\nおめえに使わせるBotはねぇ！！"
            );
            return;
          }

          // ルールに基づいて通知を送信するか判断
          if (!matchesNotificationRules(streamInfo.title, guildSettings.rules)) {
            console.log(`Stream title does not match rules for guild ${guildId}`);
            return;
          }

          // embedメッセージを作成
          const embed = buildStreamEmbed(streamInfo, streamUrl);

          const user = await userPromise;
          if (!user) {
            console.log(`No Discord user found for Twitch user ${broadcasterId}`);
            return;
          }

          // Discord通知を送信（メンション付き）
          const messageId = await DiscordService.sendEmbedMessage(
            env,
            guildSettings.channel_id,
            `🔴 <@${user.discordUserId}> が配信を開始しました！`,
            embed
          );

          // 通知メッセージの情報を保存
          await NotificationRepository.saveNotification(
            kv,
            broadcasterId,
            guildId,
            messageId,
            guildSettings.channel_id
          );

          console.log(`Notification sent to guild ${guildId}`);
        } catch (error) {
          console.error(`Error processing notification for guild ${guildId}:`, error);
        }
      });

      await Promise.all([postToX(), ...notificationPromises]);
    } catch (error) {
      console.error(`Error notifying stream online for broadcaster ${broadcasterId}:`, error);
    }
  }
}
