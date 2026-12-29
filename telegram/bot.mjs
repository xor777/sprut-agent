import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import {
  CodexSessionManager,
  CodexTurnTimeoutError,
} from "./codex-session.mjs";
import {
  atomicWriteFile,
  loadTelegramConfig,
  OWNER_ANSWER_TIMEOUT_MS,
  redactTelegramSecrets,
  saveAllowedUserIds,
} from "./config.mjs";
import { Notifications, OUTAGE_AFTER_MS } from "./notifications.mjs";
import { Remotes } from "./remote.mjs";
import {
  MAX_TELEGRAM_PHOTO_BYTES,
  TelegramApi,
  TelegramApiError,
} from "./telegram-api.mjs";

const START_GREETING =
  "Привет. Я Полосатый Кот, присматриваю за домом. Пиши как есть: включить, проверить, настроить.\n\n/new начнёт разговор заново, /status покажет, как я работаю.";
const NEW_SESSION_REPLY = "Забыл, о чём говорили. Давай сначала.";
const PAIR_CONFIRMATION =
  "Запомнил тебя. Теперь запусти бота как обычно и пиши сюда.";
const DEAD_BUTTON_REPLY = "Эта кнопка уже не действует.";
const NO_LABEL = "Не надо";
const NO_WORDS = /^(?:нет|не надо|не удаляй)[.!]?$/iu;
// sprut-agent's questions about a deletion start with «Удалить»; the rest are
// about pressing a button on the hub.
const DELETE_WORDING = {
  yesLabel: "Удалить",
  yesStyle: "danger",
  yesWords: /^(?:да|удаляй|удали)[.!]?$/iu,
  accept: "Удаляю.",
  decline: "Не удаляю.",
  expired: "Ответа нет, ничего не удалил.",
  closed: "Вопрос снят, ничего не удалил.",
};
const PRESS_WORDING = {
  yesLabel: "Да",
  yesWords: /^да[.!]?$/iu,
  accept: "Делаю.",
  decline: "Не делаю.",
  expired: "Ответа нет, ничего не сделал.",
  closed: "Вопрос снят, ничего не сделал.",
};
const MAX_PROGRESS_STATUS_CHARS = 400;
const PERMANENT_PROGRESS_EDIT_ERROR_RE =
  /message to edit not found|message can't be edited|message_id_invalid/i;
const MAX_PROGRESS_BACKOFF_MS = 30_000;

function formatProgressStatusText(
  rawText,
  token,
  maxChars = MAX_PROGRESS_STATUS_CHARS,
) {
  const scrubbed = redactTelegramSecrets(String(rawText ?? ""), token)
    .replace(/\r\n?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (scrubbed.length === 0) return "";
  if (scrubbed.length <= maxChars) return scrubbed;

  let limit = Math.max(1, maxChars - 1);
  // Avoid cutting a UTF-16 surrogate pair in half.
  const prevCode = scrubbed.charCodeAt(limit - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff && limit > 1) {
    limit -= 1;
  }
  const window = scrubbed.slice(0, limit);
  const minSplit = Math.floor(limit * 0.4);
  const wordBreak = Math.max(
    window.lastIndexOf("\n"),
    window.lastIndexOf(" "),
    window.lastIndexOf("\t"),
  );
  const cut = wordBreak >= minSplit ? wordBreak : limit;
  const trimmed = scrubbed.slice(0, cut).trimEnd();
  return trimmed.length > 0 ? `${trimmed}…` : `${window}…`;
}

async function loadSavedOffset(offsetFile) {
  try {
    const raw = await readFile(offsetFile, "utf8");
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.lastUpdateId === "number" &&
      Number.isSafeInteger(parsed.lastUpdateId) &&
      parsed.lastUpdateId >= 0
    ) {
      return parsed.lastUpdateId;
    }
    return null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return null;
  }
}

async function saveLastUpdateId(offsetFile, lastUpdateId) {
  await atomicWriteFile(
    offsetFile,
    `${JSON.stringify({ version: 1, lastUpdateId }, null, 2)}\n`,
    { mode: 0o600, dirMode: 0o700 },
  );
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    // Keep this timer ref'd: during poll/startup backoff there may be no other
    // active handle in Node's event loop, so unref() causes a clean exit(0)
    // right after macOS sleep/wake timeouts. stop() aborts the signal and
    // clears it immediately.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientTelegramStartupError(error) {
  return (
    error instanceof TelegramApiError &&
    (error.code === "network" ||
      error.code === "timeout" ||
      error.status === null ||
      error.status === 429 ||
      error.status >= 500)
  );
}

