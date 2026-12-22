import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { DEFAULT_TELEGRAM_API_BASE, redactTelegramSecrets } from "./config.mjs";
import { splitTelegramHtmlChunks } from "./format-html.mjs";

// Node gives up on an address in 250 ms, and Telegram is about 190 ms away from
// a distant server: one lost packet, sent again after a second, failed the call.
setDefaultAutoSelectFamilyAttemptTimeout(2_500);

export const MAX_TELEGRAM_MESSAGE_LENGTH = 4096;
export const MAX_TELEGRAM_PHOTO_BYTES = 5 * 1024 * 1024;
const TELEGRAM_HTML_PARSE_ERROR_RE =
  /can't parse entities|unsupported start tag|unclosed|expected end tag/i;
const TELEGRAM_NOT_MODIFIED_ERROR_RE = /message is not modified/i;
const DISABLED_LINK_PREVIEW = { is_disabled: true };
const SEND_TRIES = 3;
const RESEND_AFTER_SEC = 1;

export class TelegramApiError extends Error {
  constructor(
    message,
    {
      method = "",
      status = null,
      retryAfterSeconds = null,
      code = "api_error",
    } = {},
  ) {
    super(message);
    this.name = "TelegramApiError";
    this.method = method;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.code = code;
  }
}

export function splitTelegramMessage(
  text,
  maxLength = MAX_TELEGRAM_MESSAGE_LENGTH,
) {
  const input = String(text ?? "");
  if (input.length === 0) return [];
  if (input.length <= maxLength) return [input];

  const chunks = [];
  const minSplit = Math.max(1, Math.floor(maxLength * 0.4));
  let remaining = input;

  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength);
    let splitAt = -1;

    const paraBreak = window.lastIndexOf("\n\n");
    if (paraBreak >= minSplit) {
      splitAt = paraBreak;
    } else {
      const lineBreak = window.lastIndexOf("\n");
      if (lineBreak >= minSplit) {
        splitAt = lineBreak;
      } else {
        const spaceBreak = Math.max(
          window.lastIndexOf(" "),
          window.lastIndexOf("\t"),
        );
        if (spaceBreak >= minSplit) {
          splitAt = spaceBreak;
        }
      }
    }

    if (splitAt <= 0) {
      splitAt = maxLength;
      // Avoid cutting a UTF-16 surrogate pair in half.
      const code = remaining.charCodeAt(splitAt - 1);
      if (code >= 0xd800 && code <= 0xdbff && splitAt > 1) {
        splitAt -= 1;
      }
    }

    const head = remaining.slice(0, splitAt).trimEnd();
    if (head.length > 0) {
      chunks.push(head);
    } else {
      chunks.push(remaining.slice(0, splitAt));
    }

    const tail = remaining.slice(splitAt).trimStart();
    if (tail.length === remaining.length) {
      // Defensive guard against zero progress on degenerate whitespace input.
      remaining = remaining.slice(splitAt);
    } else {
      remaining = tail;
    }
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

function errorReason(error) {
  if (!error) return "unknown error";
  if (error.name === "TimeoutError") return "request timed out";
  return (
    error.cause?.code ?? error.cause?.message ?? error.message ?? String(error)
  );
}

