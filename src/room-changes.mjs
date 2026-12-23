// Deleting a room and the order of the rooms. As the owner's hub does it
// (research/protocol/2026-12-23-rooms.md): room.delete keeps the devices and
// puts them in a room of the hub's own choice, a new room gets the id after
// the largest one, which a deleted room may have had, and room.orders changes only the rooms it is sent, without an event.
import {
  configuredHomeRef,
  isUncertainWriteError,
  isUnreadError,
  parseConfiguredHomeRef,
  parseRoomRef,
} from "./change-refs.mjs";
import {
  applicationTime,
  compareApplication,
  finishWithoutEffect,
  forbidUnexpectedFields,
  isAppliedAfter,
  isPendingApplyIntent,
  isPendingRestoreIntent,
  latestApplied,
  publicCandidates,
  recordUnknownCreate,
  settleApplyBeforeUndo,
  settleSentApply,
  settleSentUndo,
  unsettledWriteNext,
  writeChange,
} from "./change-write.mjs";
import {
  changeStillInEffect,
  failedVerification,
  freshVerification,
} from "./native-values.mjs";
import { roomSnapshot } from "./placement-rooms.mjs";
import {
  compareRooms,
  redactSensitiveText,
  SprutHubError,
} from "./spruthub-client.mjs";

export const ROOM_DELETE = "room_delete";
export const ROOM_ORDER = "room_order";

const PREPARE_FIELDS = {
  [ROOM_DELETE]: ["operation", "target_ref", "room_ref", "reason"],
  [ROOM_ORDER]: ["operation", "target_ref", "room_refs", "position", "reason"],
};

export function isRoomChangeKind(kind) {
  return Object.hasOwn(PREPARE_FIELDS, kind);
}

export function roomChangeContract(operation) {
  return operation === ROOM_DELETE
    ? {
        write:
          "room.delete({id}), then accessory.update({id,roomId}) for each device that is to go to room_ref",
        fields: {
          target_ref: "the room to delete, from home_overview",
          room_ref: {
            optional: true,
            note: "The room its devices go to. Without it the hub puts them in a room of its own choice; the applied change names it.",
          },
          reason: "required",
        },
        devices:
          "They stay on the hub and keep their names, scenarios and links; only their room changes.",
        restore:
          "creates the room again under a new ref, with its name, place in the order and visibility, and returns the devices nobody has moved since",
        restore_supported: true,
      }
    : {
        write: "room.orders({orders:[{id,order}]})",
        fields: {
          target_ref: "home_ref",
          room_refs:
            "one or more visible rooms in the wanted order; they are placed together, the others keep their relative order",
          position: {
            optional: true,
            default: 0,
            note: "0-based place among the other visible rooms; 0 puts room_refs first.",
          },
          reason: "required",
        },
        hidden_rooms: "come after the visible ones, as in the hub's web client",
        restore:
          "writes back the former order while the rooms are as this change left them",
        restore_supported: true,
      };
}

export async function prepareRoomChange(ctx, input) {
  forbidUnexpectedFields(
    input,
    Object.keys(input).filter(
      (field) => !PREPARE_FIELDS[input.operation].includes(field),
    ),
    input.operation,
  );
  return input.operation === ROOM_DELETE
    ? prepareRoomDelete(ctx, input)
    : prepareRoomOrder(ctx, input);
}

export function applyRoomChange(ctx, change) {
  if (
    ["applied", "restored", "conflict", "not_owned"].includes(change.status)
  ) {
    return ctx.publicStored(change);
  }
  return change.kind === ROOM_DELETE
    ? applyRoomDelete(ctx, change)
    : applyRoomOrder(ctx, change);
}

