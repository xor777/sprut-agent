import { CATALOG_TEMPLATE_DELETE } from "./catalog-changes.mjs";
import { ROOM_DELETE } from "./room-changes.mjs";
import { SCENARIO_DELETE } from "./scenario-delete.mjs";
import { sanitizeAgentOutput } from "./spruthub-client.mjs";
import {
  hasDependencies,
  unreadDependencies,
  VIRTUAL_DEVICE_DELETE,
} from "./virtual-device.mjs";
import { WINDOW_BUTTON } from "./window-buttons.mjs";

// The question apply_native_change puts to the owner itself, through a client
// that can ask (SPRUT_CONFIRM_DELETIONS, set by the Telegram bot). The text is
// the server's, from the saved change: the model neither writes nor skips it.

const MAX_NAMES = 5;
const MAX_NAME_LENGTH = 60;
const PAIR_AGAIN = "Вернуть можно, только подключив устройство заново.";

// The one rule of which changes wait for the owner's yes: a deletion that
// breaks something else, or may (what could not be read), or leaves it to the
// hub where the devices of a room go, and the other changes marked
// requires_confirmation. That a deletion does not come back is
// no reason to ask: the owner named what to delete.
function needsOwner(change) {
  const device = change.device_remove;
  switch (change.kind) {
    case SCENARIO_DELETE:
      return Object.keys(change.dependencies ?? {}).length > 0;
    case VIRTUAL_DEVICE_DELETE:
      return hasDependencies(change.dependencies);
    case ROOM_DELETE:
      return change.devices.length > 0 && change.destination === undefined;
    case CATALOG_TEMPLATE_DELETE:
      return change.requires_confirmation === true;
    case WINDOW_BUTTON:
      return device
        ? hasDependencies(device.dependencies) ||
            device.linked_accessories.length > 1 ||
            isPartlyUnread(device)
        : change.requires_confirmation === true;
    default:
      return false;
  }
}

function isPartlyUnread(device) {
  return device.linked_accessories_unconfirmed || device.child_unread;
}

// The question to ask before this change is applied, or null when it needs
// none, already has the owner's yes, or is done. secrets are the connection's.
export function ownerQuestion(change, secrets) {
  if (
    !needsOwner(change) ||
    change.owner_confirmed_at !== undefined ||
    ["applied", "restored"].includes(change.status)
  ) {
    return null;
  }
  // Hidden before the names are cut short: half a secret is not found.
  const lines = questionLines(sanitizeAgentOutput(change, secrets)).filter(
    Boolean,
  );
  // What goes, what it does to the rest, whether it comes back.
  return [lines[0], lines.slice(1, -1).join("\n"), lines.at(-1)]
    .filter(Boolean)
    .join("\n\n");
}

function questionLines(change) {
  const snapshot = change.baseline_snapshot;
  switch (change.kind) {
    case SCENARIO_DELETE:
      return scenarioLines(snapshot, change.dependencies);
    case VIRTUAL_DEVICE_DELETE:
      return [
        `Удалить ${change.physical ? "" : "виртуальное "}устройство ${placed(change.target_name, change.room_name)}?`,
        ...dependencyLines(change.dependencies),
        change.physical
          ? PAIR_AGAIN
          : "Само устройство потом можно вернуть, эти связи нет.",
      ];
    case ROOM_DELETE:
      return [
        `Удалить комнату ${quoted(change.room_name)}?`,
        say(
          change.devices.map(({ id, name }) => ({ ref: `${id}`, name })),
          "В ней устройств{о|а:} %. Хаб сам перенесёт {его|их} в другую комнату.",
        ),
        "Потом можно вернуть.",
      ];
    case CATALOG_TEMPLATE_DELETE:
      return [
        `Удалить шаблон устройства ${quoted(
          [snapshot.manufacturer, snapshot.model].filter(Boolean).join(" ") ||
            change.target.file,
        )}?`,
        say(
          change.linked_names?.map((name) => ({ name })),
          "По нему работа{ет|ют} устройств{о|а:} %. После перезагрузки хаба или нового подключения он{о|и} мо{жет|гут} работать иначе.",
        ),
        "Потом можно вернуть.",
      ];
    default:
      return windowButtonLines(change);
  }
}

function scenarioLines(snapshot, uses) {
  return [
    `Удалить сценарий ${quoted(snapshot.name)}?`,
    say(
      uses.scenario_targets,
      "Его запуска{ет|ют} или переключа{ет|ют} сценари{й|и:} %. Эта часть в н{ём|их} перестанет работать.",
    ),
    say(uses.code_users, "Без него слома{ется|ются} сценари{й|и:} %."),
    uses.code_users_unknown &&
      "Какие сценарии сломаются без него, проверить не получилось.",
    say(uses.logic_assignments, "Перестанет работать на устройств{е|ах:} %."),
    uses.scenario_targets || uses.logic_assignments
      ? "Сам сценарий потом можно вернуть, эти связи нет."
      : "Потом можно вернуть.",
  ];
}

