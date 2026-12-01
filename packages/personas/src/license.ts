// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Dimas Victor
//
// License detection by a few distinctive phrases. It labels what a human should still read: an unknown text stays
// "found, not identified", and the text itself is always stored with the pack.

const KNOWN: ReadonlyArray<[string, RegExp]> = [
  ["Apache-2.0", /Apache License[\s\S]{0,40}Version 2\.0/i],
  ["GPL-3.0", /GNU GENERAL PUBLIC LICENSE\s+Version 3/i],
  ["AGPL-3.0", /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/i],
  ["LGPL-3.0", /GNU LESSER GENERAL PUBLIC LICENSE\s+Version 3/i],
  ["GPL-2.0", /GNU GENERAL PUBLIC LICENSE\s+Version 2/i],
  ["MPL-2.0", /Mozilla Public License,? (Version |v\. ?)2\.0/i],
  ["CC0-1.0", /CC0 1\.0 Universal|Creative Commons Zero/i],
  ["Unlicense", /This is free and unencumbered software released into the public domain/i],
  ["MIT", /Permission is hereby granted, free of charge, to any person obtaining a copy/i],
  ["BSD-3-Clause", /Neither the name[\s\S]{0,120}(endorse|promote)/i],
  ["BSD-2-Clause", /Redistribution and use in source and binary forms/i],
  ["ISC", /Permission to use, copy, modify,? and\/or distribute this software for any purpose/i],
];

export const detectLicense = (text: string): string | null => KNOWN.find(([, re]) => re.test(text))?.[0] ?? null;

/** The first `Copyright …` line, without the template placeholders some LICENSE files keep. */
export function extractCopyright(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:Copyright|\(c\)|©).*\d{4}.*$/i.exec(line);
    if (m && !/\[(yyyy|year|name)|\{(yyyy|year|name)|<(year|name)/i.test(line)) return line.trim().slice(0, 500);
  }
  return null;
}

/** Root-level license and notice files. Nested ones belong to something else in the tree. */
export function findLegalFiles(files: ReadonlyArray<{ path: string; data: Buffer }>): { license: string | null; notice: string | null } {
  const root = files.filter((f) => !f.path.includes("/"));
  const text = (re: RegExp) => {
    const f = root.find((x) => re.test(x.path));
    return f ? f.data.toString("utf8") : null;
  };
  return { license: text(/^LICEN[SC]E/i), notice: text(/^NOTICE/i) };
}
