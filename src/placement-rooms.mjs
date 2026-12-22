import { isDeepStrictEqual } from "node:util";
import { isHubStoredName } from "./change-contracts.mjs";
import { configuredHomeRef } from "./change-refs.mjs";
import { roomVisibleTiles } from "./spruthub-client.mjs";

export function accessoryPlacementSnapshot(accessory, room) {
  return {
    name: accessory.name,
    room_id: accessory.roomId,
    room_name: room?.name ?? null,
    tiles: roomVisibleTiles([accessory]).map(({ sId, name }) => ({
      sId,
      name,
    })),
    binding: {
      id: accessory.id,
      endpoint: accessory.endpoint ?? null,
      extension_key: accessory.extensionKey ?? null,
      controller_index: accessory.controllerIndex ?? null,
      device_id: accessory.deviceId ?? null,
      device_window: accessory.deviceWindow ?? null,
      services: (accessory.services ?? [])
        .map(({ sId, type }) => ({ id: sId, type }))
        .sort((left, right) => left.id - right.id),
    },
  };
}

export function accessoryPlacementMatches(left, right) {
  return (
    left !== undefined &&
    right !== undefined &&
    left.name === right.name &&
    left.room_id === right.room_id &&
    isDeepStrictEqual(left.binding, right.binding)
  );
}

// Whether the hub shows the placement a write asked for, its name as the
// hub stores it.
export function accessoryPlacementReached(current, wanted) {
  return accessoryPlacementMatches(
    current,
    isHubStoredName(wanted.name, current.name)
      ? { ...wanted, name: current.name }
      : wanted,
  );
}

// The name the hub stored when it is not the one asked for.
export function hubNormalizedName(requested, stored) {
  return stored === requested
    ? {}
    : { hub_normalized_name: { requested, stored } };
}

// The room's tiles show service names, which renaming the device leaves.
// One tile captioned with the device's old name is offered for renaming.
export function tilesAfterRename(change) {
  const from = change.baseline_snapshot.name;
  const to = change.applied_snapshot?.name;
  if (change.status !== "applied" || to === from) return {};
  // As last read: the owner may have given a tile a caption since.
  const { tiles = [] } = change.observed_snapshot ?? change.applied_snapshot;
  if (tiles.every(({ name }) => name === to)) return {};
  const ref = ({ sId }) => `${change.target_ref}/service/${sId}`;
  return {
    tiles: tiles.map((tile) => ({ service_ref: ref(tile), name: tile.name })),
    tiles_note:
      "SprutHub captions tiles with these service names, and this rename left them as they are; service_name changes one.",
    ...(tiles.length === 1 && tiles[0].name === from
      ? {
          next: {
            tool: "prepare_native_change",
            arguments: {
              operation: "service_name",
              target_ref: ref(tiles[0]),
              value: to,
              reason: change.reason,
            },
          },
        }
      : {}),
  };
}

export function roomSnapshot(room) {
  return {
    id: room.id,
    name: room.name,
    order: room.order ?? null,
    visible: room.visible ?? null,
  };
}

export function publicRoom(room, serial) {
  return {
    ref: `${configuredHomeRef(serial)}/room/${room.id}`,
    name: room.name,
  };
}

export function publicAccessoryPlacement(snapshot, serial) {
  return {
    name: snapshot.name,
    room_ref: `${configuredHomeRef(serial)}/room/${snapshot.room_id}`,
    room_name: snapshot.room_name,
  };
}

export function placementOwnedSinceApply(change) {
  return (
    change.status === "applied" ||
    (change.status === "conflict" &&
      change.conflict_reason === "later_owned_change")
  );
}

// A sent create is unknown until the room is identified, unless the hub
// refused the request (or it was never delivered): then no room was created.
export function roomCreationOutcomeUnknown(change) {
  return change.native_write_sent === true && change.status !== "not_applied";
}