// Reads only: what a stopped apply or undo has still to send waits for the
// same call.
export async function getRoomChange(ctx, change) {
  if (isPendingApplyIntent(change)) {
    return change.kind === ROOM_DELETE
      ? settleRoomDelete(ctx, change, { send: false })
      : settleRoomOrder(ctx, change, "apply");
  }
  if (isPendingRestoreIntent(change)) {
    if (change.kind === ROOM_ORDER) {
      return settleRoomOrder(ctx, change, "restore");
    }
    return change.recreated_room_id === undefined
      ? recordUnknownRoom(ctx, change)
      : settleRoomReturn(ctx, change, { send: false });
  }
  if (change.status !== "applied") return ctx.publicStored(change);
  let rooms;
  try {
    rooms = await readRooms(ctx);
    if (change.kind === ROOM_DELETE) {
      await placeDevices(ctx, change, { send: false });
    }
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return publicRoomChange(change, {
      verification: failedVerification(error),
    });
  }
  const holds =
    change.kind === ROOM_DELETE
      ? // Another room may have the freed id by now.
        !rooms.some(
          ({ id, name }) =>
            id === change.room_id && name === change.baseline_snapshot.name,
        )
      : placedAs(change.orders, rooms) === "to";
  return publicRoomChange(change, {
    verification: freshVerification(
      change.kind === ROOM_DELETE
        ? holds
          ? "room_absent"
          : "room_present"
        : holds
          ? "requested_order_observed"
          : "rooms_changed_since",
    ),
  });
}

export function restoreRoomChange(ctx, change) {
  if (change.status === "restored") return ctx.publicStored(change);
  if (
    change.native_write_sent !== true ||
    ["prepared", "not_applied", "not_owned"].includes(change.status)
  ) {
    return finishNotApplied(ctx, change);
  }
  return change.kind === ROOM_DELETE
    ? restoreRoomDelete(ctx, change)
    : restoreRoomOrder(ctx, change);
}

// ---- The order of the rooms ------------------------------------------------

async function prepareRoomOrder(ctx, input) {
  parseConfiguredHomeRef(input.target_ref, ctx.hubSerial);
  if (!Array.isArray(input.room_refs) || input.room_refs.length === 0) {
    throw invalidValue(
      "room_refs must name one or more rooms in the wanted order.",
    );
  }
  const ids = input.room_refs.map((ref) => parseRoomRef(ref, ctx.hubSerial));
  if (new Set(ids).size !== ids.length) {
    throw invalidValue("room_refs names the same room more than once.");
  }
  const rooms = await readRooms(ctx);
  const moved = ids.map((id) => requireRoom(rooms, id));
  const hiddenRoom = moved.find(isHidden);
  if (hiddenRoom) {
    throw invalidValue(
      `Room "${redactSensitiveText(hiddenRoom.name)}" is hidden and has no place among the visible rooms. Show it first with room_visible.`,
    );
  }
  const shown = rooms.filter((room) => !isHidden(room));
  const others = shown.filter(({ id }) => !ids.includes(id));
  const position = input.position ?? 0;
  if (position > others.length) {
    throw invalidValue(
      `position must be between 0 and ${others.length}, the number of the other visible rooms.`,
    );
  }
  const wanted = others.toSpliced(position, 0, ...moved);
  if (wanted.every((room, index) => room === shown[index])) {
    return {
      status: "already_desired",
      operation: ROOM_ORDER,
      target_ref: input.target_ref,
      rooms: publicRooms(ctx.hubSerial, rooms),
      native_write_sent: false,
      verification: freshVerification("room_order_already_desired"),
    };
  }
  const after = [...wanted, ...rooms.filter(isHidden)].map((room, index) => ({
    ...room,
    order: index + 1,
  }));
  return savePrepared(ctx, input, {
    room_name: moved.map(({ name }) => name).join(", "),
    rooms_before: rooms,
    rooms_after: after,
    orders: after
      .map((room) => ({
        room_id: room.id,
        from: requireRoom(rooms, room.id).order,
        to: room.order,
      }))
      .filter(({ from, to }) => from !== to),
    last_verification: freshVerification("baseline_room_order_observed"),
  });
}

