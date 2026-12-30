import { decryptSecret, encryptSecret, type SecretScope } from "./secret-box.js";

const BOT_TOKEN: SecretScope = { keyInfo: "telegram-bot-token-v1", owner: "platform-telegram" };

export function encryptPlatformTelegramBotToken(applicationSecret: string, botToken: string): string {
  return encryptSecret(applicationSecret, BOT_TOKEN, botToken);
}

export function decryptPlatformTelegramBotToken(applicationSecret: string, encryptedToken: string): string {
  return decryptSecret(applicationSecret, BOT_TOKEN, encryptedToken);
}
