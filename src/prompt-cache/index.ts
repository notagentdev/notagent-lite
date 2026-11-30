// At four UTF-16 units per estimated token this covers the largest cache minimum
// in the simulator (4,096 tokens). Only shorten after this much text stays visible.
export const CACHEABLE_TEXT_LENGTH = 4 * 4096;