async function applyRoomOrder(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getRoomChange(ctx, change),
  );
  if (settled) return settled;
  const place = ({ id, order, visible }) => `${id}:${order}:${visible}`;
  const live = await readRooms(ctx);
  if (live.map(place).join() !== change.rooms_before.map(place).join()) {
    return finishConflict(ctx, change, "rooms_changed_since");
  }
  return sendOrders(
    ctx,
    change,
    "apply",
    change.orders.map(({ room_id: id, to }) => ({ id, order: to })),
  );
}

async function restoreRoomOrder(ctx, change) {
  const settled = await settleApplyBeforeUndo(ctx, change, () =>
    getRoomChange(ctx, change),
  );
  if (settled) return settled;
  const later = latestApplied(
    (await ctx.store.list()).filter(
      (other) =>
        other.id !== change.id &&
        other.kind === ROOM_ORDER &&
        other.home_ref === change.home_ref &&
        changeStillInEffect(other) &&
        isAppliedAfter(other, change),
    ),
  );
  if (later) {
    return finishConflict(ctx, change, "later_owned_change", {
      restore_first_change_id: later.id,
    });
  }
  const rooms = await readRooms(ctx);
  const placed = placedAs(change.orders, rooms);
  if (placed === "from") {
    return ctx.finishNative(change, "restored", undefined, {
      last_verification: freshVerification("baseline_room_order_observed"),
    });
  }
  if (placed !== "to") return finishConflict(ctx, change, "manual_change");
  const orders = change.orders.map(({ room_id: id, from }) => ({
    id,
    order: from,
  }));
  return sendOrders(ctx, change, "restore", [
    ...orders,
    ...movedAside(rooms, orders),
  ]);
}

// Rooms made since in a place that goes back to another room come last.
function movedAside(rooms, orders) {
  const own = new Set(orders.map(({ id }) => id));
  const taken = new Set(orders.map(({ order }) => order));
  const last = Math.max(...taken, ...rooms.map(({ order }) => order ?? 0));
  return rooms
    .filter(({ id, order }) => !own.has(id) && taken.has(order))
    .map(({ id }, index) => ({ id, order: last + index + 1 }));
}

function sendOrders(ctx, change, direction, orders) {
  return writeChange(ctx, change, direction, {
    send: () => ctx.client.orderRooms(orders),
    settle: () => settleRoomOrder(ctx, change, direction),
  });
}

async function settleRoomOrder(ctx, change, direction) {
  let placed;
  try {
    placed = placedAs(change.orders, await readRooms(ctx));
  } catch (error) {
    return finishUnknown(ctx, change, error);
  }
  const apply = direction === "apply";
  if (placed === (apply ? "to" : "from")) {
    return ctx.finishNative(change, apply ? "applied" : "restored", undefined, {
      last_verification: freshVerification(
        apply ? "requested_order_observed" : "baseline_room_order_observed",
      ),
    });
  }
  return placed === (apply ? "from" : "to")
    ? finishWithoutEffect(ctx, change, "previous_room_order_still_present")
    : finishConflict(
        ctx,
        change,
        apply ? "rooms_changed_since" : "manual_change",
      );
}

// Where the rooms this change moved are now: all where it put them (to), all
// where they were (from), or neither. A room deleted since has no place.
function placedAs(orders, rooms) {
  const live = new Map(rooms.map(({ id, order }) => [id, order]));
  const placed = orders.filter(({ room_id: id }) => live.has(id));
  if (placed.length === 0) return "from";
  return ["to", "from"].find((side) =>
    placed.every((entry) => live.get(entry.room_id) === entry[side]),
  );
}

// ---- Deleting a room -------------------------------------------------------

