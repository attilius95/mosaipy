// Configuration from environment variables (all named MOSAIPY_*, see the README).

/**
 * The value of `name`, or `fallback` when it is unset or empty.
 */
export function env(name, fallback = undefined) {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}
