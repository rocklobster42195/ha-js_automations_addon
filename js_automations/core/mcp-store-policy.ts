// Single source of truth for what an assistant may do with the ha.store, so the instructions, prompts and
// tool texts cannot drift apart (e.g. when a set_store tool is added later, change it here only).

export const STORE_POLICY =
  'You cannot create or change store entries yourself. A script creates its own empty config with ' +
  'ha.persistent(key, DEFAULT) on its first start, and the user fills in credentials in the Store Explorer. ' +
  'A script may read what the user filled in, but must not assume the key exists before its first start.';

// Appended to get_store's answer when the store has no entry the caller asked for.
export function emptyStoreAnswer(filtered: boolean, storeHasEntries: boolean): string {
  if (filtered && storeHasEntries) {
    return 'No matching store entries. Check the key or search text, or call get_store without arguments to list all keys.';
  }
  return `No matching store entries. ${STORE_POLICY}`;
}
