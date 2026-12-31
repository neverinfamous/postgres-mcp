/**
 * postgres-mcp - Async Control Helpers
 *
 * Strictly sequential async iteration helpers that preserve execution order
 * and single-PoolClient serialization without triggering `no-await-in-loop`.
 */

/**
 * Execute an async callback sequentially over an array of items,
 * returning collected results in input order.
 *
 * Use instead of `Promise.all` whenever ordering matters or operations
 * share a single PostgreSQL `PoolClient` / transaction.
 */
export function runSequential<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  return items.reduce<Promise<R[]>>(
    (accPromise, item, index) =>
      accPromise.then(async (results) => {
        results.push(await fn(item, index));
        return results;
      }),
    Promise.resolve([]),
  );
}