function parseCommand(text) {
  const match = /^\/([a-z0-9_]+)(?:@[a-z0-9_]+)?(?:\s|$)/i.exec(text);
  return match ? match[1].toLowerCase() : null;
}

function pickBestPhoto(photoSizes, maxBytes = MAX_TELEGRAM_PHOTO_BYTES) {
  const candidates = [...photoSizes].sort(
    (a, b) =>
      (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0),
  );
  for (const photo of candidates) {
    if (
      typeof photo?.file_id === "string" &&
      photo.file_id.length > 0 &&
      (photo.file_size == null || photo.file_size <= maxBytes)
    ) {
      return photo;
    }
  }
  return null;
}

export function formatUptime(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts = [];
  if (days > 0) parts.push(`${days} д`);
  if (hours > 0) parts.push(`${hours} ч`);
  if (minutes > 0) parts.push(`${minutes} мин`);
  if (parts.length === 0) parts.push(`${seconds} с`);
  return parts.join(" ");
}

export function formatStatusMessage(status, nowMs = Date.now()) {
  const sessionText = status.hasActiveSession
    ? "активная сессия продолжается"
    : "сессия ещё не начата";
  const uptimeText = formatUptime(nowMs - (status.startedAt ?? nowMs));
  return [
    "Состояние бота:",
    `Модель: ${status.model} (effort: ${status.effort}, tier: ${status.serviceTier})`,
    `Разговор: ${sessionText}`,
    `Аптайм: ${uptimeText}`,
  ].join("\n");
}

function defaultLogger(line) {
  process.stderr.write(`${line}\n`);
}

export class TelegramBotRunner {
  #config;
  #api;
  #sessions;
  #remotes;
  #notifications;
  #allowedUserIds;
  #logger;
  #pollTimeoutSec;
  #typingIntervalMs;
  #retryDelayMs;
  #progressDelayMs;
  // The chats with a turn that runs now, by chat (#tellTurn).
  #working = new Map();
  // By chat, whether each message joined that turn, decided one after another,
  // and how many now wait for a turn of their own (#joinTurn).
  #joins = new Map();
  #waiting = new Map();
  #progressEditIntervalMs;
  #now;
  #offsetFile;
  #offset = undefined;
  #abortController = null;
  #pollPromise = null;
  #chatQueues = new Map();
  // The notifications of each chat, one after another, beside its messages.
  #noticeQueues = new Map();
  // Questions waiting for the owner, by the one-time id in their buttons.
  #questions = new Map();
  #ownerAnswerTimeoutMs;
  #inFlight = new Set();
  #startedAt = Date.now();
  #stopped = false;