async function prepareRoomDelete(ctx, input) {
  const id = parseRoomRef(input.target_ref, ctx.hubSerial);
  const rooms = await readRooms(ctx);
  const room = requireRoom(rooms, id);
  const destination =
    input.room_ref === undefined
      ? undefined
      : requireRoom(rooms, parseRoomRef(input.room_ref, ctx.hubSerial));
  if (destination === room) {
    throw invalidValue(
      "room_ref is the room to delete; name another room for its devices.",
    );
  }
  if (rooms.length === 1) {
    throw invalidValue("This is the only room of the home.");
  }
  const devices = (await ctx.client.listAccessoriesInRoom(id)).map(
    ({ id: deviceId, name }) => ({ id: deviceId, name }),
  );
  const prepared = await savePrepared(ctx, input, {
    room_id: id,
    room_name: room.name,
    baseline_snapshot: room,
    devices,
    ...(destination
      ? { destination: { room_id: destination.id, name: destination.name } }
      : {}),
    last_verification: freshVerification("baseline_room_observed"),
  });
  return devices.length > 0 && !destination
    ? {
        ...prepared,
        tell_owner:
          "This room has devices, and the hub would move them to a room of its own choice. Unless the owner has said that it does not matter, ask which room they go to and prepare again with room_ref.",
      }
    : prepared;
}

async function applyRoomDelete(ctx, change) {
  const settled = await settleSentApply(change, () =>
    isPendingApplyIntent(change)
      ? settleRoomDelete(ctx, change, { send: true })
      : getRoomChange(ctx, change),
  );
  if (settled) return settled;
  const room = await ctx.client.getRoom(change.room_id);
  if (room === null) return finishConflict(ctx, change, "room_missing");
  if (
    change.destination &&
    (await ctx.client.getRoom(change.destination.room_id)) === null
  ) {
    return finishConflict(ctx, change, "destination_room_missing");
  }
  const inRoom = new Set(
    (await ctx.client.listAccessoriesInRoom(change.room_id)).map(
      ({ id }) => id,
    ),
  );
  const devices = change.devices.filter(({ id }) => inRoom.has(id));
  if (
    room.name !== change.baseline_snapshot.name ||
    devices.length !== inRoom.size
  ) {
    return finishConflict(ctx, change, "room_changed_since");
  }
  change.devices = devices;
  change.baseline_snapshot = roomSnapshot(room);
  return writeChange(ctx, change, "apply", {
    send: () => ctx.client.deleteRoom(change.room_id),
    settle: () => settleRoomDelete(ctx, change, { send: true }),
  });
}

async function settleRoomDelete(ctx, change, { send }) {
  let waiting;
  try {
    if ((await ctx.client.getRoom(change.room_id)) !== null) {
      return finishWithoutEffect(ctx, change, "room_still_present");
    }
    waiting = await placeDevices(ctx, change, {
      roomId: change.destination?.room_id,
      send,
    });
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return finishUnknown(ctx, change, error);
  }
  return ctx.finishNative(
    change,
    waiting ? "uncertain" : "applied",
    undefined,
    {
      last_verification: freshVerification(
        waiting ? "devices_not_moved_yet" : "room_absent",
      ),
    },
  );
}

async function restoreRoomDelete(ctx, change) {
  if (
    isPendingApplyIntent(change) &&
    (await ctx.client.getRoom(change.room_id)) !== null
  ) {
    return finishNotApplied(ctx, change);
  }
  if (change.recreated_room_id !== undefined) {
    return settleRoomReturn(ctx, change, { send: true });
  }
  const settled = await settleSentUndo(ctx, change, () =>
    recordUnknownRoom(ctx, change),
  );
  if (settled) return settled;
  const rooms = await readRooms(ctx);
  const { name } = change.baseline_snapshot;
  if (
    ctx.resendUnconfirmed !== true &&
    rooms.some((room) => room.name === name)
  ) {
    return finishConflict(ctx, change, "room_name_in_use");
  }
  for (const device of change.devices) device.outcome = undefined;
  change.rooms_before_undo = rooms.map(({ id }) => id);
  return writeChange(ctx, change, "restore", {
    send: () => ctx.client.createRoom(name),
    settle: async (lostReply, room) => {
      if (lostReply) return recordUnknownRoom(ctx, change);
      change.recreated_room_id = room.id;
      await ctx.store.save(change);
      return settleRoomReturn(ctx, change, { send: true });
    },
  });
}

