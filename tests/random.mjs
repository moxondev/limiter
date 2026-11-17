/**
 * Makes a pseudo-random generator that gives the same numbers for the same seed, so that a failing sequence of
 * requests can be played again.
 *
 * @param seed - Any integer
 * @returns A function that returns a number from 0 included to 1 excluded
 */
export function seeded(seed) {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = Math.imul(state ^ (state >>> 15), 1 | state);
        value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;

        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Picks a whole number from a generator.
 *
 * @param random - Generator made by seeded
 * @param below - Upper bound, excluded
 * @returns An integer from 0 included to below excluded
 */
export function pick(random, below) {
    return Math.floor(random() * below);
}