function windowButtonLines(change) {
  if (change.button_kind === "telegram_logout") {
    return [
      "Выйти из Telegram на хабе?",
      "Хаб перестанет присылать уведомления в Telegram, пока не войти снова.",
      "Отменить это потом нельзя, только войти заново.",
    ];
  }
  if (change.button_kind !== "physical_device_remove") {
    return [
      `Нажать на хабе кнопку ${quoted(change.target_name)}?`,
      "Отменить это потом нельзя.",
    ];
  }
  const device = change.device_remove;
  const linked = device.linked_accessories;
  const rooms = new Set(linked.map(({ room_name: room }) => room));
  const name = device.child_name ?? linked[0]?.name;
  return [
    `Удалить устройство ${placed(name, rooms.size === 1 && [...rooms][0])}?`,
    (linked.length > 1 || linked.some((entry) => entry.name !== name)) &&
      say(linked, "Вместе с ним уйд{ёт|ут:} %."),
    ...dependencyLines(device.dependencies),
    isPartlyUnread(device) &&
      "Хаб показал не всё, что связано с этим устройством.",
    PAIR_AGAIN,
  ];
}

// What refers to a device and is left without it.
function dependencyLines(dependencies) {
  const code = dependencies.code ?? [];
  // An id in a list of numbers may only coincide with this device's.
  const isGuess = ({ found_by: ways }) =>
    ways?.length > 0 && ways.every((way) => way === "accessory_id_list");
  const scenarios = [
    ...dependencies.scenarios,
    ...dependencies.logics,
    ...code.filter((entry) => !isGuess(entry)),
  ];
  const guesses = code.filter(isGuess);
  const linked = dependencies.links.flatMap(({ with: others }) => others);
  return [
    say(scenarios, "Перестан{ет|ут} с ним работать сценари{й|и:} %."),
    say(guesses, "Возможно, оно нужно и сценари{ю|ям:} %."),
    say(linked, "Пропадёт связь с устройств{ом|ами:} %."),
    say(dependencies.bridges, "Пропадёт из мост{а|ов:} %."),
    Object.keys(unreadDependencies(dependencies)).length > 0 &&
      "Часть сценариев или мостов проверить не получилось.",
  ];
}

// {one|several} in a line follows how many there are, % is their names. The
// same ref met twice is one thing; a LOGIC's assignment stands for its device.
function say(entries = [], line) {
  const things = new Map(
    entries.map((entry) => [
      entry.scenario_ref ??
        entry.service_ref?.replace(/\/service\/.*/, "") ??
        entry.ref ??
        entry,
      entry.name ?? entry.accessory ?? entry.service ?? "",
    ]),
  );
  if (things.size === 0) return null;
  return line
    .replace(/\{(.*?)\|(.*?)\}/g, things.size === 1 ? "$1" : "$2")
    .replace("%", () => nameList([...things.values()]));
}

// The first names and how many more.
function nameList(names) {
  const named = names.filter((name) => name.trim() !== "");
  const shown = named.slice(0, MAX_NAMES).map(quoted);
  const rest = names.length - shown.length;
  if (rest === 0) return shown.join(", ");
  const nameless = named.length > MAX_NAMES ? "" : " без названия";
  if (shown.length > 0) return `${shown.join(", ")} и ещё ${rest}${nameless}`;
  return rest === 1 ? "без названия" : `${rest} без названия`;
}

function placed(name, room) {
  return `${quoted(name)}${room ? ` в комнате ${quoted(room)}` : ""}`;
}

// A name is the hub's data: one short line that cannot pass for the text of
// the question around it.
function quoted(name) {
  const text = String(name ?? "")
    .replace(/[«»]/g, '"')
    .replace(/[\p{C}\p{Z}\s]+/gu, " ")
    .trim();
  const characters = [...text];
  if (characters.length === 0) return "без названия";
  return characters.length > MAX_NAME_LENGTH
    ? `«${characters.slice(0, MAX_NAME_LENGTH - 1).join("")}…»`
    : `«${text}»`;
}

// ---- What the agent is told ------------------------------------------------

// A prepared deletion or button leads straight to apply, which asks the owner
// itself or has nothing to ask: their tell_owner would be a second question.
export function withApplyAsking(change, prepared) {
  if (!/_delete$|^window_button$/.test(change.kind)) return prepared;
  const { tell_owner: _, ...result } = prepared;
  if (!ownerQuestion(change)) return result;
  return {
    ...result,
    owner_confirmation:
      "apply_native_change asks the owner itself, in a message of its own with buttons, and waits for the answer. Call it right away; do not ask in words first.",
  };
}

export function unconfirmedResult(result, action) {
  const declined = action === "decline";
  const answer = declined
    ? "The owner was asked and answered no"
    : "There was no yes from the owner";
  const isSent = result.native_write_sent && result.status !== "not_applied";
  return {
    ...result,
    owner_answer: declined ? "declined" : "none",
    message: isSent
      ? `${answer}, but another call had already sent this change to the hub: tell the owner what its status says.`
      : `${answer}. Nothing was sent to the hub. Do not apply this change again unless the owner asks for it anew.`,
  };
}