function recordUnknownRoom(ctx, change) {
  return recordUnknownCreate(ctx, change, {
    list: () => readRooms(ctx),
    before: change.rooms_before_undo,
    isAlike: ({ name }) => name === change.baseline_snapshot.name,
    candidateOf: ({ id, name }) => ({
      ref: `${change.home_ref}/room/${id}`,
      name,
    }),
    field: "candidate_rooms",
    reason: "room_creation_outcome_unknown",
    results: {
      observed: "matching_room_observed",
      missing: "matching_room_missing",
    },
  });
}

async function settleRoomReturn(ctx, change, { send }) {
  let waiting;
  try {
    const settings = await returnRoomSettings(ctx, change, { send });
    if (settings === null) {
      return finishConflict(ctx, change, "recreated_room_missing");
    }
    waiting = settings.waiting;
    if (
      await placeDevices(ctx, change, {
        roomId: change.recreated_room_id,
        send,
      })
    ) {
      waiting = true;
    }
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return finishUnknown(ctx, change, error);
  }
  return ctx.finishNative(
    change,
    waiting ? "uncertain" : "restored",
    undefined,
    {
      last_verification: freshVerification(
        waiting ? "room_not_whole_yet" : "deleted_room_recreated",
      ),
    },
  );
}

// The place in the order and the visibility of the room put back, each once:
// what the owner sets afterwards stays. A place another room has taken since
// is left to it. Null when the room is gone again.
async function returnRoomSettings(ctx, change, { send }) {
  const { order, visible } = change.baseline_snapshot;
  const id = change.recreated_room_id;
  const read = async () => {
    const rooms = await readRooms(ctx);
    const room = rooms.find((candidate) => candidate.id === id);
    return (
      room && {
        order: order === null || room.order === order,
        visible: visible !== false || room.visible === false,
        taken: rooms.some((other) => other !== room && other.order === order),
      }
    );
  };
  let now = await read();
  if (!now) return null;
  if (change.room_settled) return { waiting: false };
  if (send) {
    const writes = [
      ...(now.order || now.taken
        ? []
        : [() => ctx.client.orderRooms([{ id, order }])]),
      ...(now.visible
        ? []
        : [() => ctx.client.updateRoom(id, { visible: false })]),
    ];
    for (const write of writes) {
      try {
        await write();
      } catch (error) {
        // Refused or lost: the read after it tells, the same call repeats it.
        if (error.requestSent !== true) throw error;
      }
    }
    if (writes.length > 0) now = await read();
    if (!now) return null;
  }
  const left = ["order", "visible"].filter((setting) => !now[setting]);
  const waiting = !now.visible || !(now.order || now.taken);
  change.settings_not_restored = left.length > 0 ? left : undefined;
  change.room_settled = !waiting || undefined;
  return { waiting };
}

const LEFT_WAITING = ["not_confirmed", "hub_refused"];

// Moves the devices of the change to a room (left out: they stay where the hub
// put them) and records where each is. One moved by somebody since stays. Tells
// whether a move is still to be made or confirmed.
async function placeDevices(ctx, change, { roomId, send }) {
  const read = async () =>
    new Map(
      (await ctx.client.listAccessories()).map((device) => [
        device.id,
        device.roomId,
      ]),
    );
  const open = change.devices.filter(
    ({ outcome }) => outcome === undefined || LEFT_WAITING.includes(outcome),
  );
  let places = await read();
  // The hub puts all the devices of a deleted room in one. If that could not
  // be read at once, a device found elsewhere has been moved since.
  const origin = mostCommon(
    open.map(({ id }) => places.get(id)).filter((id) => id !== roomId),
  );
  for (const device of open) device.room_id ??= origin;
  if (send && roomId !== undefined) {
    const moving = open.filter(
      ({ id, room_id: from }) =>
        places.has(id) && places.get(id) === from && from !== roomId,
    );
    for (const device of moving) {
      device.outcome = "not_confirmed";
      try {
        await ctx.client.updateAccessory({ id: device.id, roomId });
      } catch (error) {
        if (!isUncertainWriteError(error)) device.outcome = "hub_refused";
      }
    }
    if (moving.length > 0) places = await read();
  }
  const rooms = new Map(
    (await readRooms(ctx)).map(({ id, name }) => [id, name]),
  );
  for (const device of change.devices) {
    const at = places.get(device.id);
    device.place =
      at === undefined
        ? undefined
        : { room_id: at, name: rooms.get(at) ?? null };
    if (!open.includes(device)) continue;
    if (at === undefined) device.outcome = "missing";
    else if (at === (roomId ?? device.room_id)) {
      device.outcome = "done";
      device.room_id = at;
    } else if (at !== device.room_id) device.outcome = "changed_since";
    else device.outcome ??= "not_confirmed";
  }
  return open.some(({ outcome }) => LEFT_WAITING.includes(outcome));
}

