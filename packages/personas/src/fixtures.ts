// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// The frontmatter structure of the seven agency-agents files the first parser failed on (checked against the
// repository on 2026-11-04). Key order, alignment, quoting, line breaks and nesting are theirs; every value is
// invented here, none of their text is copied. `file` names the real file each shape comes from.

export interface AgencyShape {
  file: string;
  head: string;
  name: string;
  description: string;
  vibe: string;
  /** Has a `services:` list of maps. */
  skipped: boolean;
}

const service = (n: number, tier = "free") => `  - name: Fixture service ${n}\n    url: https://fixture.invalid/${n}\n    tier: ${tier}`;

export const AGENCY_SHAPES: readonly AgencyShape[] = [
  {
    file: "design/design-ui-finish-gate-reviewer.md",
    head: `name: Shape One\ndescription: One long line, with commas.\ncolor: orange\nemoji: 🧪\nvibe: Short and plain.\nservices:\n${service(1)}`,
    name: "Shape One",
    description: "One long line, with commas.",
    vibe: "Short and plain.",
    skipped: true,
  },
  {
    file: "healthcare/healthcare-clinical-evidence-agent.md",
    head: `name:        Shape Two\ndescription: First line of text\n             second line, with a comma.\n             third line of text\n             fourth line of text\n             fifth line.\ncolor:       "#112233"\nemoji:       🧪\nvibe:        Short and plain.`,
    name: "Shape Two",
    description: "First line of text second line, with a comma. third line of text fourth line of text fifth line.",
    vibe: "Short and plain.",
    skipped: false,
  },
  {
    file: "healthcare/healthcare-innovation-strategist.md",
    head: `name:        Shape Three\ndescription: One\n             two\n             three\n             four\n             five\n             six.\ncolor:       "#223344"\nemoji:       🧪\nvibe:        Short and plain.`,
    name: "Shape Three",
    description: "One two three four five six.",
    vibe: "Short and plain.",
    skipped: false,
  },
  {
    file: "healthcare/healthcare-sovereign-health-systems-agent.md",
    head: `name:        Shape Four\ndescription: One\n             two\n             three.\ncolor:       "#223344"\nemoji:       🧪\nvibe:        First sentence.\n             Second sentence.`,
    name: "Shape Four",
    description: "One two three.",
    vibe: "First sentence. Second sentence.",
    skipped: false,
  },
  {
    file: "marketing/marketing-carousel-growth-engine.md",
    head: `name: Shape Five\ndescription: One long line.\ncolor: "#334455"\nservices:\n${service(1)}\n${service(2)}\n${service(3)}\n${service(4)}\nemoji: 🧪\nvibe: After the nested block.`,
    name: "Shape Five",
    description: "One long line.",
    vibe: "After the nested block.",
    skipped: true,
  },
  {
    file: "marketing/marketing-multi-platform-publisher.md",
    head: `name: Shape Six\ndescription: Text with slashes / and 中文 in it.\ncolor: "#445566"\nemoji: 🧪\nvibe: One, two — three.\nservices:\n${service(1)}\n${service(2)}\n${service(3)}`,
    name: "Shape Six",
    description: "Text with slashes / and 中文 in it.",
    vibe: "One, two — three.",
    skipped: true,
  },
  {
    file: "marketing/marketing-x-twitter-intelligence-analyst.md",
    head: `name: Shape/Seven\ndescription: One long line.\ncolor: "#111111"\nservices:\n${service(1, "paid")}\nemoji: 🧪\nvibe: After the nested block.`,
    name: "Shape/Seven",
    description: "One long line.",
    vibe: "After the nested block.",
    skipped: true,
  },
];
