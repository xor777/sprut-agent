// Remotes: chat messages whose buttons work the home without the model. The
// model names the devices (show_remote); the code here picks the controls,
// reads the values and sends the commands through sprut-agent.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { atomicWriteFile } from "./config.mjs";
import { escapeHtmlAttr as esc } from "./format-html.mjs";

const MAX_ROWS = 12;
const MAX_REFS = 4;
const MAX_PRESETS = 12;
// Of the ordinary ones, and as many of those kept for notifications.
const MAX_REMOTES = 50;
const MAX_NAME_CHARS = 60;
// A lamp may report its new value a moment after sprut-agent has looked.
const CONFIRM_TRIES = 6;
const CONFIRM_EVERY_MS = 250;
// A notification does not wait longer for the values under it.
const VALUES_WAIT_MS = 10_000;
// Of the names in one complaint: an answer to a press takes 200 characters.
const MAX_MISSED = 3;
const NO_LINK = "нет связи.";
const NOT_CONFIRMED = "хаб не подтвердил команду.";
const UNITS = { lux: "лк", arcdegrees: "°", W: "Вт", V: "В", kWh: "кВт·ч" };

// Raised when a conversation needs the changed tool: Codex gives it only to a
// new one.
export const REMOTE_TOOL_VERSION = 3;
export const REMOTE_TOOL = {
  type: "function",
  name: "show_remote",
  description:
    "Sends the owner a remote: a chat message with live values and buttons that work the home at once, without you. Use it when the owner asks for a remote, buttons or control of something («дай управление светом»), or keeps adjusting the same thing. One row is one device: refs of its characteristics from find_devices, On first, then what is adjusted (Brightness, TargetTemperature, a mode) and its readings worth seeing. A sensor is a row of its own. No colour (hue, saturation, colour temperature) unless asked: − and + suit it badly, give presets. A row with one scenario ref is a button that runs it. All of this lives in the chat: never add devices or scenarios to the hub for a button. If a button is impossible without them, say what would appear on the hub and ask first. The bot picks the buttons and shows the values itself: do not list them in your reply.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", description: "Short, in Russian: «Гостиная»" },
      on_notification: {
        type: "string",
        description:
          "For buttons under a notification: the exact text of the scenario's notify action with mode MESSAGE. The remote is then kept, not sent, and comes with that text as its title each time the hub sends it. A new one for the same text replaces it. Leave out for a remote to use now.",
      },
      rows: {
        type: "array",
        minItems: 1,
        maxItems: MAX_ROWS,
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "In Russian: «Торшер»" },
            refs: {
              type: "array",
              minItems: 1,
              maxItems: MAX_REFS,
              items: { type: "string" },
              description: "Characteristics of one device, or one scenario",
            },
            presets: {
              type: "array",
              maxItems: MAX_PRESETS,
              description:
                "Buttons with a ready value instead of − and +, for «несколько оттенков», «ночь / день». Give a characteristic two to six.",
              items: {
                type: "object",
                properties: {
                  ref: {
                    type: "string",
                    description: "One of this row's refs, a number",
                  },
                  label: {
                    type: "string",
                    description: "Short, in Russian: «Тёплый»",
                  },
                  value: {
                    type: "number",
                    description: "Within the min and max of the characteristic",
                  },
                },
                required: ["ref", "label", "value"],
              },
            },
          },
          required: ["label", "refs"],
        },
      },
    },
    required: ["title", "rows"],
  },
};

const isScenario = (ref) => /\/scenario\/[^/]+$/.test(ref);
const homeRefOf = (ref) => /^spruthub:\/\/hub\/[^/]+/.exec(ref)?.[0];
const deviceOf = (ref) => String(ref).replace(/\/service\/.*/, "");
const refsOf = ({ rows }) => rows.flatMap(({ refs }) => refs);
// The hub may store the spaces of a text otherwise.
const oneLine = (text) => text.trim().replace(/\s+/g, " ");
const labelOf = ({ rows }, ref) =>
  rows.find(({ refs }) => refs.includes(ref))?.label;
const presetsOf = ({ rows }, ref) =>
  rows.flatMap(({ presets = [] }) => presets).filter((own) => own.ref === ref);

// Lamps round the percents and the colour temperature they are given.
const isNear = ({ type, capabilities }, value, asked) =>
  value === asked ||
  ((capabilities.unit === "%" || type === "ColorTemperature") &&
    Math.abs(value - asked) <= 2);

