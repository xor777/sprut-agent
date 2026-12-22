// Decodes a stored BLOCK scenario into what it does, with devices named, for
// get_entity summaries and relations. Reading only: every node the decoder
// does not know is reported as unrecognized, never dropped.
//
// Time fields follow the official web client (research/protocol/
// 2026-09-24-web-client-evidence.md): seven-field Quartz cron in the hub's
// local wall clock, weekday names in field 5, "0/N" for every N, sun offset
// in seconds; characteristic hold time and delay time in milliseconds.

import { SERVICE_ACTION_KINDS, shownHttpUrl } from "./block-model.mjs";

const BASE_POINTER = "/configuration/value";
const VALUE_FIELDS = [
  "boolValue",
  "intValue",
  "longValue",
  "doubleValue",
  "stringValue",
];
const NUMBER_FIELDS = new Set(["intValue", "longValue", "doubleValue"]);
const DAY_NAMES = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];
const ACTION_OPS = {
  set: "set",
  toggle: "toggle",
  inc: "increase",
  dec: "decrease",
  from: "set_from",
};
const ACTION_KINDS = new Set(SERVICE_ACTION_KINDS);

// Accessory ids and FIRE scenario indexes a BLOCK names, so the caller reads
// only the catalogs that the decoding needs; the accessories of its
// characteristic conditions in the order they appear, whose values a
// summary reads now; and whether it has an interval, which needs the hub's
// clock.
export function blockBindings(data) {
  const accessoryIds = new Set();
  const scenarioIndexes = new Set();
  const conditionAccessoryIds = new Set();
  let hasInterval = false;
  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isRecord(value)) return;
    if (Number.isSafeInteger(value.aId)) accessoryIds.add(value.aId);
    if (Number.isSafeInteger(value.from_aId)) accessoryIds.add(value.from_aId);
    if (value.type === "scenario" && typeof value.index === "string") {
      scenarioIndexes.add(value.index);
    }
    if (value.type === "characteristic" && Number.isSafeInteger(value.aId)) {
      conditionAccessoryIds.add(value.aId);
    }
    if (value.type === "interval") hasInterval = true;
    for (const child of Object.values(value)) visit(child);
  };
  visit(data);
  return { accessoryIds, scenarioIndexes, conditionAccessoryIds, hasInterval };
}

// context: { homeRef, accessories: Map|null, rooms: Map|null,
// scenarios: Map|null, isSensitiveControl }. A null catalog was not read.
// With values (a Map from accessory id to { accessory } read now, or to
// { status } when that read failed) each characteristic condition gets its
// current value and holds_now; an accessory missing from it was not read.
// With clock ({ minutes, weekday } of the hub's wall clock now, or null
// when the hub's zone is unknown) each interval gets holds_now.
export function decodeBlock(data, context) {
  const state = {
    context,
    triggers: [],
    unrecognized: [],
    codeConditions: [],
    codeActions: [],
    records: [],
    usesTime: false,
  };
  let steps = [];
  if (isRecord(data) && Array.isArray(data.targets)) {
    steps = decodeSteps(
      data.targets,
      `${BASE_POINTER}/targets`,
      [],
      null,
      state,
    );
  } else {
    unrecognized(state, BASE_POINTER, data, "invalid_root");
  }
  return {
    steps,
    triggers: state.triggers,
    unrecognized: state.unrecognized,
    codeConditions: state.codeConditions,
    codeActions: state.codeActions,
    records: state.records,
    usesTime: state.usesTime,
  };
}

export function blockSummary(decoded, { namesResolved }) {
  return {
    format: "block",
    ...(decoded.usesTime ? { clock: "hub_local" } : {}),
    ...(namesResolved ? {} : { names: "not_resolved" }),
    triggers: decoded.triggers,
    steps: decoded.steps,
    unrecognized: decoded.unrecognized,
  };
}

function decodeSteps(list, pointer, chain, delay, state) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) {
    return [unrecognized(state, pointer, list, "not_a_list")];
  }
  return list.flatMap((node, index) =>
    decodeStep(node, `${pointer}/${index}`, chain, delay, state),
  );
}

