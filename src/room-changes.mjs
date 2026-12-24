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
  writeRejection,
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
          "accessory.update({id,roomId}) for each device that is to go to room_ref, then room.delete({id}) once the room is empty",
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
          "creates the room again, usually under a new ref, with its name, place in the order and visibility, and returns the devices nobody has moved since",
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
  let result;
  try {
    if (change.kind === ROOM_ORDER) {
      const { placed } = await readOrder(ctx, change);
      result =
        placed === "to" ? "requested_order_observed" : "rooms_changed_since";
    } else {
      const rooms = await readRooms(ctx);
      await placeDevices(ctx, change, { rooms });
      // Another room may have the freed id by now.
      const isBack = rooms.some(
        ({ id, name }) =>
          id === change.room_id && name === change.baseline_snapshot.name,
      );
      result = isBack ? "room_present" : "room_absent";
    }
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return publicRoomChange(change, {
      verification: failedVerification(error),
    });
  }
  return publicRoomChange(change, { verification: freshVerification(result) });
}

export function restoreRoomChange(ctx, change) {
  if (change.status === "restored") return ctx.publicStored(change);
  if (
    change.native_write_sent !== true ||
    ["prepared", "not_applied", "not_owned"].includes(change.status)
  ) {
    return finishNotApplied(ctx, change);
  }
  // Earlier changes wait for this undo from now on.
  change.undo_asked = true;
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
  const { rooms, orders, placed } = await readOrder(ctx, change);
  if (placed === "from") {
    return ctx.finishNative(change, "restored", undefined, {
      last_verification: freshVerification("baseline_room_order_observed"),
    });
  }
  if (placed !== "to") return finishConflict(ctx, change, "manual_change");
  const former = orders.map(({ room_id: id, from }) => ({ id, order: from }));
  return sendOrders(ctx, change, "restore", [
    ...former,
    ...movedAside(change, rooms, former),
  ]);
}