function mostCommon(ids) {
  const count = (id) => ids.filter((other) => other === id).length;
  return ids.toSorted((left, right) => count(right) - count(left))[0];
}

// ---- Rooms under new ids ---------------------------------------------------

// The undo of a deletion makes the room anew, and the hub gives it the next id
// after the largest: often a new one, sometimes one another room had. So an id
// a change saved means the room that had it then, and is followed through the
// deletions made after that, by their time. The change gets the ids the rooms
// have now. Returned are the deletions still in effect met on the way, under
// the part of the change whose room they took.
export function followRecreatedRooms(change, stored) {
  const deletions = stored
    .filter(
      (other) =>
        other.kind === ROOM_DELETE &&
        other.home_ref === change.home_ref &&
        other.id !== change.id &&
        (other.recreated_room_id !== undefined || changeStillInEffect(other)),
    )
    .toSorted(compareApplication);
  const taken = new Map();
  if (deletions.length === 0) return taken;
  // When an id already followed became true.
  const followed = { ...change.rooms_followed };
  const follow = (name, part, field = "room_id") => {
    if (part?.[field] === undefined) return;
    for (;;) {
      const deletion = deletions.find(
        (other) =>
          other.room_id === part[field] &&
          (followed[name] === undefined
            ? isAppliedAfter(other, change)
            : applicationTime(other) > followed[name]),
      );
      if (!deletion) return;
      if (changeStillInEffect(deletion)) taken.set(name, deletion);
      if (deletion.recreated_room_id === undefined) return;
      part[field] = deletion.recreated_room_id;
      followed[name] = deletion.write_intent.at;
    }
  };
  if (change.kind !== ROOM_DELETE) follow("room", change);
  follow("created_room", change, "created_room_id");
  for (const name of [
    "baseline_snapshot",
    "requested_snapshot",
    "applied_snapshot",
    "created_snapshot",
  ]) {
    follow(name, change[name]);
  }
  for (const list of ["orders", "devices"]) {
    for (const [at, entry] of (change[list] ?? []).entries()) {
      follow(`${list}.${at}`, entry);
    }
  }
  if (change.kind === "room_create") {
    follow("applied_room", change.applied_snapshot, "id");
  }
  if (["room_name", "room_visible"].includes(change.kind)) {
    follow("target", change.target, "id");
  }
  if (Object.keys(followed).length > 0) change.rooms_followed = followed;
  return taken;
}

// The deletion to undo before this change: it took the room this one named or
// hid; or its own undo has begun and not brought back a room this change made
// or moved, which would be missed.
export function unfinishedRoomReturn(change, taken) {
  if (!changeStillInEffect(change)) return null;
  return latestApplied(
    [...taken]
      .filter(
        ([name, deletion]) =>
          name === "target" ||
          (/^(created_room|orders)/.test(name) &&
            deletion.write_intent?.direction === "restore"),
      )
      .map(([, deletion]) => deletion),
  );
}

