/** One `## heading` block of a third-party notices file. */
export interface NoticeSection {
  readonly heading: string;
  readonly body: string;
}

export function formatNoticeSections(sections: readonly NoticeSection[]): string {
  return sections.map(({ heading, body }) => `## ${heading}\n\n${body}\n`).join("\n");
}