function decodeStep(node, pointer, chain, delay, state) {
  if (!isRecord(node) || isRedacted(node)) {
    return [unrecognized(state, pointer, node)];
  }
  if (node.type === "if") return [decodeIf(node, pointer, chain, delay, state)];
  if (node.type === "service") {
    return decodeService(node, pointer, chain, delay, state);
  }
  if (node.type === "delay") {
    const seconds = millisecondsToSeconds(node.time);
    const inner = {
      seconds: (delay?.seconds ?? 0) + (seconds ?? 0),
      mode: typeof node.mode === "string" ? node.mode : null,
      ...(delay ? { nested: true } : {}),
    };
    return [
      {
        type: "delay",
        seconds,
        mode: inner.mode,
        index: Number.isSafeInteger(node.index) ? node.index : null,
        steps: decodeSteps(
          node.targets,
          `${pointer}/targets`,
          chain,
          inner,
          state,
        ),
      },
    ];
  }
  if (node.type === "clear_delay") {
    return [
      {
        type: "clear_delay",
        delay: node.index === 0 ? "all" : (node.index ?? null),
      },
    ];
  }
  if (node.type === "scenario") {
    return [decodeScenarioRun(node, state)];
  }
  if (node.type === "notify") return [decodeNotify(node)];
  // Its devices and effects are not read from the code; the text is in
  // the configuration.
  if (node.type === "code") {
    state.codeActions.push(pointer);
    return [{ type: "code", status: "not_analyzed", pointer }];
  }
  if (node.type === "http") {
    // A key may sit anywhere after the host: only scheme and host are shown
    // (shownHttpUrl), here and when withShownHttpUrls already cut the URL.
    const shown = shownHttpUrl(node.url);
    return [
      {
        type: "http",
        method: textOrNull(node.method),
        url: shown.url,
        ...(shown.path || node.path === NOT_SHOWN ? { path: NOT_SHOWN } : {}),
        ...(shown.query || node.query === NOT_SHOWN
          ? { query: NOT_SHOWN }
          : {}),
      },
    ];
  }
  return [unrecognized(state, pointer, node)];
}

const NOT_SHOWN = "not_shown";

// BLOCK data with each request URL cut to scheme and host, with path and
// query marked not_shown, before the data is redacted for a summary:
// redaction would hide a whole URL whose query carries a key, and the
// summary would lose where the request goes.
export function withShownHttpUrls(value) {
  if (Array.isArray(value)) return value.map(withShownHttpUrls);
  if (!isRecord(value)) return value;
  const copy = Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      withShownHttpUrls(child),
    ]),
  );
  if (copy.type === "http") Object.assign(copy, shownHttpUrl(copy.url));
  return copy;
}

// A notification names no device. Its text is the owner's message: data.
function decodeNotify(node) {
  const mode = typeof node.mode === "string" ? node.mode : null;
  return {
    type: "notify",
    mode,
    text: textOrNull(node.text),
    ...(mode === "PUSH"
      ? {
          to: Array.isArray(node.to)
            ? node.to.map((entry) => ({
                service_index: textOrNull(entry?.index),
                clients: Array.isArray(entry?.clients) ? entry.clients : "all",
              }))
            : "all",
        }
      : {}),
  };
}

function decodeIf(node, pointer, chain, delay, state) {
  const condition = decodeCondition(node.if, `${pointer}/if`, chain, state);
  const decoded = {
    type: "if",
    mode: node.mode === "ONCE" ? "ONCE" : "EVERY",
    condition: condition.value,
    // biome-ignore lint/suspicious/noThenProperty: mirrors the native BLOCK branch name.
    then: decodeSteps(
      node.then,
      `${pointer}/then`,
      [...chain, { text: condition.text, branch: "then" }],
      delay,
      state,
    ),
    else: decodeSteps(
      node.else,
      `${pointer}/else`,
      [...chain, { text: condition.text, branch: "else" }],
      delay,
      state,
    ),
  };
  // then_delay/else_delay repeat a branch; 0 means no repetition.
  const repeatThen = millisecondsToSeconds(node.then_delay);
  const repeatElse = millisecondsToSeconds(node.else_delay);
  if (repeatThen) decoded.repeat_then_every_seconds = repeatThen;
  if (repeatElse) decoded.repeat_else_every_seconds = repeatElse;
  return decoded;
}

