/** 扩展的固定上限与默认值。 */
export const MAX_PARALLEL_TASKS = 8;
export const MAX_CONCURRENCY = 4;
export const COLLAPSED_ITEM_COUNT = 10;
export const DEFAULT_MAX_OUTPUT_CHARS = 3000;
export const DEFAULT_MAX_PREVIOUS_CHARS = 2400;
/** 子代理默认超时：与主流实现保持同量级，避免卡住主会话。 */
export const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 60 * 60 * 1000;
/** 整条链的总时限默认值与上限（防止多步累加无限拉长）。 */
export const DEFAULT_CHAIN_TIMEOUT_MS = 60 * 60 * 1000;
export const MAX_CHAIN_TIMEOUT_MS = 4 * 60 * 60 * 1000;
