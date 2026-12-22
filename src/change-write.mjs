// The native write of a change with one hub request at a time: dashboards,
// catalog templates and the room tile order send, settle and undo the same way.
import { isUncertainWriteError } from "./change-refs.mjs";
import {
  failedVerification,
  freshVerification,
  nativeIntentDirection,
} from "./native-values.mjs";
import { SprutHubError } from "./spruthub-client.mjs";

// Saves the intent, sends, and lets settle(lostReply, reply) record what the
// hub holds: lostReply is null once the hub acknowledged the write and the
// error when its outcome is unknown. A refusal ends the change in the definite
// status of its direction.
export async function writeChange(
  ctx,
  change,
  direction,
  { send, settle, refusedStatus, refusedFields },
) {
  const apply = direction === "apply";
  await ctx.persistNativeIntent(
    change,
    apply ? "applying" : "restoring",
    direction,
  );
  let reply;
  try {
    reply = await send();
  } catch (error) {
    if (!isUncertainWriteError(error)) {
      throw await ctx.finishRefusedWrite(
        change,
        refusedStatus ?? (apply ? "not_applied" : "applied"),
        error,
        undefined,
        refusedFields,
      );
    }
    return settle(error);
  }
  change.native_acknowledged = true;
  change.write_intent.acknowledged = true;
  return settle(null, reply);
}

// The undo of a creation: the created object is deleted and read back.
export function deleteCreated(
  ctx,
  change,
  { send, read, absent, stillPresent, refusedStatus, refusedFields },
) {
  return writeChange(ctx, change, "restore", {
    send,
    refusedStatus,
    refusedFields,
    settle: async (lostReply) => {
      let after;
      try {
        after = await read();
      } catch (error) {
        if (lostReply === null) throw error;
        return ctx.finishNative(change, "uncertain", undefined, {
          last_verification: failedVerification(lostReply),
        });
      }
      return after === null
        ? ctx.finishNative(change, "restored", undefined, {
            ...(lostReply !== null
              ? { recovered_after_uncertain_write: true }
              : {}),
            last_verification: freshVerification(absent),
          })
        : ctx.finishNative(change, "uncertain", undefined, {
            last_verification: freshVerification(stillPresent),
          });
    },
  });
}

// An apply, or an undo, that was sent and whose outcome the journal does not
// hold. A write the hub refused has its outcome.
export function isPendingApplyIntent(change) {
  return isPendingIntent(change, "apply", "applying");
}

export function isPendingRestoreIntent(change) {
  return isPendingIntent(change, "restore", "restoring");
}

function isPendingIntent(change, direction, sentStatus) {
  return (
    [sentStatus, "uncertain"].includes(change?.status) &&
    nativeIntentDirection(change) === direction &&
    change.write_intent?.rejection === undefined
  );
}

export function changeApplicationTime(change) {
  return (
    change.history?.find(({ status }) => status === "applying")?.at ??
    change.created_at
  );
}

export function isAppliedAfter(other, base) {
  const otherTime = changeApplicationTime(other);
  const baseTime = changeApplicationTime(base);
  if (otherTime !== baseTime) return otherTime > baseTime;
  if (other.created_at !== base.created_at) {
    return other.created_at > base.created_at;
  }
  return other.id > base.id;
}

export function forbidUnexpectedFields(input, fields, operation, hints = {}) {
  for (const field of fields) {
    if (input[field] !== undefined) {
      throw new SprutHubError(
        "invalid_native_change",
        hints[field] ?? `${field} is not accepted by ${operation}.`,
        "prepare_native_change",
      );
    }
  }
}