function decodeCondition(node, pointer, chain, state, nested = false) {
  if (!isRecord(node) || isRedacted(node)) {
    const value = unrecognized(state, pointer, node);
    return { value, text: "unrecognized condition" };
  }
  if (node.type === "condition") {
    const items = Array.isArray(node.conditions)
      ? node.conditions.map((child, index) =>
          decodeCondition(
            child,
            `${pointer}/conditions/${index}`,
            chain,
            state,
            true,
          ),
        )
      : [];
    const any = node.mode === "OR";
    const joined = items.map(({ text }) => text).join(any ? " OR " : " AND ");
    return {
      value: { [any ? "any" : "all"]: items.map(({ value }) => value) },
      text: items.length > 1 && nested ? `(${joined})` : joined,
    };
  }
  if (node.type === "characteristic") {
    return decodeCharacteristicCondition(node, pointer, chain, state);
  }
  if (node.type === "interval") {
    state.usesTime = true;
    const from = decodeCron(node.start);
    const to = decodeCron(node.end);
    const text =
      from && to
        ? `${momentText(from)}–${momentText(to)}${daysSuffix(from.days)}`
        : "unrecognized interval";
    if (!from) unrecognized(state, `${pointer}/start`, node.start);
    if (!to) unrecognized(state, `${pointer}/end`, node.end);
    const trigger = node.trigger === true;
    if (trigger) state.triggers.push(`${text} (at start and at end)`);
    return {
      value: {
        type: "interval",
        trigger,
        from: from ? withoutDays(from) : null,
        to: to ? withoutDays(to) : null,
        ...(from ? { days: from.days } : {}),
        text,
        ...(state.context.clock === undefined
          ? {}
          : { holds_now: intervalHoldsNow(from, to, state.context.clock) }),
      },
      text,
    };
  }
  if (node.type === "cron") {
    state.usesTime = true;
    const time = decodeCron(node);
    if (!time) {
      const value = unrecognized(state, pointer, node);
      return { value, text: "unrecognized time" };
    }
    // A cron among conditions starts the BLOCK at its moment.
    state.triggers.push(time.text);
    return {
      value: { type: "time", trigger: true, ...time },
      text: time.text,
    };
  }
  if (node.type === "code") {
    state.codeConditions.push(pointer);
    return {
      value: { type: "code", status: "not_analyzed", pointer },
      text: "code condition (not analyzed)",
    };
  }
  const value = unrecognized(state, pointer, node);
  return { value, text: "unrecognized condition" };
}

function decodeCharacteristicCondition(node, pointer, chain, state) {
  const target = describeTarget(state.context, node.aId, node.sId, node.cId, {
    nativeType: node.hc,
  });
  if (!target.ref) {
    const value = unrecognized(state, pointer, node, "invalid_reference");
    return { value, text: "unrecognized condition" };
  }
  const trigger = node.trigger === true;
  if (target.sensitive) {
    // Like its own detail read: no ref, name or compared value.
    if (trigger) state.triggers.push(REDACTED_TEXT);
    state.records.push(
      sensitiveRecord(
        target,
        node.aId,
        pointer,
        trigger ? "trigger" : "condition",
      ),
    );
    return { value: REDACTED, text: REDACTED_TEXT };
  }
  const op = typeof node.cond === "string" ? node.cond : null;
  const compared = decodeValue(node.value, target);
  const held = decodeHeld(node);
  const text = `${targetText(target)} ${op ?? "?"} ${valueText(compared)}${held ? ` ${held.text}` : ""}`;
  const now = state.context.values
    ? conditionNow(state.context.values.get(node.aId), target, node, held)
    : {};
  if (trigger) state.triggers.push(text);
  state.records.push({
    ref: target.ref,
    accessoryId: node.aId,
    characteristic: target.control?.name ?? null,
    role: trigger ? "trigger" : "condition",
    pointer,
    chain,
    op,
    ...compared,
    ...(held ? { held: withoutText(held) } : {}),
    ...now,
  });
  return {
    value: {
      type: "characteristic",
      trigger,
      ...targetNames(target),
      op,
      ...compared,
      ...(held ? { held: withoutText(held) } : {}),
      ...now,
      ref: target.ref,
    },
    text,
  };
}

