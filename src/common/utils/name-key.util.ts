/**
 * The normalised key a master's name is unique by in its scope (P6-BUILD-CONTRACT.md section 2, rule 1): trimmed, single spaces,
 * lower case. "  Lekha  K " and "lekha k" are one name.
 */
export const nameKeyOf = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

/** A Tally group's name compared as Tally compares it: "LEKHA" and "Lekha" are one group. */
export const tallyGroupKeyOf = nameKeyOf;
