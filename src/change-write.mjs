// The native write of a change with one hub request at a time: dashboards,
// catalog templates and the room tile order send, settle and undo the same way.
import { isUncertainWriteError, nativeChangeNext } from "./change-refs.mjs";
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
  forgetCandidates(change);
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
        return ctx.finishNative(change, "uncertain", undefined, {
          last_verification: failedVerification(lostReply ?? error),
        });
      }
      return after === null
        ? ctx.finishNative(change, "restored", undefined, {
            ...(lostReply !== null
              ? { recovered_after_uncertain_write: true }
              : {}),
            last_verification: freshVerification(absent),
          })
        : finishWithoutEffect(ctx, change, stillPresent);
    },
  });
}

// The hub was read and holds what it held before the write: it had no effect.
export function finishWithoutEffect(ctx, change, result, extra = {}) {
  return ctx.finishNative(change, "uncertain", undefined, {
    ...extra,
    last_verification: { ...freshVerification(result), write_effect: "none" },
  });
}

// A failed read leaves an unknown outcome unknown and a settled one as it was.
export function finishUnread(ctx, change, error, present) {
  const last_verification = failedVerification(error);
  return ["applying", "restoring", "uncertain"].includes(change.status)
    ? ctx.finishNative(change, "uncertain", undefined, { last_verification })
    : present(change, { verification: last_verification });
}

// The one rule for sending a write again. An apply, or an undo, whose outcome
// is unknown is read back first; only a read that shows no effect of it lets
// the same call go on, through the same checks as the first time, and send.
// It holds for writes that end in the same state however often they arrive;
// one that the network delivers after a later undo still takes effect then.
export async function settleSentApply(change, reconcile) {
  if (change.native_write_sent !== true || change.status === "not_applied") {
    return undefined;
  }
  const settled = await reconcile();
  return isPendingApplyIntent(change) && hadNoEffect(change)
    ? undefined
    : settled;
}

// The undo of a deletion creates, so it goes on only when it is asked to on
// purpose, and the hub holds nothing the answer before did not name.
export async function settleSentUndo(ctx, change, reconcile) {
  if (!isPendingRestoreIntent(change)) return undefined;
  const toldOf = candidateRefs(change);
  const settled = await reconcile();
  return isPendingRestoreIntent(change) &&
    (hadNoEffect(change) ||
      (ctx.resendUnconfirmed === true &&
        isUnknownCreate(change.last_verification) &&
        candidatesOf(change).every(({ ref }) => toldOf.has(ref))))
    ? undefined
    : settled;
}

// An undo of an apply whose outcome is unknown: of one that took effect it
// goes on, one without effect has nothing to undo.
export async function settleApplyBeforeUndo(ctx, change, reconcile) {
  if (!isPendingApplyIntent(change)) return undefined;
  const settled = await settleSentApply(change, reconcile);
  if (change.status === "applied") return undefined;
  if (settled) return { ...settled, ...undoOfUnknownCreateNext(change) };
  return ctx.finishNative(change, "not_owned", undefined, {
    conflict_reason: "change_was_not_applied",
    last_verification: freshVerification("change_was_not_applied"),
  });
}

// The undo of a creation whose outcome is unknown deletes nothing: it says how
// to make sure that nothing of it stays.
function undoOfUnknownCreateNext(change) {
  if (!isUnknownCreate(change.last_verification)) return {};
  const [candidate] = candidatesOf(change);
  return candidate
    ? {
        message:
          "The hub did not answer the create this change sent. What came since is named as candidates: it may be this change's or the owner's own, so nothing was deleted. Look at each with the owner, and delete what is this change's with an ordinary deletion.",
        next: inspectEntityNext(candidate.ref),
      }
    : {
        message:
          "The hub did not answer the create this change sent, and nothing like it is there now, so there is nothing to delete. The request may still arrive: restore this change again a little later to see that nothing came of it.",
        next: {
          tool: "restore_native_change",
          arguments: { change_ref: `spruthub-change://native/${change.id}` },
        },
      };
}

function hadNoEffect({ status, last_verification: verification }) {
  return (
    status === "uncertain" &&
    verification?.fresh === true &&
    verification.write_effect === "none"
  );
}

// A create whose answer was lost is never sent again by itself: a hub without
// the object does not prove that the request will not still arrive. What came
// since and looks like it, or was named before and changed, is a candidate:
// it may be the owner's own, so it is named and never claimed.
const CANDIDATE_FIELDS = [
  "candidate_dashboards",
  "candidate_columns",
  "candidate_widgets",
  "candidate_templates",
  "candidate_rooms",
];

export function candidatesOf(change) {
  return CANDIDATE_FIELDS.flatMap((field) => change[field] ?? []);
}