// What the condition's characteristic shows now and whether the condition
// is true with it: a fact at read time, not a forecast (a trigger starts
// the scenario only when its value changes). holds_now is null when the
// value is unknown (not read, read failed, device unavailable) or one
// reading cannot decide the comparison or a hold time.
function conditionNow(read, target, node, held) {
  if (read === undefined) {
    return { current: { status: "not_read" }, holds_now: null };
  }
  if (read.status) return { current: { status: read.status }, holds_now: null };
  if (!target.control) {
    return { current: { status: "not_found" }, holds_now: null };
  }
  const field = VALUE_FIELDS.find((candidate) =>
    Object.hasOwn(target.control.value ?? {}, candidate),
  );
  if (field === undefined) {
    return { current: { status: "no_value" }, holds_now: null };
  }
  const value = target.control.value[field];
  const current = {
    value,
    ...(typeof value === "number" && typeof target.control.unit === "string"
      ? { unit: target.control.unit }
      : {}),
    ...valueName(target.control, field, value),
  };
  if (read.accessory.online === false) {
    return {
      current: { ...current, device_available: false },
      holds_now: null,
    };
  }
  const holds = compareNow(node.cond, node.value, value);
  if (!held) return { current, holds_now: holds };
  // A hold needs how long the value has stood. Only «unchanged for more
  // than» is decided by a value that does not match. «Changed back within»
  // does not run as it reads (CHARACTERISTIC_HOLD), and an unknown hold is
  // not decided.
  return {
    current,
    holds_now: held.op === ">" && holds === false ? false : null,
  };
}

// The comparison as the hub's characteristic condition makes it: on the
// stored text of the value, as numbers when both sides are numbers.
function compareNow(op, expected, actual) {
  if (typeof expected !== "string") return null;
  const actualText = String(actual);
  const numbers = [Number(actualText), Number(expected)];
  const numeric =
    actualText.trim() !== "" &&
    expected.trim() !== "" &&
    numbers.every(Number.isFinite);
  const equal = numeric ? numbers[0] === numbers[1] : actualText === expected;
  if (op === "=") return equal;
  if (op === "!=") return !equal;
  if (!numeric) return null;
  if (op === ">") return numbers[0] > numbers[1];
  if (op === ">=") return numbers[0] >= numbers[1];
  if (op === "<") return numbers[0] < numbers[1];
  if (op === "<=") return numbers[0] <= numbers[1];
  return null;
}

// Whether the hub's wall clock is inside an interval between two daily
// times. Sun, date and offset forms are not decided, nor, on restricted
// days, the part of an overnight interval after midnight: which day the
// hub counts it to was not observed.
function intervalHoldsNow(from, to, clock) {
  if (clock === null) return null;
  const start = dailyMinutes(from);
  const end = dailyMinutes(to);
  if (start === null || end === null || start === end) return null;
  const now = clock.minutes;
  const overnight = start > end;
  const inside = overnight
    ? now >= start || now < end
    : now >= start && now < end;
  if (!inside || from.days === "every day") return inside;
  if (!Array.isArray(from.days) || (overnight && now < end)) return null;
  return from.days.includes(clock.weekday);
}

function dailyMinutes(time) {
  if (!time?.at || time.date || time.offset_seconds) return null;
  const [hours, minutes] = time.at.split(":").map(Number);
  return hours * 60 + minutes;
}

