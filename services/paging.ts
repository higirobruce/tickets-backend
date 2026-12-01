/** The sizes a list may be shown in; anything else falls back to the first. */
export const PAGE_SIZES = [10, 25, 50];

/** Text typed by a person, as a pattern that matches it literally, in any case. */
export const contains = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

/** What a person typed to search for: trimmed and kept short. */
export const searchText = (value: unknown) => String(value ?? "").trim().slice(0, 80);

/** The digits of a phone number as people write it: with a +, spaces or hyphens. Null when it is not one. */
export function digitsOf(text: string): string | null {
  const digits = text.replace(/[\s+()-]/g, "");
  return /^\d{2,15}$/.test(digits) ? digits : null;
}

export interface PageQuery {
  page?: unknown;
  size?: unknown;
}

/** Which slice of `total` items to show: a valid size, and a page that exists (the last when too far). */
export function pageOf(query: PageQuery, total: number) {
  const size = PAGE_SIZES.includes(Number(query.size)) ? Number(query.size) : PAGE_SIZES[0];
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(query.page)) || 1));
  return { size, pages, page, skip: (page - 1) * size };
}