export function candidateRefs(change) {
  return new Set(candidatesOf(change).map(({ ref }) => ref));
}

export function forgetCandidates(change) {
  for (const field of CANDIDATE_FIELDS) change[field] = undefined;
}

export function publicCandidates(change) {
  return Object.fromEntries(
    CANDIDATE_FIELDS.filter((field) => change[field]).map((field) => [
      field,
      structuredClone(change[field]),
    ]),
  );
}

export async function recordUnknownCreate(
  ctx,
  change,
  {
    list,
    idOf = ({ id }) => id,
    before,
    isAlike = () => true,
    candidateOf,
    field,
    reason,
    results,
  },
) {
  let added;
  try {
    const known = new Set(before ?? []);
    added = (await list()).filter((entry) => !known.has(idOf(entry)));
  } catch (error) {
    return ctx.finishNative(change, "uncertain", undefined, {
      last_verification: failedVerification(error),
    });
  }
  const named = candidateRefs(change);
  const candidates = added
    .filter((entry) => isAlike(entry) || named.has(candidateOf(entry).ref))
    .map(candidateOf);
  return finishUnknownCreate(
    ctx,
    change,
    candidates.length > 0 ? results.observed : results.missing,
    { [field]: candidates, conflict_reason: reason },
  );
}

export function finishUnknownCreate(ctx, change, result, extra) {
  return ctx.finishNative(change, "uncertain", undefined, {
    ...extra,
    last_verification: {
      ...freshVerification(result),
      write_effect: "unknown",
    },
  });
}

function isUnknownCreate(verification) {
  return (
    verification?.fresh === true && verification.write_effect === "unknown"
  );
}

// The next step while the outcome of a sent write is unknown: the same call,
// which reads first, or after a create a look at what may be it.
export function unsettledWriteNext(
  change,
  verification,
  { goesOn = false, inspect } = {},
) {
  if (!["applying", "restoring", "uncertain"].includes(change.status)) {
    return {};
  }
  const changeRef = `spruthub-change://native/${change.id}`;
  if (isUnknownCreate(verification))
    return unknownCreateNext(change, changeRef);
  if (
    goesOn ||
    verification?.fresh !== true ||
    verification.write_effect === "none"
  ) {
    return {
      next: {
        tool: `${nativeIntentDirection(change)}_native_change`,
        arguments: { change_ref: changeRef },
      },
    };
  }
  return { next: inspect ?? nativeChangeNext(changeRef) };
}

// A dashboard or a column is created empty and filled after: a candidate may
// be this change's and still lack what was to follow.
function unknownCreateNext(change, changeRef) {
  const undo = nativeIntentDirection(change) === "restore";
  const again = undo
    ? "restore this change with resend_unconfirmed: true"
    : "prepare the same request again as a new change";
  const [candidate] = candidatesOf(change);
  if (candidate) {
    const own = undo
      ? "If one is what was deleted, whole, and no earlier change is to be undone after it, that is done. If not, delete the one this undo left, if any, then"
      : "If one is what was asked for, keep it and add what it lacks, such as columns, with new changes. If not,";
    return {
      message: `The hub did not answer a create of this change. What came since is named as candidates: it may be this change's or the owner's own, so it was not taken for this change's. ${own} ${again}.`,
      next: inspectEntityNext(candidate.ref),
    };
  }
  return {
    message: `The hub did not answer a create of this change, and nothing like it is there now. The request may still arrive, so it is not sent again by itself: that could leave two. If it is still missing a little later, ${again}.`,
    next: undo
      ? {
          tool: "restore_native_change",
          arguments: { change_ref: changeRef, resend_unconfirmed: true },
        }
      : nativeChangeNext(changeRef),
  };
}

export function inspectEntityNext(ref) {
  return ref && { tool: "get_entity", arguments: { entity_ref: ref } };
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

// When a change took effect: a write is sent again only when the one before it
// had no effect, so the last one counts.
export function changeAppliedAt(change) {
  return change.history?.findLast(({ status }) => status === "applying")?.at;
}

// The same, else (a draft) when it was recorded.
export function applicationTime(change) {
  return changeAppliedAt(change) ?? change.created_at;
}

export function compareApplication(left, right) {
  return (
    applicationTime(left).localeCompare(applicationTime(right)) ||
    (left.group_id !== undefined && left.group_id === right.group_id
      ? left.group_index - right.group_index
      : 0) ||
    left.created_at.localeCompare(right.created_at) ||
    left.id.localeCompare(right.id)
  );
}

export function isAppliedAfter(other, base) {
  return compareApplication(other, base) > 0;
}

export function latestApplied(changes) {
  return changes.toSorted(compareApplication).at(-1) ?? null;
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
