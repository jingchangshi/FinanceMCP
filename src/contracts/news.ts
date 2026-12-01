/**
 * News item contract shared by the finance-news tool and its crawler helpers.
 * Lives in L0 so crawler utilities do not depend on the tool implementation.
 */
export interface NewsItem {
  title: string;
  summary: string;
  url: string;
  source: string;
  publishTime: string;
  keywords: string[];
}