  constructor({
    config,
    api,
    sessions,
    env = process.env,
    logger = defaultLogger,
    pollTimeoutSec = 25,
    typingIntervalMs = 4000,
    retryDelayMs = 1000,
    interruptGraceMs = 2000,
    progressDelayMs = 3500,
    progressEditIntervalMs = 1500,
    ownerAnswerTimeoutMs = OWNER_ANSWER_TIMEOUT_MS,
    outageAfterMs = OUTAGE_AFTER_MS,
    now = () => Date.now(),
  }) {
    if (!config) throw new Error("TelegramBotRunner requires config");
    this.#config = config;
    this.#allowedUserIds = new Set(config.allowedUserIds ?? []);
    this.#logger = (line) =>
      logger(redactTelegramSecrets(line, this.#config.token));
    this.#pollTimeoutSec = pollTimeoutSec;
    this.#typingIntervalMs = typingIntervalMs;
    this.#retryDelayMs = retryDelayMs;
    this.#progressDelayMs = progressDelayMs;
    this.#progressEditIntervalMs = progressEditIntervalMs;
    this.#ownerAnswerTimeoutMs = ownerAnswerTimeoutMs;
    this.#now = now;
    this.#offsetFile = path.join(config.stateDir, "offset.json");

    this.#api =
      api ??
      new TelegramApi({
        token: config.token,
        apiBase: config.apiBase,
      });

    this.#sessions =
      sessions ??
      new CodexSessionManager({
        config,
        env,
        logger: this.#logger,
        interruptGraceMs,
      });

    this.#notifications = new Notifications({
      env,
      token: config.token,
      outageAfterMs,
      now,
      logger: this.#logger,
      send: (text) => {
        // The id of a private chat is that of its owner.
        for (const chatId of this.#allowedUserIds) {
          const previous = this.#noticeQueues.get(chatId) ?? Promise.resolve();
          const run = previous.then(() => this.#notify(chatId, text));
          this.#noticeQueues.set(chatId, this.#track(run));
        }
      },
    });
  }

  async start() {
    if (this.#allowedUserIds.size === 0) {
      throw new Error(
        `TELEGRAM_ALLOWED_USER_IDS is empty; refusing to start in open mode. Run "npm run telegram:pair" (or set TELEGRAM_ALLOWED_USER_IDS in ${this.#config.envPath}) first.`,
      );
    }

    this.#stopped = false;
    this.#startedAt = this.#now();
    this.#abortController = new AbortController();

    this.#remotes = new Remotes({
      file: path.join(this.#config.stateDir, "remotes.json"),
      api: this.#api,
      callTool: (...call) => this.#sessions.callTool(...call),
      logger: this.#logger,
      signal: this.#abortController.signal,
    });
    await this.#remotes.load();
    await this.#sessions.prepareEnvironment();
    const savedLastUpdateId = await loadSavedOffset(this.#offsetFile);
    if (savedLastUpdateId !== null) {
      this.#offset = savedLastUpdateId + 1;
    }

    let webhookDeleted = false;
    let me = null;
    let backoffMs = this.#retryDelayMs;
    while (!this.#stopped) {
      try {
        if (!webhookDeleted) {
          await this.#api.deleteWebhook({
            drop_pending_updates: false,
            signal: this.#abortController.signal,
          });
          webhookDeleted = true;
        }
        me = await this.#api.getMe({ signal: this.#abortController.signal });
        break;
      } catch (error) {
        if (this.#stopped || error?.name === "AbortError") {
          return null;
        }
        if (!isTransientTelegramStartupError(error)) {
          throw error;
        }
        this.#logger(
          `[telegram] startup retry: ${error?.message ?? String(error)}`,
        );
        const waitMs =
          error instanceof TelegramApiError && error.retryAfterSeconds
            ? Math.min(error.retryAfterSeconds * 1000, 30_000)
            : backoffMs;
        backoffMs = Math.min(Math.max(backoffMs * 2, 1), 30_000);
        await sleepAbortable(waitMs, this.#abortController.signal);
      }
    }
    if (this.#stopped) {
      return null;
    }

