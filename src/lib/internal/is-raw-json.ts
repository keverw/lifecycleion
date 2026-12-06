/**
 * Whether `value` is a `JSON.rawJSON` value, told by its internal slot - so from any realm,
 * and a `Proxy` over one is not - where the runtime has them.
 */
export function isRawJSONValue(value: unknown): boolean {
  const { isRawJSON } = JSON as unknown as {
    isRawJSON?: (candidate: unknown) => boolean;
  };
  return typeof isRawJSON === 'function' && isRawJSON(value);
}
