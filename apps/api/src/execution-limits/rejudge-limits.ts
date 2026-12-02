export const ICP_REJUDGE_MAX_COMPANIES_DEFAULT = 100;
export const ICP_REJUDGE_MAX_COMPANIES_LIMIT = 100;
export const ICP_REJUDGE_BATCH_SIZE_DEFAULT = 25;
export const ICP_REJUDGE_BATCH_SIZE_LIMIT = 25;

// Self-hosted lookup and one official page per company. Thirty slots cover about
// 12% of a 250-judgment cohort without changing per-tenant search concurrency.
export const L1_SALES_SEARCHES_PER_RUN = 30;