    const botHandle = me?.username ? `@${me.username}` : "bot";
    this.#logger(
      `[telegram] started ${botHandle} (${this.#allowedUserIds.size} allowed user(s), model=${this.#config.codexModel}, effort=${this.#config.codexEffort}, tier=${this.#config.codexServiceTier})`,
    );

    this.#notifications.start();
    this.#pollPromise = this.#pollLoop();
    return me;
  }

  async #pollLoop() {
    let backoffMs = this.#retryDelayMs;

    while (!this.#stopped) {
      try {
        const updates = await this.#api.getUpdates({
          offset: this.#offset,
          timeout: this.#pollTimeoutSec,
          signal: this.#abortController.signal,
        });
        backoffMs = this.#retryDelayMs;

        if (Array.isArray(updates)) {
          for (const update of updates) {
            if (this.#stopped) break;
            if (typeof update?.update_id === "number") {
              this.#offset = Math.max(this.#offset ?? 0, update.update_id + 1);
              await saveLastUpdateId(this.#offsetFile, update.update_id);
            }
            this.#dispatchUpdate(update);
          }
        }
      } catch (error) {
        if (this.#stopped || error?.name === "AbortError") {
          break;
        }
        this.#logger(
          `[telegram] poll error: ${error?.message ?? String(error)}`,
        );
        const waitMs =
          error instanceof TelegramApiError && error.retryAfterSeconds
            ? Math.min(error.retryAfterSeconds * 1000, 30_000)
            : backoffMs;
        backoffMs = Math.min(backoffMs * 2, 10_000);
        await sleepAbortable(waitMs, this.#abortController.signal);
      }
    }
  }

  #dispatchUpdate(update) {
    if (this.#stopped) return;
    // Not queued with the chat's messages: the queue holds the very request
    // that waits for this press.
    if (update?.callback_query) {
      this.#track(this.#handleButton(update.callback_query));
      return;
    }
    const msg = update?.message;
    if (!msg) return;
    if (msg.chat?.type !== "private") return;
    if (!msg.from || msg.from.is_bot) return;
    if (!this.#allowedUserIds.has(msg.from.id)) return;
    if (this.#answersQuestion(msg)) return;

    const chatKey = String(msg.chat.id);
    const previous = this.#chatQueues.get(chatKey) ?? Promise.resolve();
    const joined = this.#joinTurn(chatKey, msg);
    const run = previous.then(async () => {
      if (await joined) return;
      this.#waiting.set(chatKey, this.#waiting.get(chatKey) - 1);
      await this.#handleAuthorizedMessage(msg);
    });

    const tracked = run
      .catch((error) => {
        this.#logger(
          `[telegram] unexpected chat handler error: ${error?.message ?? String(error)}`,
        );
      })
      .finally(() => {
        this.#inFlight.delete(tracked);
        if (this.#chatQueues.get(chatKey) === tracked) {
          this.#chatQueues.delete(chatKey);
        }
      });

    this.#inFlight.add(tracked);
    this.#chatQueues.set(chatKey, tracked);
  }

  #track(promise) {
    const tracked = promise
      .catch((error) => {
        if (this.#stopped || error?.name === "AbortError") return;
        this.#logger(`[telegram] ${error?.message ?? String(error)}`);
      })
      .finally(() => this.#inFlight.delete(tracked));
    this.#inFlight.add(tracked);
    return tracked;
  }

  // Shows sprut-agent's question with two buttons and resolves to the owner's
  // answer: accept only for their own yes, cancel when there was none.
  async #askOwner(chatId, text, { signal }) {
    if (signal.aborted || this.#stopped) return "cancel";
    const id = randomBytes(16).toString("hex");
    const wording = text.startsWith("Удалить") ? DELETE_WORDING : PRESS_WORDING;
    const { promise: answered, resolve } = Promise.withResolvers();
    const question = {
      chatId,
      messageId: null,
      wording,
      // The first answer counts; the id works once.
      settle: (action, note = wording[action]) => {
        if (this.#questions.delete(id)) resolve({ action, note });
      },
    };
    const close = () => question.settle("cancel", wording.closed);
    this.#questions.set(id, question);
    signal.addEventListener("abort", close, { once: true });
    let expiry;
    try {
      const sent = await this.#api.sendMessage(chatId, text, {
        // Names from the hub are data: no markup, no links.
        parseMode: null,
        replyMarkup: {
          inline_keyboard: [
            [
              {
                text: wording.yesLabel,
                callback_data: `${id}:yes`,
                style: wording.yesStyle,
              },
              { text: NO_LABEL, callback_data: `${id}:no` },
            ],
          ],
        },
        signal: this.#abortController?.signal,
      });
      question.messageId = sent[0]?.message_id ?? null;
      expiry = setTimeout(
        () => question.settle("cancel", wording.expired),
        this.#ownerAnswerTimeoutMs,
      );
      expiry.unref?.();
    } catch (error) {
      close();
      if (!this.#stopped) {
        this.#logger(
          `[telegram] question not sent to chat ${chatId}: ${error?.message ?? String(error)}`,
        );
      }
    }
    const { action, note } = await answered;
    clearTimeout(expiry);
    signal.removeEventListener("abort", close);
    if (question.messageId !== null && !this.#stopped) {
      // An edit without reply_markup takes the buttons away.
      this.#track(
        this.#api.editMessageText(
          chatId,
          question.messageId,
          `${text}\n\n${note}`,
          { parseMode: null, signal: this.#abortController?.signal },
        ),
      );
    }
    return action;
  }

  async #handleButton(query) {
    const isOwner = this.#allowedUserIds.has(query.from?.id);
    if (isOwner && query.data?.startsWith("r:")) {
      const chat = query.message?.chat;
      await this.#remotes.press(query, chat?.type === "private" && chat.id);
      return;
    }
    const [id, answer] = String(query.data ?? "").split(":");
    const question = this.#questions.get(id);
    const isLive =
      isOwner &&
      question !== undefined &&
      query.message?.chat?.type === "private" &&
      query.message.chat.id === question.chatId;
    if (isLive) question.settle(answer === "yes" ? "accept" : "decline");
    await this.#api.answerCallbackQuery(
      query.id,
      isOwner && !isLive ? DEAD_BUTTON_REPLY : undefined,
      { signal: this.#abortController?.signal },
    );
  }

  // A message written after a question answers it with a plain yes or no. Any
  // other closes it with nothing done and goes on to the chat's queue.
  #answersQuestion(msg) {
    const open = [...this.#questions.values()].filter(
      ({ chatId, messageId }) =>
        chatId === msg.chat.id &&
        messageId !== null &&
        msg.message_id > messageId,
    );
    if (open.length === 0) return false;
    // Passed on from somebody, or said to another message: not an answer.
    const repliedTo = msg.reply_to_message?.message_id ?? open[0].messageId;
    const isAnswer =
      !msg.forward_origin &&
      !msg.external_reply &&
      repliedTo === open[0].messageId;
    const words = isAnswer ? String(msg.text ?? "").trim() : "";
    if (open.length === 1 && open[0].wording.yesWords.test(words)) {
      open[0].settle("accept");
      return true;
    }
    const isNo = NO_WORDS.test(words);
    for (const { settle, wording } of open) {
      if (isNo) settle("decline");
      else settle("cancel", wording.closed);
    }
    return isNo;
  }

  // Written while the bot works, a message goes into that very answer, unless
  // one before it still waits for its own turn: /new, or one not taken. So all
  // are heard once and in the order written.
  #joinTurn(chatKey, msg) {
    const joined = (this.#joins.get(chatKey) ?? Promise.resolve()).then(
      async () => {
        const waiting = this.#waiting.get(chatKey) ?? 0;
        if (waiting === 0 && (await this.#tellTurn(chatKey, msg))) return true;
        this.#waiting.set(chatKey, waiting + 1);
        return false;
      },
    );
    this.#joins.set(chatKey, joined);
    return joined;
  }

  // Whether the turn that runs took the message.
  async #tellTurn(chatKey, msg) {
    const working = this.#working.get(chatKey);
    if (!working || String(msg.text ?? "").startsWith("/")) return false;
    try {
      const input = await this.#readInput(msg);
      if (input === null) return true;
      const news = this.#notifications.newsFor(msg.chat.id);
      input.push(...news.input);
      // Before the turn hears it: its next words may come with the answer.
      const settled = working.standBelow();
      const isTaken = await this.#sessions.steerTurn(chatKey, input);
      if (isTaken) news.markKnown();
      await settled;
      return isTaken;
    } catch (error) {
      this.#logger(
        `[telegram] message not joined to the turn: ${error?.message ?? String(error)}`,
      );
      return false;
    }
  }

  // The message as input for the model; null when it cannot be one, which the
  // owner is told.
  async #readInput(msg) {
    const chatId = msg.chat.id;
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const photo = pickBestPhoto(msg.photo, MAX_TELEGRAM_PHOTO_BYTES);
      if (!photo) {
        await this.#safeSendMessage(
          chatId,
          "Фото больше 5 МБ не открою, пришли поменьше.",
        );
        return null;
      }
      const url = await this.#api.downloadPhotoAsDataUrl(photo.file_id, {
        signal: this.#abortController?.signal,
      });
      const caption = typeof msg.caption === "string" ? msg.caption.trim() : "";
      return [
        {
          type: "text",
          text: caption || "Посмотри на это фото и помоги по нему.",
        },
        { type: "image", url },
      ];
    }
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    if (text.length === 0) {
      await this.#safeSendMessage(
        chatId,
        "Понимаю только текст и фото. Напиши словами.",
      );
      return null;
    }
    return [{ type: "text", text }];
  }

  async #handleAuthorizedMessage(msg) {
    if (this.#stopped) return;
    const chatId = msg.chat.id;
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;

    if (!hasPhoto && text.startsWith("/")) {
      const command = parseCommand(text);
      if (command === "start") {
        await this.#safeSendMessage(chatId, START_GREETING);
        return;
      }
      if (command === "new") {
        await this.#sessions.resetThread(chatId);
        await this.#safeSendMessage(chatId, NEW_SESSION_REPLY);
        return;
      }
      if (command === "status") {
        const status = {
          ...this.#sessions.getStatus(chatId),
          startedAt: this.#startedAt,
        };
        await this.#safeSendMessage(
          chatId,
          formatStatusMessage(status, this.#now()),
        );
        return;
      }
    }

    let stopTyping = this.#startTypingLoop(chatId);
    let progress = null;
    let ready = null;
    try {
      const input = await this.#readInput(msg);
      if (input === null || this.#stopped) {
        stopTyping();
        return;
      }
      const news = this.#notifications.newsFor(chatId);
      input.push(...news.input);

      progress = this.#createProgressTracker(chatId);
      this.#working.set(String(chatId), {
        // What the bot says next stands below what the owner has just written.
        standBelow: () => {
          const above = progress;
          progress = this.#createProgressTracker(chatId);
          return above.finish();
        },
      });
      const reply = await this.#sessions.sendTurn(chatId, input, {
        onProgress: (commentary) => progress.update(commentary),
        onQuestion: async (question, options) => {
          stopTyping();
          const action = await this.#askOwner(chatId, question, options);
          if (!options.signal.aborted) {
            stopTyping();
            stopTyping = this.#startTypingLoop(chatId);
          }
          return action;
        },
        onTool: (args) => this.#remotes.show(chatId, args),
        onUnfinished: (answer) => {
          ready = answer;
        },
      });
      news.markKnown();
      stopTyping();
      await progress.finish();
      if (this.#stopped) return;
      await this.#safeSendMessage(
        chatId,
        reply || "Ответ получился пустым. Спроси, что вышло, я проверю.",
      );
    } catch (error) {
      stopTyping();
      if (progress) {
        await progress.finish();
      }
      if (this.#stopped || error?.name === "AbortError") {
        return;
      }
      this.#logger(
        `[telegram] error handling chat ${chatId}: ${error?.message ?? String(error)}`,
      );
      if (ready) await this.#safeSendMessage(chatId, ready);
      await this.#safeSendMessage(chatId, this.#formatUserError(error));
    } finally {
      this.#working.delete(String(chatId));
    }
  }

  #createProgressTracker(chatId) {
    let closed = false;
    let editsDisabled = false;
    let lastEditFailed = false;
    let statusMessageId = null;
    let latestText = "";
    let displayedText = "";
    let lastAttemptedText = "";
    let nextEditAt = 0;
    let editTimer = null;
    let opChain = Promise.resolve();

    const enqueueOp = (task) => {
      const next = opChain.catch(() => {}).then(task);
      opChain = next.catch(() => {});
      return next;
    };

    const scheduleEdit = ({ forceAsync = false } = {}) => {
      if (closed || editsDisabled || statusMessageId == null) return;
      if (
        !latestText ||
        latestText === displayedText ||
        latestText === lastAttemptedText
      ) {
        return;
      }
      if (editTimer !== null) return;

      const rawWaitMs = Math.max(0, nextEditAt - this.#now());
      const waitMs = forceAsync ? Math.max(1, rawWaitMs) : rawWaitMs;
      const triggerEdit = () => {
        editTimer = null;
        if (closed || editsDisabled || statusMessageId == null) return;
        enqueueOp(async () => {
          if (closed || editsDisabled || statusMessageId == null) return;
          const targetText = latestText;
          if (
            !targetText ||
            targetText === displayedText ||
            targetText === lastAttemptedText
          ) {
            return;
          }
          lastAttemptedText = targetText;
          let failed = false;
          try {
            await this.#api.editMessageText(
              chatId,
              statusMessageId,
              targetText,
              { signal: this.#abortController?.signal },
            );
            displayedText = targetText;
            lastEditFailed = false;
            nextEditAt = this.#now() + this.#progressEditIntervalMs;
          } catch (error) {
            failed = true;
            lastEditFailed = true;
            if (this.#stopped || error?.name === "AbortError") return;
            this.#logger(
              `[telegram] progress edit failed for chat ${chatId}: ${error?.message ?? String(error)}`,
            );
            if (
              error instanceof TelegramApiError &&
              error.status === 400 &&
              PERMANENT_PROGRESS_EDIT_ERROR_RE.test(error.message)
            ) {
              editsDisabled = true;
              return;
            }
            const retryAfterMs =
              error instanceof TelegramApiError && error.retryAfterSeconds
                ? Math.min(
                    error.retryAfterSeconds * 1000,
                    MAX_PROGRESS_BACKOFF_MS,
                  )
                : 0;
            const backoffMs = Math.max(
              this.#progressEditIntervalMs,
              retryAfterMs,
              1,
            );
            nextEditAt = this.#now() + backoffMs;
          }
          // Never auto-retry the same failed targetText; only reschedule when a
          // newer commentary arrived while this edit was in flight.
          if (
            !closed &&
            !editsDisabled &&
            latestText &&
            latestText !== targetText &&
            latestText !== displayedText
          ) {
            scheduleEdit({ forceAsync: failed });
          }
        });
      };

      if (waitMs === 0) {
        triggerEdit();
      } else {
        editTimer = setTimeout(triggerEdit, waitMs);
        editTimer.unref?.();
      }
    };

    // Only the model's own notes are shown: until there is one, "typing" says
    // enough, and a stock phrase would stay in the chat for good.
    const sendStatus = () => {
      enqueueOp(async () => {
        if (
          closed ||
          this.#stopped ||
          editsDisabled ||
          statusMessageId != null
        ) {
          return;
        }
        const initialText = latestText;
        try {
          const sent = await this.#api.sendMessage(chatId, initialText, {
            disableNotification: true,
            signal: this.#abortController?.signal,
          });
          statusMessageId = sent?.[0]?.message_id ?? null;
          if (statusMessageId == null) {
            editsDisabled = true;
            return;
          }
          displayedText = initialText;
          lastAttemptedText = initialText;
          nextEditAt = this.#now() + this.#progressEditIntervalMs;
        } catch (error) {
          editsDisabled = true;
          if (this.#stopped || error?.name === "AbortError") return;
          this.#logger(
            `[telegram] progress status send failed for chat ${chatId}: ${error?.message ?? String(error)}`,
          );
          return;
        }
        if (
          !closed &&
          !editsDisabled &&
          latestText &&
          latestText !== displayedText
        ) {
          scheduleEdit({ forceAsync: true });
        }
      });
    };

    let delayPassed = false;
    const delayTimer = setTimeout(() => {
      if (closed || this.#stopped) return;
      delayPassed = true;
      if (latestText) sendStatus();
    }, this.#progressDelayMs);
    delayTimer.unref?.();

    return {
      update: (rawText) => {
        if (closed) return;
        const formatted = formatProgressStatusText(rawText, this.#config.token);
        if (!formatted || formatted === latestText) return;
        latestText = formatted;
        if (statusMessageId == null) {
          if (delayPassed) sendStatus();
          return;
        }
        if (
          !editsDisabled &&
          latestText !== displayedText &&
          latestText !== lastAttemptedText
        ) {
          scheduleEdit();
        }
      },
      finish: () => {
        if (closed) return opChain;
        closed = true;
        clearTimeout(delayTimer);
        if (editTimer !== null) {
          clearTimeout(editTimer);
          editTimer = null;
        }
        // Keep the edited progress message in chat (never delete it) and flush
        // any newer throttled commentary before the final reply follows.
        return enqueueOp(async () => {
          const messageId = statusMessageId;
          statusMessageId = null;
          if (
            this.#stopped ||
            messageId == null ||
            editsDisabled ||
            lastEditFailed ||
            !latestText ||
            latestText === displayedText ||
            latestText === lastAttemptedText
          ) {
            return;
          }
          lastAttemptedText = latestText;
          try {
            await this.#api.editMessageText(chatId, messageId, latestText, {
              signal: this.#abortController?.signal,
            });
            displayedText = latestText;
          } catch (error) {
            if (this.#stopped || error?.name === "AbortError") return;
            this.#logger(
              `[telegram] progress final edit failed for chat ${chatId}: ${error?.message ?? String(error)}`,
            );
          }
        });
      },
    };
  }

  #startTypingLoop(chatId) {
    let active = true;
    const sendTyping = () => {
      if (!active || this.#stopped) return;
      this.#api
        .sendChatAction(chatId, "typing", {
          signal: this.#abortController?.signal,
        })
        .catch((error) => {
          if (this.#stopped || error?.name === "AbortError") return;
          this.#logger(
            `[telegram] sendChatAction failed: ${error?.message ?? String(error)}`,
          );
        });
    };
    sendTyping();
    const timer = setInterval(sendTyping, this.#typingIntervalMs);
    timer.unref?.();
    return () => {
      if (!active) return;
      active = false;
      clearInterval(timer);
    };
  }

  #formatUserError(error) {
    if (error instanceof CodexTurnTimeoutError) {
      return "Долго возился и бросил. Если просил что-то сделать, оно могло и сработать. Спроси, я проверю.";
    }
    if (error instanceof TelegramApiError && error.code === "photo_too_large") {
      return "Фото больше 5 МБ не открою, пришли поменьше.";
    }
    return "Что-то у меня сломалось, не ответил. Попробуй ещё раз чуть позже.";
  }

  // A text from the hub is data: no markup.
  async #notify(chatId, text) {
    if (await this.#remotes.notify(chatId, text)) return;
    await this.#safeSendMessage(chatId, text, { parseMode: null });
  }

  async #safeSendMessage(chatId, text, options) {
    if (this.#stopped) return;
    try {
      await this.#api.sendMessage(
        chatId,
        redactTelegramSecrets(text, this.#config.token),
        { ...options, signal: this.#abortController?.signal },
      );
    } catch (error) {
      if (this.#stopped || error?.name === "AbortError") return;
      this.#logger(
        `[telegram] sendMessage failed for chat ${chatId}: ${error?.message ?? String(error)}`,
      );
    }
  }

  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#abortController?.abort();
    const poll = this.#pollPromise;
    this.#pollPromise = null;
    // Close sessions immediately alongside poll teardown so wedged turns do
    // not hold shutdown open up to turnTimeoutMs.
    await Promise.allSettled([
      poll ?? Promise.resolve(),
      this.#sessions.close(),
      this.#notifications.close(),
    ]);
    if (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight]);
    }
  }
}

