/* SPDX-FileCopyrightText: Kk Shinkai <i@shinkai.moe>
 * SPDX-FileCopyrightText: Lucide Icons and Contributors
 * SPDX-FileCopyrightText: Cole Bemis
 * SPDX-License-Identifier: MPL-2.0 AND ISC AND MIT
 *
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 *
 * Derived from Lucide, https://lucide.dev. */

/** Pictures for the six frontmatter value types in the editor and the property menu. */
export const frontmatterValueTypeIcons = {
  string: '<path d="M12 4v16" /><path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2" /><path d="M9 20h6" />',
  number: '<path d="M4.4 8.15L7.25 5.5V18.5" /><line x1="4.75" y1="18.5" x2="9.65" y2="18.5" /><path d="M12.95 8.65C12.95 6.85 14.3 5.5 16.05 5.5C17.8 5.5 19 6.75 19 8.55C19 10.1 18.1 11.35 16.45 13.35L12.55 18.5H19.65" />',
  boolean: '<circle cx="9" cy="12" r="3" /><rect width="20" height="14" x="2" y="5" rx="7" />',
  null: '<path d="M5 12h14" />',
  array: '<path d="M16 3h3a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1h-3" /><path d="M8 21H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h3" />',
  object: '<path d="M8 3H7a2 2 0 0 0-2 2v5a2 2 0 0 1-2 2 2 2 0 0 1 2 2v5c0 1.1.9 2 2 2h1" /><path d="M16 21h1a2 2 0 0 0 2-2v-5c0-1.1.9-2 2-2a2 2 0 0 1-2-2V5a2 2 0 0 0-2-2h-1" />',
};

/** A tag and a wiki link share the string type in the property menu. */
export const referenceIcons = {
  tag: '<line x1="4" x2="20" y1="9" y2="9" /><line x1="4" x2="20" y1="15" y2="15" /><line x1="10" x2="8" y1="3" y2="21" /><line x1="16" x2="14" y1="3" y2="21" />',
  wikilink: '<path d="M16.60 11.86L18.08 10.37A3.15 3.15 0 0 0 13.63 5.92L10.94 8.61A3.15 3.15 0 0 0 11.14 13.25" /><path d="M7.40 12.14L5.92 13.63A3.15 3.15 0 0 0 10.37 18.08L13.06 15.39A3.15 3.15 0 0 0 12.86 10.75" />',
};