// The buttons of a characteristic, by what the hub says of it: [text, action,
// the value it asks for, whether that is so now]. Ready values asked for take
// the place of the ordinary ones.
function controlsOf(
  { type, available, capabilities, current_value },
  presets = [],
) {
  const { value } = current_value;
  const { write, min, max, step, unit, valid_values: options } = capabilities;
  if (!write || available === false) return [];
  if (presets.length > 0) {
    const off = (preset) => Math.abs(value - preset.value);
    const closest = Math.min(...presets.map(off));
    return presets.map((preset) => [
      preset.label,
      `=${preset.value}`,
      preset.value,
      off(preset) === closest &&
        isNear({ type, capabilities }, value, preset.value),
    ]);
  }
  // Active is a switch in numbers: purifiers, valves, fans.
  if (typeof value === "boolean" || type === "Active") {
    const isOn = Boolean(value);
    const next = typeof value === "boolean" ? !isOn : Number(!isOn);
    return [[isOn ? "Вкл" : "Выкл", isOn ? "off" : "on", next, isOn]];
  }
  if (options?.length > 0) {
    // The value itself is the action, and Telegram takes 64 bytes with it.
    const isLong = ({ value: own }) => Buffer.byteLength(String(own)) > 40;
    if (options.length > 4 || options.some(isLong)) return [];
    return options.map((option) => [
      String(option.name ?? option.value),
      String(option.value),
      option.value,
      option.value === value,
    ]);
  }
  if (typeof value !== "number" || min === null || max === null) return [];
  const own = step > 0 ? step : 1;
  // A twentieth of the range is too much for heating: half a degree there.
  const least = { "%": 10, "°C": 0.5 }[unit] ?? (max - min) / 20;
  const by = Math.max(1, Math.ceil(least / own - 1e-9)) * own;
  const to = (wished) => {
    const onGrid = min + Math.round((wished - min) / own) * own;
    return Number(Math.min(max, Math.max(min, onGrid)).toFixed(4));
  };
  return [
    ["−", "-", to(value - by)],
    ["+", "+", to(value + by)],
  ];
}

function valueText({ capabilities, current_value: { value, enum: named } }) {
  if (named?.name) return named.name.toLowerCase();
  if (typeof value === "boolean") return value ? "да" : "нет";
  if (typeof value !== "number") {
    return String(value ?? "нет данных").slice(0, MAX_NAME_CHARS);
  }
  const unit = UNITS[capabilities.unit] ?? capabilities.unit ?? "";
  const number = value.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  return `${number}${unit && unit !== "°" ? "\u00a0" : ""}${unit}`;
}

// The whole look of a remote. A device with controls is a line of text with
// its buttons below; readings go to one table, scenarios to the last row.
function renderRemote(remote) {
  const { id, title, rows, points, note } = remote;
  const button = ([text, action, , isOn], at) =>
    `<tg-button type="callback_data"${isOn ? ' style="success"' : ""} data="r:${id}:${at}:${esc(action)}">${esc(text)}</tg-button>`;
  // Three buttons fit a phone; four go two by two.
  const buttonRows = (buttons, size = buttons.length > 3 ? 2 : 3) =>
    buttons.length === 0
      ? ""
      : `<tg-button-row>${buttons.slice(0, size).join("")}</tg-button-row>${buttonRows(buttons.slice(size), size)}`;
  let devices = "";
  let readings = "";
  const last = [];
  let at = -1;
  for (const { label, refs } of rows) {
    const lines = [{ texts: [`<b>${esc(label)}</b>`], buttons: [] }];
    const values = [];
    for (const ref of refs) {
      at += 1;
      if (isScenario(ref)) {
        last.push(button([label, "run"], at));
        continue;
      }
      const point = points.get(ref);
      const isThere = point && point.available !== false;
      const presets = presetsOf(remote, ref);
      const controls = isThere ? controlsOf(point, presets) : [];
      const value = isThere ? valueText(point) : "нет связи";
      values.push(value);
      const taken = lines.at(-1).buttons.length;
      if (taken > 0 && taken + controls.length > 3) {
        lines.push({ texts: [], buttons: [] });
      }
      const { texts, buttons } = lines.at(-1);
      buttons.push(...controls.map((control) => button(control, at)));
      // A switch says it all by itself, and so do ready values of something
      // without a unit: a colour temperature of 370 tells nobody anything.
      if (controls.length === 1) continue;
      if (controls.length > 0 && presets.length > 0 && !point.capabilities.unit)
        continue;
      const name = (point?.name ?? "").replace(/^./, (c) => c.toLowerCase());
      texts.push(esc(`${name}${/^-?\d/.test(value) ? "" : ":"} ${value}`));
    }
    if (lines.some(({ buttons }) => buttons.length > 0)) {
      for (const { texts, buttons } of lines) {
        const line = texts.length > 0 ? `<p>${texts.join(", ")}</p>` : "";
        devices += `${line}${buttonRows(buttons)}`;
      }
    } else if (values.length > 0) {
      const text = esc([...new Set(values)].join(", "));
      readings += `<tr><td>${esc(label)}</td><td align="right">${text}</td></tr>`;
    }
  }
  last.push(button(["Обновить", "refresh"], 0));
  return `<h4>${esc(title)}</h4>${devices}${readings && `<table>${readings}</table>`}${note ? `<p><i>${esc(note)}</i></p>` : ""}${buttonRows(last, 2)}`;
}