// The deletion in effect that moved the device to where it is after this
// change: it is undone first.
export function laterRoomDeletion(change, stored, device) {
  return latestApplied(
    stored.filter(
      (other) =>
        other.kind === ROOM_DELETE &&
        other.home_ref === change.home_ref &&
        changeStillInEffect(other) &&
        isAppliedAfter(other, change) &&
        other.devices.some(
          ({ id, room_id: put }) => id === device.id && put === device.room_id,
        ),
    ),
  );
}

// ---- Presentation and history ----------------------------------------------

const DELETE_LIMITATIONS = [
  "The devices are not deleted: devices names the room each is in now. A restore creates the room anew, usually under a new ref. The hub gives a freed number again, so an earlier ref may name another room: use recreated_room.",
  "devices_left names the devices that are not where this change, or its undo, was to put them. changed_since: somebody has moved it since, and it was left there. missing: the device is no longer on the hub. hub_refused, not_confirmed: the hub did not take the move, or it was not seen; the call in next goes on with it. Tell the owner.",
  "settings_not_restored names what the room did not get back; order of a restored change means that another room has its place by now, so it comes last.",
  "SprutHub exposes no native compare-and-set; a race remains after the pre-write comparison.",
];
const ORDER_LIMITATIONS = [
  "Hidden rooms are numbered after the visible ones, as in the hub's web client.",
  "SprutHub exposes no native compare-and-set; a race remains after the pre-write comparison.",
];
const CONFLICT_MESSAGES = {
  rooms_changed_since:
    "The rooms were created, deleted, moved or hidden since this was prepared. Nothing was written; prepare the order again.",
  room_changed_since:
    "The room was renamed, or devices came into it, since this was prepared. Nothing was written; prepare the deletion again.",
  destination_room_missing:
    "The room its devices were to go to is no longer there. Nothing was written; prepare the deletion again with another room_ref.",
  room_name_in_use:
    "A room of this name is there again, so no second one was created. Move the devices to it with accessory_placement; or rename it and restore this change again.",
};

export function publicRoomChange(change, options = {}) {
  const verification = Object.hasOwn(options, "verification")
    ? options.verification
    : change.last_verification;
  const publicRef = (id) => `${change.home_ref}/room/${id}`;
  const place = ({ room_id: id, name }) => ({
    ref: publicRef(id),
    name: name === null ? null : redactSensitiveText(name),
  });
  const device = ({ id, name, place: at }) => ({
    ref: `${change.home_ref}/accessory/${id}`,
    name: redactSensitiveText(name),
    ...(at ? { room: place(at) } : {}),
  });
  const left = (change.devices ?? []).filter(
    ({ outcome }) => ![undefined, "done"].includes(outcome),
  );
  return {
    status: change.status,
    change_ref: `spruthub-change://native/${change.id}`,
    operation: change.kind,
    reason: change.reason,
    target_ref: change.target_ref,
    ...(change.kind === ROOM_DELETE
      ? {
          room: place({ room_id: change.room_id, name: change.room_name }),
          devices: change.devices.map(device),
          ...(change.destination
            ? { devices_go_to: place(change.destination) }
            : {}),
          ...(change.recreated_room_id !== undefined
            ? {
                recreated_room: place({
                  room_id: change.recreated_room_id,
                  name: change.room_name,
                }),
              }
            : {}),
          ...(left.length > 0
            ? {
                devices_left: left.map((entry) => ({
                  ...device(entry),
                  reason: entry.outcome,
                })),
              }
            : {}),
          ...(change.settings_not_restored
            ? { settings_not_restored: [...change.settings_not_restored] }
            : {}),
        }
      : {
          rooms_before: publicRooms(change.home_ref, change.rooms_before),
          rooms_after: publicRooms(change.home_ref, change.rooms_after),
        }),
    ...publicCandidates(change),
    native_write_sent: change.native_write_sent,
    native_acknowledged: change.native_acknowledged,
    ...(change.write_intent
      ? { write_intent: structuredClone(change.write_intent) }
      : {}),
    ...(verification ? { verification } : {}),
    ...(change.conflict_reason
      ? { conflict_reason: change.conflict_reason }
      : {}),
    ...(CONFLICT_MESSAGES[change.conflict_reason] &&
    change.status === "conflict"
      ? { message: CONFLICT_MESSAGES[change.conflict_reason] }
      : {}),
    ...(change.conflict_reason === "later_owned_change"
      ? {
          restore_first_change_ref: `spruthub-change://native/${change.restore_first_change_id}`,
        }
      : {}),
    ...unsettledWriteNext(change, verification, {
      goesOn: true,
    }),
    restore_supported: roomChangeRestoreSupported(change),
    limitations:
      change.kind === ROOM_DELETE ? DELETE_LIMITATIONS : ORDER_LIMITATIONS,
  };
}