function decodeService(node, pointer, chain, delay, state) {
  if (!Array.isArray(node.characteristics)) {
    return [unrecognized(state, pointer, node)];
  }
  const actions = [];
  const records = [];
  node.characteristics.forEach((action, index) => {
    const actionPointer = `${pointer}/characteristics/${index}`;
    if (
      !isRecord(action) ||
      isRedacted(action) ||
      !ACTION_KINDS.has(action.type)
    ) {
      actions.push(unrecognized(state, actionPointer, action));
      return;
    }
    const target = describeTarget(
      state.context,
      node.aId,
      node.sId,
      action.cId,
      { nativeType: action.hc },
    );
    if (!target.ref) {
      actions.push(
        unrecognized(state, actionPointer, action, "invalid_reference"),
      );
      return;
    }
    if (target.sensitive) {
      actions.push(REDACTED);
      records.push(sensitiveRecord(target, node.aId, actionPointer, "action"));
      return;
    }
    const op = ACTION_OPS[action.type];
    if (action.type === "from") {
      const source = decodeFromSource(
        action,
        actionPointer,
        chain,
        delay,
        state,
      );
      actions.push({ op, ...targetNames(target), source, ref: target.ref });
      records.push({
        ref: target.ref,
        accessoryId: node.aId,
        characteristic: target.control?.name ?? null,
        role: "action",
        pointer: actionPointer,
        chain,
        op,
        ...(typeof source.ref === "string" ? { source_ref: source.ref } : {}),
        ...(delay ? { delay } : {}),
      });
      return;
    }
    const value =
      action.type === "toggle"
        ? {}
        : decodeValue(action.value, target, {
            // increase/decrease steps are numeric even when the target is
            // not in the catalog.
            numeric: action.type !== "set",
          });
    actions.push({
      op,
      ...targetNames(target),
      ...value,
      ref: target.ref,
    });
    records.push({
      ref: target.ref,
      accessoryId: node.aId,
      characteristic: target.control?.name ?? null,
      role: "action",
      pointer: actionPointer,
      chain,
      op,
      ...value,
      ...(delay ? { delay } : {}),
    });
  });
  for (const record of records) {
    const siblings = records
      .filter((other) => other !== record)
      .map((other) =>
        other.sensitive
          ? REDACTED
          : {
              characteristic: other.characteristic,
              op: other.op,
              ...(other.value === undefined ? {} : { value: other.value }),
              ...(other.unit === undefined ? {} : { unit: other.unit }),
              ...(other.value_name === undefined
                ? {}
                : { value_name: other.value_name }),
            },
      );
    if (siblings.length > 0) record.same_device_actions = siblings;
    state.records.push(record);
  }
  return actions;
}

// The characteristic a from action copies. It is read by the rule, so it
// gets a relation of its own (role source), apart from the actions on the
// target device.
function decodeFromSource(action, pointer, chain, delay, state) {
  const source = describeTarget(
    state.context,
    action.from_aId,
    action.from_sId,
    action.from_cId,
    { nativeType: action.from_hc },
  );
  if (!source.ref) return { binding: "invalid_reference" };
  if (source.sensitive) {
    state.records.push(
      sensitiveRecord(source, action.from_aId, pointer, "source"),
    );
    return REDACTED;
  }
  state.records.push({
    ref: source.ref,
    accessoryId: action.from_aId,
    characteristic: source.control?.name ?? null,
    role: "source",
    pointer,
    chain,
    op: ACTION_OPS.from,
    ...(delay ? { delay } : {}),
  });
  return { ...targetNames(source), ref: source.ref };
}

function decodeScenarioRun(node, state) {
  const { context } = state;
  const index = typeof node.index === "string" ? node.index : null;
  const known = index === null ? null : context.scenarios?.get(index);
  return {
    type: "run_scenario",
    mode: typeof node.mode === "string" ? node.mode : null,
    scenario_ref:
      index === null
        ? null
        : `${context.homeRef}/scenario/${encodeURIComponent(index)}`,
    scenario_name: known?.name ?? null,
    ...(known ? { active: known.active === true } : {}),
    ...(context.scenarios && index !== null && !known
      ? { binding: "not_found" }
      : {}),
  };
}

