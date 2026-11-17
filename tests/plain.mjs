/**
 * Drops the resetAt of an answer, which version 1.0.1 did not give, so that what the two versions share can be
 * compared exactly.
 *
 * @param decision - Answer of a limiter
 * @returns A copy of the answer without resetAt
 */
export function plain(decision) {
    const { resetAt, ...rest } = decision;

    return resetAt === undefined ? decision : rest;
}
