/** Shared by the Workflow and Activities. Keep this module deterministic. */
export const HOME_DRAFT_SOURCE_PREFIX = 's2-home-draft/v1:';
export const WEBSITE_PROGRESS_SOURCE_PREFIX = 's2-website-progress/v1:';

export interface WebsiteProgressPage {
  url: string;
  status: 'FETCHED' | 'WITH_EVIDENCE' | 'UNFINISHED';
}

/** Only the server-built projection has these single-line, located evidence records. */
export function websiteDraftQuotes(text: string): string[] {
  const quotes: string[] = [];
  let factualSection = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) factualSection = /^## (product|distribution|legal)$/u.test(line);
    if (!factualSection) continue;
    const quote = /^\[\d+(?:\.\d+)*(?:#[^\]\s]+)?\] (.{8,360})$/u.exec(line)?.[1];
    if (quote && !quote.includes('[redacted-') && !quotes.includes(quote)) quotes.push(quote);
  }
  return quotes.slice(0, 8);
}

export function sellerWebsiteModelText(text: string): string {
  const header = '## Website evidence v1\n\n';
  if (!text.startsWith(header)) return '';
  text = text.slice(header.length);
  const separator = text.indexOf('\n\n## Page navigation\n');
  return separator >= 0 ? text.slice(0, separator) :
    text.startsWith('## Page navigation\n') ? '' : text;
}