function publicRooms(home, rooms) {
  const homeRef = home.startsWith("spruthub:") ? home : configuredHomeRef(home);
  return rooms.map((room) => ({
    ref: `${homeRef}/room/${room.id}`,
    name: redactSensitiveText(room.name),
    ...(isHidden(room) ? { hidden: true } : {}),
  }));
}

export function roomChangeName(change) {
  return redactSensitiveText(change.room_name);
}

// A deletion that began to be undone can always be gone on with.
export function roomChangeRestoreSupported(change) {
  if (change.status === "prepared") return true;
  if (!changeStillInEffect(change)) return false;
  return (
    change.status !== "conflict" ||
    change.kind === ROOM_DELETE ||
    change.conflict_reason === "later_owned_change"
  );
}

export function roomChangeAffectedRefs(change, homeRef) {
  const ids =
    change.kind === ROOM_DELETE
      ? [
          change.room_id,
          change.destination?.room_id,
          change.recreated_room_id,
        ].filter((id) => id !== undefined)
      : change.orders.map(({ room_id: id }) => id);
  return [
    ...ids.map((id) => `${homeRef}/room/${id}`),
    ...(change.devices ?? []).map(({ id }) => `${homeRef}/accessory/${id}`),
    ...(change.candidate_rooms ?? []).map(({ ref }) => ref),
  ];
}

// ---- Shared ----------------------------------------------------------------

async function savePrepared(ctx, input, fields) {
  const now = new Date().toISOString();
  const change = {
    id: ctx.store.newId(),
    kind: input.operation,
    status: "prepared",
    home_ref: configuredHomeRef(ctx.hubSerial),
    reason: input.reason,
    target_ref: input.target_ref,
    ...fields,
    native_write_sent: false,
    native_acknowledged: false,
    created_at: now,
    updated_at: now,
    history: [{ status: "prepared", at: now }],
  };
  await ctx.store.save(change);
  return publicRoomChange(change);
}

// The rooms in the owner's order.
async function readRooms(ctx) {
  const { rooms } = await ctx.client.nativeRooms(
    ctx.hubSerial,
    Date.now() + ctx.client.timeoutMs,
  );
  return rooms.map(roomSnapshot).toSorted(compareRooms);
}

function requireRoom(rooms, id) {
  const room = rooms.find((candidate) => candidate.id === id);
  if (room) return room;
  throw new SprutHubError(
    "room_not_found",
    "The selected SprutHub room was not found.",
    "home_overview",
  );
}

function isHidden({ visible }) {
  return visible === false;
}

function finishConflict(ctx, change, reason, extra = {}) {
  return ctx.finishNative(change, "conflict", undefined, {
    ...extra,
    conflict_reason: reason,
    last_verification: freshVerification(reason),
  });
}

function finishNotApplied(ctx, change) {
  return ctx.finishNative(change, "not_owned", undefined, {
    conflict_reason: "change_was_not_applied",
    last_verification: freshVerification("change_was_not_applied"),
  });
}

function finishUnknown(ctx, change, error) {
  return ctx.finishNative(change, "uncertain", undefined, {
    last_verification: failedVerification(error),
  });
}

function invalidValue(message) {
  return new SprutHubError(
    "invalid_native_value",
    message,
    "prepare_native_change",
  );
}
