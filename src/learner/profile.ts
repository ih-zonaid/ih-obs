import { kvGet, kvSet } from "../store/kv";

// The profile signed out progress lives under. Signing in switches to a
// profile named after the account's user id (see sync/).
export const ANON_PROFILE = "anon";

const DEVICE_KEY = "ihobs.learner.device";

/** A random id for this browser, stamped on every event it writes. */
export async function deviceId(): Promise<string> {
  const have = await kvGet<string>(DEVICE_KEY);
  if (typeof have === "string" && have) return have;
  const id = crypto.randomUUID();
  await kvSet(DEVICE_KEY, id);
  return id;
}