// Public fields of one relation role: what the scenario does with the
// selected entity, in which branch, under which conditions and after which
// delay. `when` joins the enclosing if conditions, time included.
export function relationRole(record) {
  if (record.sensitive) return REDACTED;
  const grouped = record.chain.length > 1;
  const when = record.chain
    .map(({ text, branch }) => {
      if (branch === "else") return `not (${text})`;
      return grouped && / (?:AND|OR) /.test(text) ? `(${text})` : text;
    })
    .join(" AND ");
  return {
    role: record.role,
    op: record.op,
    ...(Object.hasOwn(record, "value") ? { value: record.value } : {}),
    ...(record.unit === undefined ? {} : { unit: record.unit }),
    ...(record.value_name === undefined
      ? {}
      : { value_name: record.value_name }),
    ...(record.value_status === undefined
      ? {}
      : { value_status: record.value_status }),
    ...(record.held ? { held: record.held } : {}),
    ...(record.current ? { current: record.current } : {}),
    ...(Object.hasOwn(record, "holds_now")
      ? { holds_now: record.holds_now }
      : {}),
    ...(record.role === "action"
      ? { branch: record.chain.at(-1)?.branch ?? null }
      : {}),
    ...(when ? { when } : {}),
    ...(record.delay ? { delay: record.delay } : {}),
    ...(record.same_device_actions
      ? { same_device_actions: record.same_device_actions }
      : {}),
    pointer: record.pointer,
  };
}

function decodeCron(node) {
  if (!isRecord(node) || typeof node.cron !== "string") return null;
  const fields = node.cron.trim().split(/\s+/);
  if (fields.length !== 7) return null;
  const [second, minute, hour, dayOfMonth, month, dayOfWeek, year] = fields;
  const mode = node.mode ?? "NONE";
  const offset = node.offset ?? 0;
  if (!Number.isSafeInteger(offset)) return null;
  if (mode === "SUNRISE" || mode === "SUNSET") {
    const days = decodeDays(dayOfWeek);
    if (
      !days ||
      second !== "0" ||
      minute !== "0" ||
      !["0", "12"].includes(hour) ||
      dayOfMonth !== "?" ||
      month !== "*" ||
      year !== "*"
    ) {
      return null;
    }
    const sun = mode === "SUNRISE" ? "sunrise" : "sunset";
    return withText({ sun, offset_seconds: offset, days });
  }
  if (mode !== "NONE") return null;
  const suffix = offset === 0 ? {} : { offset_seconds: offset };
  const clock = clockTime(hour, minute, second);
  if (clock && dayOfMonth === "?" && month === "*" && year === "*") {
    const days = decodeDays(dayOfWeek);
    return days ? withText({ at: clock, days, ...suffix }) : null;
  }
  if (
    clock &&
    /^\d{1,2}$/.test(dayOfMonth) &&
    /^\d{1,2}$/.test(month) &&
    dayOfWeek === "?" &&
    /^\d{4}$/.test(year)
  ) {
    const date = `${year}-${month.padStart(2, "0")}-${dayOfMonth.padStart(2, "0")}`;
    return withText({ date, at: clock, ...suffix });
  }
  const every = everyInterval(second, minute, hour);
  if (every && dayOfMonth === "?" && month === "*" && year === "*") {
    const days = decodeDays(dayOfWeek);
    return days ? withText({ every, days, ...suffix }) : null;
  }
  return null;
}

