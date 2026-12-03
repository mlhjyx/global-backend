import { boundedArray, boundedString, closedObject } from './task-schema-bounds';

export const MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE = 4;
export const SEARCH_PRODUCT_CATEGORY_TERM_MAX_LENGTH = 64;

// Shared with the durable result projection, whose schema permits validation keywords only.
export const queryPlanSearchCategoriesSchema = boundedArray(17, closedObject({
  language: boundedString(2),
  terms: boundedArray(MAX_SEARCH_PRODUCT_CATEGORIES_PER_LANGUAGE, closedObject({
    term: boundedString(SEARCH_PRODUCT_CATEGORY_TERM_MAX_LENGTH),
    confirmedProduct: boundedString(200),
    reason: boundedString(250),
  }, ['term', 'confirmedProduct', 'reason'])),
}, ['language', 'terms']));
