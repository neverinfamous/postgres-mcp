/**
 * citext Setup Prompt
 *
 * Complete guide for setting up case-insensitive text with citext.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

const CITEXT_INTRO = `## citext Overview

citext provides a **case-insensitive text type** that handles comparison at the type level:
- No need for \`LOWER()\` in every query
- Prevents subtle bugs in authentication systems
- Indexes work automatically
- Proper for emails, usernames, domain names, tags

## Why Use citext?

**Without citext (error-prone):**
\`\`\`sql
-- Developers must remember LOWER() every time
SELECT * FROM users WHERE LOWER(email) = LOWER($1);
CREATE INDEX ON users (LOWER(email));

-- Forgot LOWER()? Bug!
SELECT * FROM users WHERE email = 'User@Example.com';  -- Won't match 'user@example.com'
\`\`\`

**With citext (safe):**
\`\`\`sql
-- Automatic case-insensitive comparison
SELECT * FROM users WHERE email = $1;
CREATE INDEX ON users (email);  -- Just works
\`\`\`

## Setup Steps

### 1. Install citext

\`\`\`sql
CREATE EXTENSION IF NOT EXISTS citext;
SELECT * FROM pg_extension WHERE extname = 'citext';
\`\`\`

### 2. Create Table with citext
`;

const CITEXT_USE_CASES: Record<string, string> = {
  email: `\`\`\`sql
CREATE TABLE users (
    id SERIAL PRIMARY KEY,
    email CITEXT UNIQUE NOT NULL,
    name VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- UNIQUE on CITEXT automatically creates a case-insensitive B-tree index

-- All these will match the same user:
INSERT INTO users (email, name) VALUES ('user@example.com', 'Test');
SELECT * FROM users WHERE email = 'USER@EXAMPLE.COM';  -- ✓ Matches
SELECT * FROM users WHERE email = 'User@Example.Com';  -- ✓ Matches
\`\`\`
`,
  username: `\`\`\`sql
CREATE TABLE accounts (
    id SERIAL PRIMARY KEY,
    username CITEXT UNIQUE NOT NULL,
    display_name VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Prevent duplicate usernames regardless of case
INSERT INTO accounts (username, display_name) VALUES ('JohnDoe', 'John Doe');
INSERT INTO accounts (username, display_name) VALUES ('johndoe', 'Other');  -- ✗ Fails - duplicate!
\`\`\`
`,
  tags: `\`\`\`sql
CREATE TABLE posts (
    id SERIAL PRIMARY KEY,
    title VARCHAR(255),
    content TEXT
);

CREATE TABLE tags (
    id SERIAL PRIMARY KEY,
    name CITEXT UNIQUE NOT NULL
);

CREATE TABLE post_tags (
    post_id INTEGER REFERENCES posts(id),
    tag_id INTEGER REFERENCES tags(id),
    PRIMARY KEY (post_id, tag_id)
);

-- Tags are case-insensitive
INSERT INTO tags (name) VALUES ('JavaScript');
INSERT INTO tags (name) VALUES ('javascript');  -- ✗ Fails - duplicate!
SELECT * FROM tags WHERE name = 'JAVASCRIPT';  -- ✓ Matches
\`\`\`
`,
  domains: `\`\`\`sql
CREATE TABLE websites (
    id SERIAL PRIMARY KEY,
    domain CITEXT UNIQUE NOT NULL,
    owner_id INTEGER,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Domain names are case-insensitive by RFC
INSERT INTO websites (domain) VALUES ('Example.Com');
SELECT * FROM websites WHERE domain = 'EXAMPLE.COM';  -- ✓ Matches
\`\`\`
`,
};

interface CitextTarget {
  table: string;
  column: string;
  likePattern: string;
}

const CITEXT_TARGETS: Record<string, CitextTarget> = {
  email: { table: "users", column: "email", likePattern: "%@example%" },
  username: { table: "accounts", column: "username", likePattern: "%john%" },
  tags: { table: "tags", column: "name", likePattern: "%script%" },
  domains: { table: "websites", column: "domain", likePattern: "%.com" },
};

const CITEXT_STATIC_FOOTER = `## Best Practices

1. **Use for identifiers** — Emails, usernames, domain names, tags
2. **Check for duplicates before converting** — Migration can fail
3. **Don't use for content** — Full names, descriptions should preserve case
4. **Consider collation for sorting** — citext sorts case-insensitively by default; cast to \`text COLLATE "C"\` when case-sensitive byte order is required
5. **Document the type usage** — Help future developers understand

## Common Pitfalls

- ❌ Using citext for all text columns (only use for identifiers)
- ❌ Forgetting to check for duplicates before migration
- ❌ Expecting \`COLLATE "C"\` on \`citext\` to sort case-sensitively (cast to \`::text COLLATE "C"\` for case-sensitive byte order; \`citext\` still compares via \`lower()\`)
- ❌ Using with binary data or non-text identifiers

## Performance Notes

- citext adds minimal overhead vs text
- Comparison uses \`lower()\` internally
- B-tree indexes work normally
- Slightly slower than text for exact matches

**Pro Tip:** citext eliminates an entire category of authentication bugs. Always use it for email and username columns!

Inspect installed extensions with \`postgres://extensions\`.`;

function buildCitextFooter(target: CitextTarget): string {
  const { table, column, likePattern } = target;
  return `### 3. Migrating Existing Columns

Use \`pg_citext_convert_column\` or manually:

\`\`\`sql
-- 1. Check for case-insensitive duplicates first!
SELECT LOWER(${column}), COUNT(*) 
FROM ${table} 
GROUP BY LOWER(${column}) 
HAVING COUNT(*) > 1;

-- 2. If duplicates exist, resolve them first

-- 3. Convert column
ALTER TABLE ${table} ALTER COLUMN ${column} TYPE CITEXT;

-- 4. Recreate indexes if needed
DROP INDEX IF EXISTS idx_${table}_${column}_lower;
CREATE UNIQUE INDEX idx_${table}_${column} ON ${table} (${column});
\`\`\`

### 4. Find Candidate Columns

Use \`pg_citext_analyze_candidates\` to find text columns that could benefit from citext:

- Columns with names like email, username, domain, tag
- Columns with UNIQUE constraints
- Columns used with LOWER() in queries

## Available Tools

| Tool | Purpose |
|------|---------|
| \`pg_citext_create_extension\` | Enable citext |
| \`pg_citext_convert_column\` | Convert text to citext |
| \`pg_citext_list_columns\` | List citext columns |
| \`pg_citext_analyze_candidates\` | Find conversion candidates |
| \`pg_citext_compare\` | Test case-insensitive comparison |
| \`pg_citext_schema_advisor\` | Schema recommendations |

## Comparison Behavior

\`\`\`sql
-- citext comparisons
SELECT 'ABC'::citext = 'abc'::citext;  -- true
SELECT 'ABC'::citext = 'abc';          -- true (text promoted)
SELECT 'Café'::citext = 'café'::citext; -- true (proper Unicode handling)

-- citext sorts case-insensitively by default (compares lower() internally)
SELECT * FROM tags ORDER BY name;
-- go, JavaScript, Python

-- For case-sensitive ASCII/byte-order sorting, cast to text with COLLATE "C"
SELECT * FROM tags ORDER BY name::text COLLATE "C";
\`\`\`

## Index Considerations

\`\`\`sql
-- Regular B-tree index works for citext
CREATE INDEX ON ${table} (${column});

-- For pattern matching, use gin_trgm_ops
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX ON ${table} USING gin (${column} gin_trgm_ops);

-- LIKE patterns work case-insensitively
SELECT * FROM ${table} WHERE ${column} LIKE '${likePattern}';  -- Case-insensitive!
\`\`\`

${CITEXT_STATIC_FOOTER}`;
}

const CITEXT_TITLES: Record<string, string> = {
  email: "Emails",
  username: "Usernames",
  tags: "Tags",
  domains: "Domains",
};

export function createSetupCitextPrompt(): PromptDefinition {
  return {
    name: "pg_setup_citext",
    description:
      "Complete guide for setting up case-insensitive text columns with citext for emails, usernames, and tags.",
    arguments: [
      {
        name: "useCase",
        description: "Use case: email, username, tags, domains",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const rawUseCase = args["useCase"] ?? "email";
      const useCase = Object.hasOwn(CITEXT_USE_CASES, rawUseCase)
        ? rawUseCase
        : "email";
      const title = Object.hasOwn(CITEXT_TITLES, useCase)
        ? (CITEXT_TITLES[useCase] ?? "Emails")
        : "Emails";
      const example = CITEXT_USE_CASES[useCase] ?? "";
      const target = CITEXT_TARGETS[useCase] ?? {
        table: "users",
        column: "email",
        likePattern: "%@example%",
      };

      const sections = [CITEXT_INTRO, example, buildCitextFooter(target)]
        .map((s) => s.trim())
        .filter(Boolean);

      return Promise.resolve(
        `# citext Setup Guide - ${title}\n\n${sections.join("\n\n")}`,
      );
    },
  };
}