function clockTime(hour, minute, second) {
  if (second !== "0" || !/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) {
    return null;
  }
  const h = Number(hour);
  const m = Number(minute);
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function everyInterval(second, minute, hour) {
  const step = (field) => /^0\/(\d{1,2})$/.exec(field)?.[1];
  if (second === "0" && minute === "0" && step(hour)) {
    return { hours: Number(step(hour)) };
  }
  if (second === "0" && step(minute) && hour === "*") {
    return { minutes: Number(step(minute)) };
  }
  if (step(second) && minute === "*" && hour === "*") {
    return { seconds: Number(step(second)) };
  }
  return null;
}

function decodeDays(field) {
  if (field === "*") return "every day";
  const days = [];
  for (const part of field.split(",")) {
    const range = /^([A-Z]{3})-([A-Z]{3})$/.exec(part);
    if (range) {
      const start = DAY_NAMES.indexOf(range[1]);
      const end = DAY_NAMES.indexOf(range[2]);
      if (start < 0 || end < 0) return null;
      for (let day = start; ; day = (day + 1) % 7) {
        days.push(DAY_NAMES[day]);
        if (day === end) break;
      }
      continue;
    }
    if (!DAY_NAMES.includes(part)) return null;
    days.push(part);
  }
  const unique = DAY_NAMES.filter((day) => days.includes(day));
  return unique.length === 7 ? "every day" : unique;
}

function withText(time) {
  const days =
    time.every && time.days === "every day" ? "" : daysSuffix(time.days);
  return { ...time, text: `${momentText(time)}${days}` };
}

function momentText(time) {
  let text;
  if (time.sun) {
    text =
      time.offset_seconds === 0
        ? time.sun
        : `${durationText(Math.abs(time.offset_seconds))} ${time.offset_seconds < 0 ? "before" : "after"} ${time.sun}`;
    return text;
  }
  if (time.every) {
    const [[unit, amount]] = Object.entries(time.every);
    text = `every ${amount} ${{ hours: "h", minutes: "min", seconds: "s" }[unit]}`;
  } else if (time.date) {
    text = `${time.date} ${time.at}`;
  } else {
    text = time.at;
  }
  if (time.offset_seconds) {
    text += ` ${time.offset_seconds < 0 ? "-" : "+"}${durationText(Math.abs(time.offset_seconds))}`;
  }
  return text;
}

function daysSuffix(days) {
  if (days === undefined) return "";
  return days === "every day" ? " every day" : ` ${days.join(",")}`;
}

function withoutDays({ days: _days, text: _text, ...time }) {
  return time;
}

function durationText(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return (
    [
      hours ? `${hours} h` : "",
      minutes ? `${minutes} min` : "",
      rest ? `${rest} s` : "",
    ]
      .filter(Boolean)
      .join(" ") || "0 s"
  );
}

function decodeHeld(node) {
  if (typeof node.timeCond !== "string" || node.timeCond === "") return null;
  const seconds = millisecondsToSeconds(node.time);
  if (node.timeCond === ">") {
    return {
      op: ">",
      seconds,
      text: `and unchanged for more than ${durationText(seconds ?? 0)}`,
    };
  }
  if (node.timeCond === "<") {
    return {
      op: "<",
      seconds,
      text: `and changed back within ${durationText(seconds ?? 0)} (the hub runs «then» at once and «else» on the change back)`,
    };
  }
  return {
    op: node.timeCond,
    seconds,
    text: `held ${node.timeCond} ${seconds ?? "?"} s`,
  };
}

function describeTarget(context, aId, sId, cId, { nativeType }) {
  const valid = [aId, sId, cId].every(
    (id) => Number.isSafeInteger(id) && id >= 0,
  );
  const accessory = valid
    ? (context.values?.get(aId)?.accessory ?? context.accessories?.get(aId))
    : undefined;
  const service = accessory?.services?.find((item) => item?.sId === sId);
  const control = service?.characteristics?.find(
    (item) => item?.cId === cId,
  )?.control;
  return {
    ref: valid
      ? `${context.homeRef}/accessory/${aId}/service/${sId}/characteristic/${cId}`
      : null,
    accessoryId: aId,
    serviceId: sId,
    accessory,
    service,
    control: isRecord(control) ? control : undefined,
    nativeType: typeof nativeType === "string" ? nativeType : null,
    room:
      accessory && context.rooms
        ? (context.rooms.get(accessory.roomId) ?? null)
        : null,
    sensitive:
      isRecord(control) && context.isSensitiveControl?.(control) === true,
    // A device whose read failed is not known to be gone.
    resolved:
      context.accessories != null &&
      context.values?.get(aId)?.status !== "read_failed",
  };
}

function targetNames(target) {
  return {
    device: textOrNull(target.accessory?.name),
    room: textOrNull(target.room),
    service: textOrNull(target.service?.name),
    characteristic: textOrNull(target.control?.name),
    characteristic_type: textOrNull(target.control?.type) ?? target.nativeType,
    ...(target.resolved && !target.control ? { binding: "not_found" } : {}),
  };
}

function targetText(target) {
  if (!target.accessory) {
    return `accessory ${target.accessoryId} / service ${target.serviceId}: ${target.nativeType ?? "characteristic"}`;
  }
  const service =
    target.service?.name && target.service.name !== target.accessory.name
      ? ` / ${target.service.name}`
      : "";
  const characteristic =
    target.control?.name ?? target.nativeType ?? "characteristic";
  return `${target.accessory.name}${service}: ${characteristic}`;
}

function decodeValue(raw, target, { numeric = false } = {}) {
  if (typeof raw !== "string") {
    return { value: raw === undefined ? null : raw, value_status: "not_text" };
  }
  const field = VALUE_FIELDS.find((candidate) =>
    Object.hasOwn(target.control?.value ?? {}, candidate),
  );
  let value = raw;
  if (field === "boolValue" && (raw === "true" || raw === "false")) {
    value = raw === "true";
  } else if (
    (NUMBER_FIELDS.has(field) || (numeric && field === undefined)) &&
    raw.trim() !== "" &&
    Number.isFinite(Number(raw))
  ) {
    value = Number(raw);
  }
  const unit =
    typeof value === "number" && typeof target.control?.unit === "string"
      ? target.control.unit
      : undefined;
  return {
    value,
    ...(unit === undefined ? {} : { unit }),
    ...valueName(target.control, field, value),
  };
}

function valueName(control, field, value) {
  const named = Array.isArray(control?.validValues)
    ? control.validValues.find((candidate) => {
        const typed = candidate?.value?.[field];
        return typed !== undefined && Object.is(typed, value);
      })
    : undefined;
  return typeof named?.name === "string" ? { value_name: named.name } : {};
}

function valueText({ value, unit, value_name: valueName }) {
  // Quoted strings stay distinct from numbers and booleans.
  const shown =
    typeof value === "string" || (value !== null && typeof value === "object")
      ? JSON.stringify(value)
      : String(value);
  const base = `${shown}${unit ? ` ${unit}` : ""}`;
  return valueName ? `${base} (${valueName})` : base;
}

function unrecognized(state, pointer, node, reason) {
  const nativeType =
    isRecord(node) && typeof node.type === "string" && !isRedacted(node)
      ? node.type
      : null;
  const entry = {
    pointer,
    native_type: nativeType,
    ...(reason
      ? { reason }
      : isRedacted(node)
        ? { reason: "redacted" }
        : nativeType === null
          ? { reason: "not_a_node" }
          : {}),
  };
  state.unrecognized.push(entry);
  return { type: "unrecognized", ...entry };
}

function textOrNull(value) {
  return typeof value === "string" ? value : null;
}

function millisecondsToSeconds(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value / 1000
    : null;
}

function withoutText({ text: _text, ...rest }) {
  return rest;
}

const REDACTED = { redacted: true, reason: "sensitive_native_data" };
const REDACTED_TEXT = "[REDACTED] condition";

// A role on a sensitive characteristic still counts for the entity it
// belongs to, but reads only as the redacted marker.
function sensitiveRecord(target, accessoryId, pointer, role) {
  return { ref: target.ref, accessoryId, sensitive: true, role, pointer };
}

function isRedacted(value) {
  return (
    isRecord(value) &&
    value.redacted === true &&
    value.reason === "sensitive_native_data"
  );
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