// When a room made since has a place that goes back to another room, it and
// the rooms after it move to the end in the order they are in.
function movedAside(change, rooms, former) {
  const own = new Set(former.map(({ id }) => id));
  const kept = new Map(change.rooms_after.map(({ id, order }) => [id, order]));
  const places = new Set(former.map(({ order }) => order));
  const others = rooms.filter(
    ({ id, order }) => !own.has(id) && kept.get(id) !== order,
  );
  const from = others.findIndex(({ order }) => places.has(order));
  if (from < 0) return [];
  const last = Math.max(...places, ...rooms.map(({ order }) => order ?? 0));
  return others
    .slice(from)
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
    ({ placed } = await readOrder(ctx, change));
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

// The rooms, and whether those of the change are where it put them (to), where
// they were (from), or neither. A room deleted since has no place, even when
// another room has its id.
async function readOrder(ctx, change) {
  const taken = followRecreatedRooms(change, await ctx.store.list());
  const rooms = await readRooms(ctx);
  const live = new Map(rooms.map(({ id, order }) => [id, order]));
  const orders = change.orders.filter(
    ({ room_id: id }, at) => live.has(id) && !taken.has(`orders.${at}`),
  );
  const placed =
    orders.length === 0
      ? "from"
      : ["to", "from"].find((side) =>
          orders.every((entry) => live.get(entry.room_id) === entry[side]),
        );
  return { rooms, orders, placed };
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

// The devices go first, and the room only when it is empty: wherever this
// stops, a device still in the room is to be moved, one elsewhere was moved.
async function applyRoomDelete(ctx, change) {
  const settled = await settleSentApply(change, () =>
    getRoomChange(ctx, change),
  );
  if (settled && !isRoomLeft(change)) return settled;
  const { room_id: from, destination } = change;
  const room = await ctx.client.getRoom(from);
  if (room === null) return finishConflict(ctx, change, "room_missing");
  if (
    destination &&
    (await ctx.client.getRoom(destination.room_id))?.name !== destination.name
  ) {
    if (change.devices.some(isMoved)) {
      throw new RoomGoneError(new Set([destination.room_id]));
    }
    return finishConflict(ctx, change, "destination_room_missing");
  }
  const inRoom = new Set(
    (await ctx.client.listAccessoriesInRoom(from)).map(({ id }) => id),
  );
  const devices = change.devices.filter(
    ({ id, outcome }) => outcome !== undefined || inRoom.has(id),
  );
  const known = new Set(devices.map(({ id }) => id));
  if (
    room.name !== change.baseline_snapshot.name ||
    [...inRoom].some((id) => !known.has(id))
  ) {
    return finishConflict(ctx, change, "room_changed_since");
  }
  // One that is in the room, brought back or never moved, is to be moved.
  for (const device of devices) {
    if (inRoom.has(device.id)) device.outcome = undefined;
  }
  change.devices = devices;
  change.baseline_snapshot = roomSnapshot(room);
  change.rejection = undefined;
  return writeChange(ctx, change, "apply", {
    send: async () => {
      if (destination) {
        try {
          await placeDevices(ctx, change, { from, to: destination.room_id });
        } catch (error) {
          // Moves may have been made: what is read next tells.
          if (isUnreadError(error)) return;
          throw error;
        }
        if (devices.some(isWaiting)) return;
      }
      try {
        await ctx.client.deleteRoom(from);
      } catch (error) {
        if (isUncertainWriteError(error) || !devices.some(isMoved)) throw error;
        change.rejection = writeRejection(error);
      }
    },
    settle: () => settleRoomDelete(ctx, change),
  });
}

async function settleRoomDelete(ctx, change) {
  const { room_id: from, destination } = change;
  let isPresent;
  try {
    isPresent = (await ctx.client.getRoom(from)) !== null;
    if (!isPresent || destination) {
      await placeDevices(ctx, change, {
        from,
        to: destination?.room_id,
        send: false,
      });
    }
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return finishUnknown(ctx, change, error);
  }
  if (!isPresent) {
    return ctx.finishNative(change, "applied", undefined, {
      last_verification: freshVerification("room_absent"),
    });
  }
  return change.devices.some(isMoved)
    ? ctx.finishNative(change, "uncertain", undefined, {
        last_verification: freshVerification(
          change.devices.some(isWaiting)
            ? "devices_not_moved_yet"
            : "room_still_present",
        ),
      })
    : finishWithoutEffect(ctx, change, "room_still_present");
}

// Some devices were moved out, and the room is still there as last read.
function isRoomLeft(change) {
  return (
    isPendingApplyIntent(change) &&
    change.devices.some(isMoved) &&
    change.last_verification?.fresh === true
  );
}

const isMoved = ({ outcome }) => outcome === "done";
const isWaiting = ({ outcome }) =>
  ["not_confirmed", "hub_refused"].includes(outcome);

async function restoreRoomDelete(ctx, change) {
  if (change.recreated_room_id !== undefined) {
    return settleRoomReturn(ctx, change, { send: true });
  }
  if (isPendingApplyIntent(change)) {
    const settled = await getRoomChange(ctx, change);
    if (change.last_verification?.fresh !== true) return settled;
    if (isPendingApplyIntent(change)) {
      if (!isRoomLeft(change)) return finishNotApplied(ctx, change);
      // Not deleted: the devices go back to the room itself, while it is there.
      if (!(await goneRooms(change, ctx.store)).has(change.room_id)) {
        change.recreated_room_id = change.room_id;
        forgetOutcomes(change);
        return writeChange(ctx, change, "restore", {
          send: async () => {},
          settle: () => settleRoomReturn(ctx, change, { send: true }),
        });
      }
    }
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
  forgetOutcomes(change);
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

function forgetOutcomes(change) {
  for (const device of change.devices) device.outcome = undefined;
  change.rejection = undefined;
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
  let isWhole;
  try {
    isWhole = await returnRoomSettings(ctx, change, { send });
    if (isWhole === null) {
      return finishConflict(ctx, change, "recreated_room_missing");
    }
    await placeDevices(ctx, change, { to: change.recreated_room_id, send });
  } catch (error) {
    if (!isUnreadError(error)) throw error;
    return finishUnknown(ctx, change, error);
  }
  isWhole &&= !change.devices.some(isWaiting);
  return ctx.finishNative(
    change,
    isWhole ? "restored" : "uncertain",
    undefined,
    {
      last_verification: freshVerification(
        isWhole ? "deleted_room_recreated" : "room_not_whole_yet",
      ),
    },
  );
}

// The place in the order and the visibility of the room put back, each once:
// what the owner sets afterwards stays. A place another room has taken since
// is left to it. Tells whether nothing is left to do; null when the room is
// gone again.
async function returnRoomSettings(ctx, change, { send }) {
  const { order, visible } = change.baseline_snapshot;
  const id = change.recreated_room_id;
  const returned = new Set(change.settings_returned);
  let isTaken;
  const read = async () => {
    const rooms = await readRooms(ctx);
    const room = rooms.find((candidate) => candidate.id === id);
    if (!room) return false;
    if (order === null || room.order === order) returned.add("order");
    if (visible !== false || isHidden(room)) returned.add("visible");
    isTaken = rooms.some((other) => other !== room && other.order === order);
    return true;
  };
  if (!(await read())) return null;
  const writes = [
    ...(returned.has("order") || isTaken
      ? []
      : [() => ctx.client.orderRooms([{ id, order }])]),
    ...(returned.has("visible")
      ? []
      : [() => ctx.client.updateRoom(id, { visible: false })]),
  ];
  if (send && writes.length > 0) {
    for (const write of writes) {
      try {
        await write();
      } catch (error) {
        // Refused or lost: the read after it tells, the same call repeats it.
        if (error.requestSent !== true) throw error;
      }
    }
    if (!(await read())) return null;
  }
  const left = ["order", "visible"].filter((name) => !returned.has(name));
  change.settings_returned = [...returned];
  change.settings_not_restored = left.length > 0 ? left : undefined;
  return left.every((name) => name === "order" && isTaken);
}

// Moves the devices of the change to a room (none: the hub has chosen one)
// and records where each is. Each is taken only from where it was left: from,
// or where this change put it. One moved by somebody since stays.
async function placeDevices(
  ctx,
  change,
  { from, to, send = true, rooms: read },
) {
  const readPlaces = async () =>
    new Map(
      (await ctx.client.listAccessories()).map((device) => [
        device.id,
        device.roomId,
      ]),
    );
  const origin = (device) => from ?? device.room_id;
  const open = change.devices.filter(
    (device) => device.outcome === undefined || isWaiting(device),
  );
  let places = await readPlaces();
  if (send && to !== undefined) {
    const moving = open.filter(
      (device) =>
        places.has(device.id) &&
        places.get(device.id) === origin(device) &&
        origin(device) !== to,
    );
    for (const device of moving) {
      device.outcome = "not_confirmed";
      try {
        await ctx.client.updateAccessory({ id: device.id, roomId: to });
      } catch (error) {
        if (!isUncertainWriteError(error)) device.outcome = "hub_refused";
      }
    }
    if (moving.length > 0) places = await readPlaces();
  }
  const rooms = new Map(
    (read ?? (await readRooms(ctx))).map(({ id, name }) => [id, name]),
  );
  for (const device of change.devices) {
    const at = places.get(device.id);
    device.place =
      at === undefined
        ? undefined
        : { room_id: at, name: rooms.get(at) ?? null };
    if (!open.includes(device)) continue;
    if (at === undefined) device.outcome = "missing";
    else if (at === (to ?? at)) {
      device.outcome = "done";
      device.room_id = at;
    } else if (at !== origin(device)) device.outcome = "changed_since";
    else device.outcome ??= "not_confirmed";
  }
}

// ---- Rooms under new ids ---------------------------------------------------

// The undo of a deletion makes the room anew, and the hub gives it the next id
// after the largest: often a new one, sometimes one another room had. So a
// saved id means the room that had it then, and is followed through the rooms
// the agent did away with after that, by a deletion or the undo of a creation.
function departedRooms(stored, homeRef) {
  return stored
    .filter(({ home_ref: home }) => home === homeRef)
    .flatMap((change) => {
      const { recreated_room_id: became, write_intent: intent } = change;
      if (change.kind === ROOM_DELETE) {
        return isRoomMadeAnew(change) || changeStillInEffect(change)
          ? [
              {
                change,
                room_id: change.room_id,
                at: applicationTime(change),
                became,
                became_at: intent?.at,
              },
            ]
          : [];
      }
      return change.kind === "room_create" &&
        change.status === "restored" &&
        change.created_room_id !== undefined &&
        intent?.direction === "restore"
        ? [{ change, room_id: change.created_room_id, at: intent.at }]
        : [];
    })
    .toSorted(
      (left, right) =>
        left.at.localeCompare(right.at) ||
        compareApplication(left.change, right.change),
    );
}

// The undo of a deletion that only began finds the room still there.
const isRoomMadeAnew = (change) =>
  change.recreated_room_id !== undefined &&
  change.rooms_before_undo !== undefined;

// The id the room has now, since when, the changes that took it on the way,
// and the one it is gone with, if it is.
function followRoom(id, departed, isSince) {
  const met = [];
  let since;
  for (;;) {
    const next = departed.find(
      (departure) =>
        departure.room_id === id &&
        (since === undefined ? isSince(departure) : departure.at > since),
    );
    if (next) met.push(next.change);
    if (next?.became === undefined) return { id, since, met, gone: next };
    id = next.became;
    since = next.became_at;
  }
}

// Gives the change the ids the rooms have now. Returned are the deletions
// still in effect met on the way, under the part of the change whose room they
// took.
export function followRecreatedRooms(change, stored) {
  const deletions = departedRooms(stored, change.home_ref).filter(
    ({ change: other }) => other.kind === ROOM_DELETE && other.id !== change.id,
  );
  const taken = new Map();
  if (deletions.length === 0) return taken;
  // When an id already followed became true.
  const followed = { ...change.rooms_followed };
  for (const [name, part, field] of roomParts(change)) {
    const { id, since, met } = followRoom(
      part[field],
      deletions,
      (departure) =>
        followed[name] === undefined
          ? isAppliedAfter(departure.change, change)
          : departure.at > followed[name],
    );
    const deletion = met.findLast(changeStillInEffect);
    if (deletion) taken.set(name, deletion);
    if (since !== undefined) {
      part[field] = id;
      followed[name] = since;
    }
  }
  if (Object.keys(followed).length > 0) change.rooms_followed = followed;
  return taken;
}

// Where a change names a room: [name of the part, the part, its field].
function roomParts(change) {
  const { kind } = change;
  return [
    ...(kind === ROOM_DELETE ? [] : [["room", change, "room_id"]]),
    ["created_room", change, "created_room_id"],
    ...ROOM_SNAPSHOTS.map((name) => [name, change[name], "room_id"]),
    ["applied_accessory", change.applied_snapshot?.accessory, "room_id"],
    ...["orders", "devices"].flatMap((list) =>
      (change[list] ?? []).map((entry, at) => [
        `${list}.${at}`,
        entry,
        "room_id",
      ]),
    ),
    ...(kind === "room_create"
      ? [["applied_room", change.applied_snapshot, "id"]]
      : []),
    ...(isRoomSetting(kind) ? [["target", change.target, "id"]] : []),
  ].filter(([, part, field]) => part?.[field] !== undefined);
}

const ROOM_SNAPSHOTS = [
  "baseline_snapshot",
  "requested_snapshot",
  "applied_snapshot",
  "created_snapshot",
  "created_accessory_snapshot",
];
const isRoomSetting = (kind) => ["room_name", "room_visible"].includes(kind);

// ---- Rooms of a saved point ------------------------------------------------

// For the comparison of a saved point: a room gone since has a ref of its own,
// as another room may have its number by now.
const goneRoomRef = ({ change, room_id: id }) =>
  `${change.home_ref}/room/${id}#${change.id}`;
export const formerRoomRef = (ref) => ref.replace(/#.*$/, "");
export const publicRoomRef = (ref) => ref?.replace(/#.*$/, " (deleted)");

// The ref now of a room that had the ref at the time.
export function savedRoomRefs(stored, homeRef, time) {
  const departed = departedRooms(seenDeleted(stored), homeRef);
  const prefix = `${homeRef}/room/`;
  return (ref) => {
    if (!ref?.startsWith(prefix)) return ref;
    const { id, gone } = followRoom(
      Number(ref.slice(prefix.length)),
      departed,
      ({ at }) => at >= time,
    );
    return gone ? goneRoomRef(gone) : `${prefix}${id}`;
  };
}

// A copy of the change with a room_ref beside each room id: in its snapshots
// and devices, and, as about_room, of the room it made, named, hid or deleted.
export function withRoomRefs(change, stored) {
  const departed = departedRooms(seenDeleted(stored), change.home_ref);
  const own = structuredClone(change);
  const taken = followRecreatedRooms(own, seenDeleted(stored));
  const refOf = (name, id) => {
    const deletion = taken.get(name);
    return deletion && deletion.recreated_room_id === undefined
      ? goneRoomRef({ change: deletion, room_id: deletion.room_id })
      : `${own.home_ref}/room/${id}`;
  };
  for (const [name, part, field] of roomParts(own)) {
    const ref = refOf(name, part[field]);
    // The accessory of a light group is compared whole, so it stays as it is.
    if (
      field === "room_id" &&
      part !== own &&
      part !== own.applied_snapshot?.accessory
    ) {
      part.room_ref = ref;
    }
    if (["created_room", "target"].includes(name)) own.about_room = ref;
  }
  const itself = departed.find(({ change: { id } }) => id === own.id);
  if (itself) {
    const { id, gone } = followRoom(
      itself.room_id,
      departed,
      (departure) => departure === itself,
    );
    own.about_room = gone ? goneRoomRef(gone) : `${own.home_ref}/room/${id}`;
  } else if (own.kind === ROOM_DELETE) {
    own.about_room = `${own.home_ref}/room/${own.room_id}`;
  }
  return own;
}

// A deletion whose outcome is unknown is told by whether the room is there.
const seenDeleted = (stored) =>
  stored.filter(
    (change) => change.kind !== ROOM_DELETE || !isPendingApplyIntent(change),
  );

// The change to undo before this one: a deletion that took the room this one
// made, named or hid; one whose undo was asked for and has not brought back a
// room this one ordered or put devices in; or, for a deletion or an order, a
// later one, or a later move of its device, whose undo has begun: each is
// undone from what the later one left.
export function unfinishedRoomReturn(change, taken, stored) {
  if (!changeStillInEffect(change)) return null;
  return latestApplied([
    ...[...taken]
      .filter(
        ([name, deletion]) =>
          name === "target" ||
          name === "created_room" ||
          (/^(orders|devices)/.test(name) && deletion.undo_asked === true),
      )
      .map(([, deletion]) => deletion),
    ...stored.filter(
      (other) =>
        isRoomChangeKind(change.kind) &&
        (isRoomChangeKind(other.kind) ||
          (other.kind === "accessory_placement" &&
            change.devices?.some(({ id }) => id === other.target.id))) &&
        other.home_ref === change.home_ref &&
        (other.undo_asked === true ||
          other.write_intent?.direction === "restore") &&
        // One that waits itself passes the waiting on.
        (other.status !== "conflict" ||
          other.conflict_reason === "later_owned_change") &&
        changeStillInEffect(other) &&
        isAppliedAfter(other, change),
    ),
  ]);
}

// The rooms the change names whose ids are not theirs any more: since it was
// prepared or last sent the room went, or the id was given to a new one. Asked
// before each write of an apply, as a refused or a lost one is repeated.
export async function goneRooms(change, store) {
  const named = new Set([
    change.destination?.room_id,
    ...roomParts(change).map(([, part, field]) => part[field]),
    ...(change.kind === ROOM_DELETE ? [change.room_id] : []),
  ]);
  named.delete(undefined);
  if (named.size === 0) return named;
  const others = (await store.list()).filter(
    ({ id, home_ref: home }) => id !== change.id && home === change.home_ref,
  );
  const since = applicationTime(change);
  const lost = new Set(
    [
      ...departedRooms(seenDeleted(others), change.home_ref),
      ...others.map(madeRoom),
    ]
      .filter((room) => room?.at > since)
      .map(({ room_id: id }) => id),
  );
  return named.intersection(lost);
}

// The room a change made, by a creation or the undo of a deletion.
function madeRoom(change) {
  const { recreated_room_id: again, created_room_id: made } = change;
  if (isRoomMadeAnew(change)) {
    return { room_id: again, at: change.write_intent?.at };
  }
  return change.kind === "room_create" && made !== undefined
    ? { room_id: made, at: applicationTime(change) }
    : undefined;
}

export class RoomGoneError extends Error {
  constructor(rooms) {
    super("A room the change names is gone.");
    this.rooms = rooms;
  }
}

// How a change stopped by that ends. Nothing of it is in effect, and its undo
// has nothing to do; but a deletion that was sent may have moved devices, and
// brings them back while its own room is there.
export function goneRoomOutcome(change, gone) {
  const told = {
    conflict_reason: "room_deleted_since",
    last_verification: freshVerification("room_deleted_since"),
  };
  if (change.kind === ROOM_DELETE && changeStillInEffect(change)) {
    if (gone.has(change.room_id)) return ["conflict", told];
    if (change.devices.some(isMoved)) return ["uncertain", told];
  }
  return [
    "conflict",
    { ...told, native_write_sent: false, write_intent: undefined },
  ];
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
  "devices_left names the devices that are not where this change, or its undo, was to put them. changed_since: somebody has moved it since, and it was left there. missing: the device is no longer on the hub. hub_refused, not_confirmed: the hub did not take the move, or it was not seen; the room is not deleted before that, and the call in next goes on. Tell the owner.",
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
  room_deleted_since:
    "A room it names was deleted since this was prepared, and another room may have its number. This call wrote nothing; read home_overview and prepare a new change.",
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
    ...(change.rejection ? { rejection: change.rejection } : {}),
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
    ...(change.status === "uncertain" &&
    change.conflict_reason === "room_deleted_since"
      ? {
          message:
            "The room its devices were going to was deleted meanwhile, and another one may have its number, so no more of them were moved and the room is not deleted. Restore this change, which brings back those it moved, and prepare the deletion again.",
          next: {
            tool: "restore_native_change",
            arguments: { change_ref: `spruthub-change://native/${change.id}` },
          },
        }
      : unsettledWriteNext(change, verification, { goesOn: true })),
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