export class Remotes {
  #bot;
  #remotes = new Map();
  #saving = Promise.resolve();

  // bot is { file, api, callTool, logger, signal }; callTool(chatId, tool,
  // args) runs a sprut-agent tool without the model and resolves to its
  // answer, an error as { error }.
  constructor(bot) {
    this.#bot = bot;
  }

  async load() {
    try {
      const { remotes } = JSON.parse(await readFile(this.#bot.file, "utf8"));
      for (const saved of remotes) this.#remotes.set(saved.id, live(saved));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      this.#bot.logger("[telegram] ignored unreadable remotes.json");
    }
  }

  async #save() {
    const all = [...this.#remotes];
    const latest = (isKept) =>
      all
        .filter(([, { onNotification }]) => Boolean(onNotification) === isKept)
        .slice(-MAX_REMOTES);
    this.#remotes = new Map([...latest(true), ...latest(false)]);
    const json = JSON.stringify(
      { version: 1, remotes: [...this.#remotes.values()] },
      // Not what is kept in memory only.
      [
        ...["version", "remotes", "id", "chatId", "title", "onNotification"],
        ...["rows", "label", "refs", "presets", "ref", "value"],
      ],
    );
    this.#saving = this.#saving
      .then(() => atomicWriteFile(this.#bot.file, json))
      .catch((error) => this.#bot.logger(`[telegram] ${error?.message}`));
    await this.#saving;
  }

  // Runs the model's show_remote: resolves to what to tell it and throws what
  // it has to fix.
  async show(chatId, args) {
    const isList = (list, most) =>
      Array.isArray(list) && list.length > 0 && list.length <= most;
    const isPreset = ({ ref, label, value }) =>
      typeof ref === "string" && label?.trim?.() && Number.isFinite(value);
    const isRow = ({ label, refs, presets = [] }) =>
      label?.trim?.() &&
      isList(refs, MAX_REFS) &&
      Array.isArray(presets) &&
      presets.length <= MAX_PRESETS &&
      presets.every(isPreset);
    if (
      !args?.title?.trim?.() ||
      !isList(args.rows, MAX_ROWS) ||
      !args.rows.every(isRow)
    ) {
      throw new Error(
        `нужны title и rows, от 1 до ${MAX_ROWS} строк, в каждой label и refs, от 1 до ${MAX_REFS} ссылок. В presets до ${MAX_PRESETS} готовых значений, у каждого ref, label и число value.`,
      );
    }
    const short = (text) => text.trim().slice(0, MAX_NAME_CHARS);
    const notification = oneLine(args.on_notification ?? "");
    const remote = live({
      id: randomBytes(8).toString("hex"),
      chatId,
      title: notification || short(args.title),
      onNotification: notification !== "",
      rows: args.rows.map(({ label, refs, presets = [] }) => ({
        label: short(label),
        refs,
        presets: presets.map((preset) => ({
          ref: preset.ref,
          label: short(preset.label),
          value: preset.value,
        })),
      })),
    });
    const checks = remote.rows.flatMap(({ label, refs, presets }) => {
      if (new Set(refs.map(deviceOf)).size > 1) {
        return `«${label}»: в строке одно устройство или один сценарий, а здесь ${refs.join(", ")}`;
      }
      const strange = presets.filter(({ ref }) => !refs.includes(ref));
      if (strange.length > 0) {
        return strange.map(
          (preset) =>
            `«${preset.label}»: ${preset.ref} нет в refs строки «${label}»`,
        );
      }
      return refs.map(async (ref) => {
        const { error, entity } = await this.#readPoint(remote, ref);
        const problem =
          error?.message ??
          (unfitFor(ref, entity) ||
            unfitPreset(entity, presetsOf(remote, ref)));
        return problem && `«${label}», ${ref}: ${problem}`;
      });
    });
    const problems = (await Promise.all(checks)).filter(Boolean);
    if (problems.length > 0) {
      throw new Error(`исправь и вызови ещё раз.\n${problems.join("\n")}`);
    }
    if (remote.onNotification) {
      this.#remotes.delete(this.#keptFor(chatId, notification)?.id);
    } else {
      await this.#send(remote);
    }
    this.#remotes.set(remote.id, remote);
    await this.#save();
    const hasButtons = (ref) =>
      isScenario(ref) ||
      controlsOf(remote.points.get(ref), presetsOf(remote, ref)).length > 0;
    const readings = remote.rows
      .filter(({ refs }) => !refs.some(hasButtons))
      .map(({ label }) => `«${label}»`);
    const outcome = remote.onNotification
      ? `Пульт сохранён и придёт хозяину вместе с уведомлением «${notification}».`
      : "Пульт отправлен хозяину отдельным сообщением. Что в нём, он видит сам, не перечисляй.";
    return `${outcome}${readings.length > 0 ? ` Без кнопок, там только показания или нет связи: ${readings.join(", ")}.` : ""}`;
  }

  #keptFor(chatId, notification) {
    return [...this.#remotes.values()].find(
      (remote) =>
        remote.onNotification &&
        remote.chatId === chatId &&
        remote.title === notification,
    );
  }

  #send(remote) {
    return this.#bot.api.sendRichMessage(remote.chatId, renderRemote(remote), {
      signal: this.#bot.signal,
    });
  }

  // Sends the remote kept for a notification with its text and fresh values.
  // Resolves to false when there is none or it did not work out: the text is
  // then still to be sent.
  async notify(chatId, text) {
    const remote = this.#keptFor(chatId, oneLine(text));
    if (!remote) return false;
    try {
      const { signal } = this.#bot;
      await Promise.race([
        this.#read(remote),
        sleep(VALUES_WAIT_MS, null, { signal, ref: false }).then(() => {
          throw new Error("the values took too long");
        }),
      ]);
      remote.note = undefined;
      await this.#send(remote);
      return true;
    } catch (error) {
      this.#bot.logger(`[telegram] no buttons sent: ${error?.message}`);
      return false;
    }
  }

  // A press of the owner; chatId is their own chat, null for any other.
  // Presses of one remote go one after another, so that quick ones add up.
  async press({ id: queryId, data, message }, chatId) {
    const [, id, at, action] = /^r:(\w*):?(\d*):?(.*)$/s.exec(data);
    const answer = (note) =>
      this.#bot.api
        .answerCallbackQuery(queryId, note, { signal: this.#bot.signal })
        .catch((error) => this.#bot.logger(`[telegram] ${error?.message}`));
    const remote = this.#remotes.get(id);
    if (remote?.chatId !== chatId) {
      return answer("Этот пульт уже не действует, попроси новый.");
    }
    if (remote.waiting === 0) remote.note = undefined;
    remote.waiting += 1;
    remote.queue = remote.queue.then(async () => {
      let note;
      try {
        note = await this.#perform(remote, refsOf(remote)[at], action);
        const unseen = await this.#settle(remote);
        note ??= unseen;
      } catch (error) {
        this.#bot.logger(`[telegram] remote press failed: ${error?.message}`);
        note = "Дом не ответил. Проверь чуть позже кнопкой «Обновить».";
      }
      remote.note = note ?? remote.note;
      // A query takes one answer, and until then the button itself shows that
      // it is at work: so only now, with the outcome known.
      await answer(note);
      if (remote.waiting === 1 && !this.#bot.signal.aborted) {
        remote.sent.clear();
        this.#redraw(remote, message.message_id);
      }
      remote.waiting -= 1;
    });
    await remote.queue;
    await remote.edits;
  }

  // Does what a button says and resolves to what went wrong, if anything.
  async #perform(remote, ref, action) {
    const label = labelOf(remote, ref);
    if (!label || action === "refresh") return undefined;
    const reason = `Пульт в чате: ${label}`;
    const call = (tool, args) => this.#bot.callTool(remote.chatId, tool, args);
    const home_ref = homeRefOf(ref);
    if (isScenario(ref)) {
      // It may change any device: the next press counts from the home again.
      remote.sent.clear();
      const { change_ref, error } = await call("prepare_native_change", {
        home_ref,
        operation: "scenario_run",
        target_ref: ref,
        reason,
      });
      if (error?.code === "scenario_inactive") {
        return `${label}: сценарий выключен.`;
      }
      const run =
        change_ref && (await call("apply_native_change", { change_ref }));
      if (run?.status === "applied") return undefined;
      return run?.status === "uncertain"
        ? `${label}: хаб не подтвердил запуск.`
        : `${label}: сценарий не запустился.`;
    }
    // The first press counts from the home, those right behind it from what
    // was sent.
    const sent = remote.sent.get(ref);
    if (!sent) await this.#read(remote, [ref]);
    const point = remote.points.get(ref);
    if (!point || point.available === false) return `${label}: нет связи.`;
    const from = sent ?? point.current_value;
    const control = controlsOf(
      { ...point, current_value: from },
      presetsOf(remote, ref),
    ).find(([, name]) => name === action);
    if (!control) return undefined;
    const value = control[2];
    // Pressing again after a lost command is the owner asking for it again.
    const { results } = await call("send_device_commands", {
      home_ref,
      commands: [{ target_ref: ref, value, resend_unconfirmed: true }],
      reason,
    });
    const { status, sent_as, change_ref } = results?.[0] ?? {};
    const isSeen = status === "applied" || status === "already_desired";
    if (!isSeen && status !== "uncertain") {
      return `${label}: команда не прошла.`;
    }
    remote.sent.set(ref, {
      value,
      before: sent?.before ?? point.current_value.value,
      // Brightness 0 goes as the lamp's off and leaves the brightness as is.
      isSeen: isSeen || sent_as !== undefined,
      change_ref,
      missed: missedBy(label, results[0]),
      isGroup: results[0].lamp_group !== undefined,
    });
    return undefined;
  }

  // After the last press in the queue: waits for the sent values to show and
  // resolves to what did not. A group shows its last changed lamp, so of its
  // lamps sprut-agent is asked again, and the group follows them a little
  // later: its button waits for that.
  async #settle(remote) {
    const isShown = (ref) => {
      const { value, before } = remote.sent.get(ref);
      const point = remote.points.get(ref);
      const now = point?.current_value.value;
      return now === value || (now !== before && isNear(point, now, value));
    };
    const isUnseen = (ref) => {
      const { isSeen, missed } = remote.sent.get(ref);
      return Boolean(missed) || !(isSeen || isShown(ref));
    };
    const unseen = () => [...remote.sent.keys()].filter(isUnseen);
    for (let left = CONFIRM_TRIES; left > 0; left -= 1) {
      if (remote.waiting > 1 || unseen().length === 0) break;
      await sleep(CONFIRM_EVERY_MS, null, { signal: this.#bot.signal });
      await this.#read(remote, unseen());
      for (const ref of unseen()) {
        const sent = remote.sent.get(ref);
        if (!sent.missed) continue;
        const change = await this.#bot.callTool(
          remote.chatId,
          "get_native_change",
          { change_ref: sent.change_ref },
        );
        if (!change.error) sent.missed = missedBy(labelOf(remote, ref), change);
      }
    }
    if (remote.waiting > 1) return undefined;
    await this.#read(remote);
    const behind = () =>
      [...remote.sent.keys()].filter(
        (ref) => remote.sent.get(ref).isGroup && !isShown(ref),
      );
    for (let left = 2; left > 0 && behind().length > 0; left -= 1) {
      await sleep(CONFIRM_EVERY_MS, null, { signal: this.#bot.signal });
      await this.#read(remote, behind());
    }
    const missed = unseen().flatMap(
      (ref) =>
        remote.sent.get(ref).missed ?? [[NOT_CONFIRMED, labelOf(remote, ref)]],
    );
    const texts = [];
    for (const [text, found] of Map.groupBy(missed, ([text]) => text)) {
      const names = [...new Set(found.map(([, name]) => name))];
      const more = names.length - MAX_MISSED;
      texts.push(
        `${names.slice(0, MAX_MISSED).join(", ")}${more > 0 ? ` и ещё ${more}` : ""}: ${text}`,
      );
    }
    return texts.length > 0 ? texts.join(" ") : undefined;
  }

  async #readPoint(remote, ref) {
    const { error, entity } = await this.#bot.callTool(
      remote.chatId,
      "get_entity",
      { entity_ref: ref },
    );
    if (entity) remote.points.set(ref, entity);
    else if (error?.code === "entity_not_found") remote.points.delete(ref);
    return { error, entity };
  }

  async #read(remote, refs = refsOf(remote)) {
    const reads = refs
      .filter((ref) => !isScenario(ref))
      .map((ref) => this.#readPoint(remote, ref));
    for (const { error } of await Promise.all(reads)) {
      if (error && error.code !== "entity_not_found") {
        throw new Error(error.message);
      }
    }
  }

  // Edits go beside the presses, only the latest look counts, and one that
  // failed is tried once more: Telegram slows down frequent ones.
  #redraw(remote, messageId) {
    const html = renderRemote(remote);
    remote.html = html;
    const edit = async () => {
      if (remote.html !== html) return;
      await this.#bot.api.sendRichMessage(remote.chatId, html, {
        messageId,
        signal: this.#bot.signal,
      });
    };
    remote.edits = remote.edits
      .then(edit)
      .catch(async (error) => {
        await sleep((error?.retryAfterSeconds ?? 2) * 1000, null, {
          signal: this.#bot.signal,
        });
        await edit();
      })
      .catch((error) => this.#bot.logger(`[telegram] ${error?.message}`));
  }
}

// What the hub shows as sent but did not reach, as [what is wrong, name]:
// lamps of a group by their own names, or the device itself, also one that
// could not be read.
function missedBy(label, { status, ...result }) {
  const { lamp_group, conflict_reason, observed_value } = result;
  if (status !== "uncertain") return undefined;
  if (conflict_reason === "device_offline") return [[NO_LINK, label]];
  if (
    observed_value === undefined ||
    conflict_reason === "group_lamps_unread"
  ) {
    return [[NOT_CONFIRMED, label]];
  }
  return lamp_group?.unconfirmed?.map(({ name, device_offline }) => [
    device_offline ? NO_LINK : NOT_CONFIRMED,
    name?.split(" / ")[0] ?? label,
  ]);
}

// Why a remote cannot have this ref, for the model.
function unfitFor(ref, entity) {
  if (isScenario(ref)) {
    // The same limits as in sprut-agent (isVerifiedRunType).
    if (entity.predefined || !["BLOCK", "LOGIC"].includes(entity.type)) {
      return "встроенный или глобальный сценарий кнопкой не запустить";
    }
    return entity.active === false && "сценарий выключен, кнопка не сработает";
  }
  return (
    entity.kind !== "characteristic" &&
    `это ${entity.kind}, а нужна характеристика (On, Brightness) или сценарий`
  );
}

// Why the device cannot take one of the ready values, for the model.
function unfitPreset(entity, presets) {
  const {
    write,
    min,
    max,
    step,
    valid_values: options,
  } = entity.capabilities ?? {};
  const known = options?.map(({ value }) => value) ?? [];
  const isOnStep = (value) => {
    const steps = (value - min) / step;
    return !(step > 0) || Math.abs(steps - Math.round(steps)) < 1e-6;
  };
  for (const { label, value } of presets) {
    if (!write || (known.length === 0 && (min == null || max == null))) {
      return `«${label}»: готовое значение можно дать только числу, которое меняется`;
    }
    if (known.length > 0 && !known.includes(value)) {
      return `«${label}»: ${value} не подходит, прибор знает ${known.join(", ")}`;
    }
    if (known.length === 0 && (value < min || value > max)) {
      return `«${label}»: ${value} не подходит, нужно от ${min} до ${max}`;
    }
    if (known.length === 0 && !isOnStep(value)) {
      return `«${label}»: ${value} не подходит, шаг прибора ${step}, считая от ${min}`;
    }
  }
  return undefined;
}

// A saved remote with what is kept of it in memory: the characteristics as
// last read, the values sent by the presses under way and the edits of its
// message.
function live(saved) {
  return {
    ...saved,
    points: new Map(),
    sent: new Map(),
    waiting: 0,
    queue: Promise.resolve(),
    edits: Promise.resolve(),
  };
}