export async function runPairMode({
  config,
  api,
  logger = defaultLogger,
  pollTimeoutSec = 25,
  signal,
}) {
  const safeLog = (line) => logger(redactTelegramSecrets(line, config.token));
  const telegram =
    api ??
    new TelegramApi({
      token: config.token,
      apiBase: config.apiBase,
    });

  const offsetFile = path.join(config.stateDir, "offset.json");
  const savedLastUpdateId = await loadSavedOffset(offsetFile);
  let offset = savedLastUpdateId !== null ? savedLastUpdateId + 1 : undefined;

  await telegram.deleteWebhook({ drop_pending_updates: false, signal });
  const me = await telegram.getMe({ signal });
  const botHandle = me?.username ? `@${me.username}` : "your bot";
  safeLog(
    `[telegram:pair] waiting for a private message to ${botHandle} to authorize a user...`,
  );

  while (!signal?.aborted) {
    const updates = await telegram.getUpdates({
      offset,
      timeout: pollTimeoutSec,
      signal,
    });
    if (!Array.isArray(updates)) continue;

    for (const update of updates) {
      if (typeof update?.update_id === "number") {
        offset = Math.max(offset ?? 0, update.update_id + 1);
        await saveLastUpdateId(offsetFile, update.update_id);
      }
      const msg = update?.message;
      if (
        msg?.chat?.type !== "private" ||
        !msg.from ||
        msg.from.is_bot ||
        !Number.isSafeInteger(msg.from.id) ||
        msg.from.id <= 0
      ) {
        continue;
      }

      const userId = msg.from.id;
      const allowedUserIds = await saveAllowedUserIds(
        config.envPath,
        config.token,
        [...config.allowedUserIds, userId],
      );

      // Acknowledge the offset to Telegram so the pairing message is not replayed.
      await telegram.getUpdates({ offset, timeout: 0, signal }).catch(() => {});

      await telegram.sendMessage(msg.chat.id, PAIR_CONFIRMATION, { signal });
      safeLog(
        `[telegram:pair] authorized user ${userId} in ${config.envPath} (allowed: ${allowedUserIds.join(",")})`,
      );
      return {
        userId,
        allowedUserIds,
        botUsername: me?.username ?? null,
      };
    }
  }

  throw new Error("Pairing cancelled");
}

async function main(onTokenLoaded) {
  const isPair = process.argv.includes("--pair");
  const config = await loadTelegramConfig();
  onTokenLoaded?.(config.token);
  const controller = new AbortController();

  if (isPair) {
    const cancel = () => controller.abort();
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
    await runPairMode({
      config,
      signal: controller.signal,
    });
    process.exit(0);
  }

  const runner = new TelegramBotRunner({ config });
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await runner.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await runner.start();
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  let loadedToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
  try {
    await main((token) => {
      loadedToken = token;
    });
  } catch (error) {
    const scrubbed = redactTelegramSecrets(
      error?.message ?? String(error),
      loadedToken,
    );
    process.stderr.write(`[telegram] fatal: ${scrubbed}\n`);
    process.exit(1);
  }
}