function detectImageMime(filePath, contentTypeHeader) {
  const headerMime = String(contentTypeHeader ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (/^image\/[a-z0-9.+-]+$/.test(headerMime)) {
    return headerMime;
  }
  const lowerPath = String(filePath ?? "").toLowerCase();
  if (lowerPath.endsWith(".png")) return "image/png";
  if (lowerPath.endsWith(".webp")) return "image/webp";
  if (lowerPath.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

function createAbortError() {
  const err = new Error("Telegram request aborted");
  err.name = "AbortError";
  return err;
}

export class TelegramApi {
  #token;
  #apiBase;
  #fetch;
  #requestTimeoutMs;
  #maxPhotoBytes;

  constructor({
    token,
    apiBase = DEFAULT_TELEGRAM_API_BASE,
    fetchImpl = fetch,
    requestTimeoutMs = 20_000,
    maxPhotoBytes = MAX_TELEGRAM_PHOTO_BYTES,
  }) {
    if (!token) throw new Error("TelegramApi requires a bot token");
    this.#token = token;
    this.#apiBase = String(apiBase).replace(/\/+$/, "");
    this.#fetch = fetchImpl;
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#maxPhotoBytes = maxPhotoBytes;
  }

  #scrub(text) {
    return redactTelegramSecrets(text, this.#token);
  }

  #buildSignal(timeoutMs, externalSignal) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    return externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;
  }

  async call(
    method,
    params = {},
    { timeoutMs = this.#requestTimeoutMs, signal } = {},
  ) {
    const url = `${this.#apiBase}/bot${this.#token}/${method}`;
    let response;
    try {
      response = await this.#fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params ?? {}),
        signal: this.#buildSignal(timeoutMs, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      throw new TelegramApiError(
        this.#scrub(`Telegram ${method} request failed: ${errorReason(error)}`),
        {
          method,
          code: error?.name === "TimeoutError" ? "timeout" : "network",
        },
      );
    }

    let rawText = "";
    try {
      rawText = await response.text();
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      throw new TelegramApiError(
        this.#scrub(
          `Telegram ${method} response read failed: ${errorReason(error)}`,
        ),
        { method, status: response.status, code: "network" },
      );
    }

    let payload = null;
    if (rawText.length > 0) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        payload = null;
      }
    }

    if (!response.ok || payload?.ok !== true) {
      const description =
        payload?.description ??
        (rawText.slice(0, 200) || `HTTP ${response.status}`);
      throw new TelegramApiError(
        this.#scrub(
          `Telegram ${method} failed (${response.status}): ${description}`,
        ),
        {
          method,
          status: response.status,
          retryAfterSeconds: payload?.parameters?.retry_after ?? null,
          code: "api_error",
        },
      );
    }

    return payload.result;
  }

  // Sends a new message, again if it got lost on the way, came too soon or met
  // Telegram's own trouble: twice is better than never.
  async #send(method, params, options) {
    for (let left = SEND_TRIES - 1; ; left -= 1) {
      try {
        return await this.call(method, params, options);
      } catch (error) {
        const mayPass =
          ["network", "timeout"].includes(error.code) || error.status >= 500;
        const pause =
          error.retryAfterSeconds ?? (mayPass ? RESEND_AFTER_SEC : null);
        if (left === 0 || pause === null) throw error;
        await sleep(pause * 1000, null, { signal: options.signal });
      }
    }
  }

  getMe(options = {}) {
    return this.call("getMe", {}, options);
  }

  deleteWebhook({ drop_pending_updates = false, ...options } = {}) {
    return this.call("deleteWebhook", { drop_pending_updates }, options);
  }

  getUpdates({
    offset,
    timeout = 25,
    allowed_updates = ["message", "callback_query"],
    signal,
  } = {}) {
    const params = { timeout, allowed_updates };
    if (offset !== undefined && offset !== null) {
      params.offset = offset;
    }
    const timeoutMs = Math.max(this.#requestTimeoutMs, (timeout + 15) * 1000);
    return this.call("getUpdates", params, { timeoutMs, signal });
  }

  sendChatAction(chatId, action = "typing", options = {}) {
    return this.call("sendChatAction", { chat_id: chatId, action }, options);
  }

  answerCallbackQuery(callbackQueryId, text, options = {}) {
    return this.call(
      "answerCallbackQuery",
      { callback_query_id: callbackQueryId, ...(text ? { text } : {}) },
      options,
    );
  }

  async sendMessage(chatId, text, options = {}) {
    const trimmed = this.#scrub(String(text ?? "")).trim();
    if (trimmed.length === 0) return [];
    const {
      parseMode,
      disableNotification = false,
      replyMarkup,
      ...callOptions
    } = options ?? {};
    const baseParams = {
      chat_id: chatId,
      link_preview_options: DISABLED_LINK_PREVIEW,
      ...(disableNotification ? { disable_notification: true } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };

    if (parseMode === null || parseMode === false) {
      const chunks = splitTelegramMessage(trimmed, MAX_TELEGRAM_MESSAGE_LENGTH);
      const sent = [];
      for (const chunk of chunks) {
        sent.push(
          await this.#send(
            "sendMessage",
            { ...baseParams, text: chunk },
            callOptions,
          ),
        );
      }
      return sent;
    }

    const chunks = splitTelegramHtmlChunks(
      trimmed,
      MAX_TELEGRAM_MESSAGE_LENGTH,
    );
    const sent = [];
    for (const chunk of chunks) {
      try {
        sent.push(
          await this.#send(
            "sendMessage",
            { ...baseParams, text: chunk.html, parse_mode: "HTML" },
            callOptions,
          ),
        );
      } catch (error) {
        if (
          error instanceof TelegramApiError &&
          error.status === 400 &&
          TELEGRAM_HTML_PARSE_ERROR_RE.test(error.message)
        ) {
          sent.push(
            await this.#send(
              "sendMessage",
              { ...baseParams, text: chunk.plain },
              callOptions,
            ),
          );
          continue;
        }
        throw error;
      }
    }
    return sent;
  }

  async editMessageText(chatId, messageId, text, options = {}) {
    const trimmed = this.#scrub(String(text ?? "")).trim();
    if (trimmed.length === 0) return null;
    const { parseMode, ...callOptions } = options ?? {};
    const baseParams = {
      chat_id: chatId,
      message_id: messageId,
      link_preview_options: DISABLED_LINK_PREVIEW,
    };

    if (parseMode === null || parseMode === false) {
      const plainChunk = splitTelegramMessage(
        trimmed,
        MAX_TELEGRAM_MESSAGE_LENGTH,
      )[0];
      if (!plainChunk) return null;
      return this.#edit({ ...baseParams, text: plainChunk }, callOptions);
    }

    const chunk = splitTelegramHtmlChunks(
      trimmed,
      MAX_TELEGRAM_MESSAGE_LENGTH,
    )[0];
    if (!chunk) return null;

    try {
      return await this.#edit(
        { ...baseParams, text: chunk.html, parse_mode: "HTML" },
        callOptions,
      );
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.status === 400 &&
        TELEGRAM_HTML_PARSE_ERROR_RE.test(error.message)
      ) {
        return this.#edit({ ...baseParams, text: chunk.plain }, callOptions);
      }
      throw error;
    }
  }

  // Sends a rich message, or puts it in place of messageId. Names in it are
  // data, so nothing becomes a link.
  // https://core.telegram.org/bots/api/rich-messages.md
  sendRichMessage(chatId, html, { messageId, ...callOptions } = {}) {
    const params = {
      chat_id: chatId,
      rich_message: { html: this.#scrub(html), skip_entity_detection: true },
    };
    return messageId === undefined
      ? this.#send("sendRichMessage", params, callOptions)
      : this.#edit({ ...params, message_id: messageId }, callOptions);
  }

  // An edit that changes nothing is not a failure.
  async #edit(params, callOptions) {
    try {
      return await this.call("editMessageText", params, callOptions);
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.status === 400 &&
        TELEGRAM_NOT_MODIFIED_ERROR_RE.test(error.message)
      ) {
        return null;
      }
      throw error;
    }
  }

  deleteMessage(chatId, messageId, options = {}) {
    return this.call(
      "deleteMessage",
      { chat_id: chatId, message_id: messageId },
      options,
    );
  }

  async downloadPhotoAsDataUrl(fileId, { signal, timeoutMs = 30_000 } = {}) {
    const fileInfo = await this.call(
      "getFile",
      { file_id: fileId },
      { timeoutMs, signal },
    );

    if (
      typeof fileInfo?.file_size === "number" &&
      fileInfo.file_size > this.#maxPhotoBytes
    ) {
      throw new TelegramApiError("Photo exceeds 5 MB limit", {
        method: "getFile",
        code: "photo_too_large",
      });
    }

    const rawFilePath = String(fileInfo?.file_path ?? "").replace(/^\/+/, "");
    if (
      rawFilePath.length === 0 ||
      rawFilePath.split("/").some((segment) => segment === "..")
    ) {
      throw new TelegramApiError(
        "Telegram getFile returned an invalid file_path",
        {
          method: "getFile",
          code: "invalid_file_path",
        },
      );
    }

    const encodedPath = rawFilePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const fileUrl = `${this.#apiBase}/file/bot${this.#token}/${encodedPath}`;

    let response;
    try {
      response = await this.#fetch(fileUrl, {
        method: "GET",
        signal: this.#buildSignal(timeoutMs, signal),
      });
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      throw new TelegramApiError(
        this.#scrub(`Telegram photo download failed: ${errorReason(error)}`),
        {
          method: "downloadFile",
          code: error?.name === "TimeoutError" ? "timeout" : "network",
        },
      );
    }

    if (!response.ok) {
      throw new TelegramApiError(
        this.#scrub(`Telegram photo download failed (${response.status})`),
        { method: "downloadFile", status: response.status, code: "api_error" },
      );
    }

    const contentLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > this.#maxPhotoBytes) {
      await response.body?.cancel().catch(() => {});
      throw new TelegramApiError("Photo exceeds 5 MB limit", {
        method: "downloadFile",
        code: "photo_too_large",
      });
    }

    const chunks = [];
    let totalBytes = 0;
    try {
      if (response.body) {
        for await (const chunk of response.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > this.#maxPhotoBytes) {
            throw new TelegramApiError("Photo exceeds 5 MB limit", {
              method: "downloadFile",
              code: "photo_too_large",
            });
          }
          chunks.push(buf);
        }
      } else {
        const buf = Buffer.from(await response.arrayBuffer());
        if (buf.length > this.#maxPhotoBytes) {
          throw new TelegramApiError("Photo exceeds 5 MB limit", {
            method: "downloadFile",
            code: "photo_too_large",
          });
        }
        chunks.push(buf);
      }
    } catch (error) {
      if (error instanceof TelegramApiError) throw error;
      if (signal?.aborted) throw createAbortError();
      throw new TelegramApiError(
        this.#scrub(`Telegram photo stream failed: ${errorReason(error)}`),
        { method: "downloadFile", code: "network" },
      );
    }

    const mime = detectImageMime(
      rawFilePath,
      response.headers.get("content-type"),
    );
    return `data:${mime};base64,${Buffer.concat(chunks).toString("base64")}`;
  }
}
