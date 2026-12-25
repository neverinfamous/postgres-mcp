/**
 * ltree Setup Prompt
 *
 * Complete guide for setting up hierarchical data with ltree.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

interface LtreeExample {
  table: string;
  data: string;
  tableName: string;
  columnName: string;
  rootLabel: string;
  parentPath: string;
  leafPath: string;
  leafLabel: string;
  siblingLeafPath: string;
  exampleLcaResult: string;
  exampleSubpathResult: string;
  exampleNlevel: number;
}

const LTREE_EXAMPLES: Record<string, LtreeExample> = {
  categories: {
    table: `CREATE TABLE categories (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    path LTREE NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);`,
    data: `INSERT INTO categories (name, path) VALUES
('Electronics', 'electronics'),
('Computers', 'electronics.computers'),
('Laptops', 'electronics.computers.laptops'),
('Desktops', 'electronics.computers.desktops'),
('Phones', 'electronics.phones'),
('Smartphones', 'electronics.phones.smartphones'),
('Clothing', 'clothing'),
('Men', 'clothing.men'),
('Women', 'clothing.women');`,
    tableName: "categories",
    columnName: "path",
    rootLabel: "electronics",
    parentPath: "electronics.computers",
    leafPath: "electronics.computers.laptops",
    leafLabel: "laptops",
    siblingLeafPath: "electronics.phones.smartphones",
    exampleLcaResult: "electronics",
    exampleSubpathResult: "computers.laptops",
    exampleNlevel: 3,
  },
  org_chart: {
    table: `CREATE TABLE employees (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    title VARCHAR(100),
    org_path LTREE NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);`,
    data: `INSERT INTO employees (name, title, org_path) VALUES
('Alice', 'CEO', 'ceo'),
('Bob', 'CTO', 'ceo.cto'),
('Carol', 'CFO', 'ceo.cfo'),
('Dave', 'Engineering Manager', 'ceo.cto.eng'),
('Eve', 'Senior Developer', 'ceo.cto.eng.dev1'),
('Frank', 'Junior Developer', 'ceo.cto.eng.dev2'),
('Grace', 'Finance Manager', 'ceo.cfo.finance');`,
    tableName: "employees",
    columnName: "org_path",
    rootLabel: "ceo",
    parentPath: "ceo.cto",
    leafPath: "ceo.cto.eng.dev1",
    leafLabel: "dev1",
    siblingLeafPath: "ceo.cfo.finance",
    exampleLcaResult: "ceo",
    exampleSubpathResult: "cto.eng",
    exampleNlevel: 4,
  },
  file_paths: {
    table: `CREATE TABLE files (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    file_type VARCHAR(50),
    path LTREE NOT NULL,
    size_bytes BIGINT,
    created_at TIMESTAMPTZ DEFAULT NOW()
);`,
    data: `INSERT INTO files (name, file_type, path, size_bytes) VALUES
('home', 'directory', 'home', 0),
('user1', 'directory', 'home.user1', 0),
('documents', 'directory', 'home.user1.documents', 0),
('report.pdf', 'file', 'home.user1.documents.report_pdf', 1024),
('photos', 'directory', 'home.user1.photos', 0),
('vacation.jpg', 'file', 'home.user1.photos.vacation_jpg', 2048);`,
    tableName: "files",
    columnName: "path",
    rootLabel: "home",
    parentPath: "home.user1",
    leafPath: "home.user1.documents.report_pdf",
    leafLabel: "report_pdf",
    siblingLeafPath: "home.user1.photos.vacation_jpg",
    exampleLcaResult: "home.user1",
    exampleSubpathResult: "user1.documents",
    exampleNlevel: 4,
  },
  taxonomy: {
    table: `CREATE TABLE species (
    id SERIAL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    scientific_name VARCHAR(255),
    taxonomy LTREE NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
);`,
    data: `INSERT INTO species (name, scientific_name, taxonomy) VALUES
('Animals', NULL, 'animalia'),
('Mammals', NULL, 'animalia.mammalia'),
('Primates', NULL, 'animalia.mammalia.primates'),
('Human', 'Homo sapiens', 'animalia.mammalia.primates.homo_sapiens'),
('Carnivora', NULL, 'animalia.mammalia.carnivora'),
('Dog', 'Canis familiaris', 'animalia.mammalia.carnivora.canis_familiaris'),
('Cat', 'Felis catus', 'animalia.mammalia.carnivora.felis_catus');`,
    tableName: "species",
    columnName: "taxonomy",
    rootLabel: "animalia",
    parentPath: "animalia.mammalia",
    leafPath: "animalia.mammalia.primates.homo_sapiens",
    leafLabel: "homo_sapiens",
    siblingLeafPath: "animalia.mammalia.carnivora.canis_familiaris",
    exampleLcaResult: "animalia.mammalia",
    exampleSubpathResult: "mammalia.primates",
    exampleNlevel: 4,
  },
};

const LTREE_STATIC_FOOTER = `## Available Tools

| Tool | Purpose |
|------|---------|
| \`pg_ltree_create_extension\` | Enable ltree |
| \`pg_ltree_query\` | Query ancestors/descendants |
| \`pg_ltree_subpath\` | Extract path segments |
| \`pg_ltree_lca\` | Find common ancestor |
| \`pg_ltree_match\` | Pattern matching |
| \`pg_ltree_list_columns\` | List ltree columns |
| \`pg_ltree_convert_column\` | Convert text to ltree |
| \`pg_ltree_create_index\` | Create GiST index |

## Best Practices

1. **Use GiST indexes** — Essential for hierarchical queries
2. **Keep labels short** — Long labels impact performance
3. **Use underscores not spaces** — Labels can't contain spaces
4. **Normalize paths** — Lowercase recommended for consistency
5. **Validate input** — Ensure path format before insert
6. **Consider path length** — Very deep hierarchies can be slow

## Common Pitfalls

- ❌ Forgetting GiST index (queries become slow)
- ❌ Using spaces or special chars in labels
- ❌ Not validating path format on insert
- ❌ Circular references (ltree doesn't prevent them)
- ❌ Moving nodes without updating all descendants

## Comparison with Adjacency List

| Feature | ltree | Adjacency List (parent_id) |
|---------|-------|---------------------------|
| Find descendants | ✓ Fast with index | Slow (recursive CTE) |
| Find ancestors | ✓ Fast with index | Slow (recursive CTE) |
| Move subtree | Requires updating all paths | Update one parent_id |
| Storage | Path in each row | Single integer |
| Insert | Simple | Simple |

Inspect installed extensions with \`postgres://extensions\`.`;

const LTREE_INTRO = `## ltree Overview

ltree provides **hierarchical label tree** storage for PostgreSQL:
- Efficient ancestor/descendant queries
- Pattern matching with lquery
- Full-text search with ltxtquery
- GiST index support

**Perfect for:** Categories, org charts, threaded comments, file systems, taxonomies

## Setup Steps

### 1. Install ltree

\`\`\`sql
CREATE EXTENSION IF NOT EXISTS ltree;
SELECT * FROM pg_extension WHERE extname = 'ltree';
\`\`\``;

const LTREE_PATH_SYNTAX = `### 4. Path Syntax

ltree labels:
- Use \`.\` as separator (up to 65,535 labels; 1,000 chars/label in PG 16+, 255/256 bytes older)
- Labels contain letters, numbers, underscores (case-sensitive)

\`\`\`
electronics.computers.laptops.gaming
  level 1   level 2  level 3  level 4
\`\`\``;

const DEFAULT_LTREE_EXAMPLE: LtreeExample = {
  table: "",
  data: "",
  tableName: "species",
  columnName: "taxonomy",
  rootLabel: "animalia",
  parentPath: "animalia.mammalia",
  leafPath: "animalia.mammalia.primates.homo_sapiens",
  leafLabel: "homo_sapiens",
  siblingLeafPath: "animalia.mammalia.carnivora.canis_familiaris",
  exampleLcaResult: "animalia.mammalia",
  exampleSubpathResult: "mammalia.primates",
  exampleNlevel: 4,
};

function resolveLtreeExample(rawUseCase: string): {
  useCase: string;
  example: LtreeExample;
} {
  const useCase = Object.hasOwn(LTREE_EXAMPLES, rawUseCase)
    ? rawUseCase
    : "categories";
  const example =
    LTREE_EXAMPLES[useCase] ??
    LTREE_EXAMPLES["taxonomy"] ??
    DEFAULT_LTREE_EXAMPLE;
  return { useCase, example };
}

function buildLtreeBody(example: LtreeExample): string {
  const {
    tableName,
    columnName,
    rootLabel,
    parentPath,
    leafPath,
    leafLabel,
    siblingLeafPath,
    exampleLcaResult,
    exampleSubpathResult,
    exampleNlevel,
  } = example;
  return `${LTREE_PATH_SYNTAX}

### 5. Hierarchical Queries

**Descendants & ancestors:**
\`\`\`sql
-- All items under '${parentPath}'
SELECT * FROM ${tableName}
WHERE ${columnName} <@ '${parentPath}';
-- Tool: pg_ltree_query(table: "${tableName}", column: "${columnName}", path: "${parentPath}", mode: "descendants")

-- All parents of '${leafPath}'
SELECT * FROM ${tableName}
WHERE ${columnName} @> '${leafPath}';
-- Tool: pg_ltree_query(..., mode: "ancestors")

-- Direct children only
SELECT * FROM ${tableName}
WHERE ${columnName} ~ '${rootLabel}.*{1}';
\`\`\`

### 6. Pattern Matching (lquery)

| Pattern | Meaning |
|---------|---------|
| \`*\` / \`*{n}\` / \`*{n,}\` / \`*{n,m}\` | Zero+, exact n, n+, or n..m labels |
| \`word\` / \`word*\` / \`word%\` | Exact, prefix, or underscore-word prefix |

\`\`\`sql
-- Find all leaf nodes (no children)
SELECT ${columnName} FROM ${tableName} c1
WHERE NOT EXISTS (
    SELECT 1 FROM ${tableName} c2
    WHERE c2.${columnName} <@ c1.${columnName} AND c2.${columnName} != c1.${columnName}
);

-- Match pattern: ${rootLabel}.*.${leafLabel} or 2-3 levels deep
SELECT * FROM ${tableName} WHERE ${columnName} ~ '${rootLabel}.*.${leafLabel}';
SELECT * FROM ${tableName} WHERE ${columnName} ~ '${rootLabel}.*{2,3}';
\`\`\`

Use \`pg_ltree_match\` for pattern matching.

### 7. Common Ancestor & Subpath Extraction

\`\`\`sql
SELECT lca('${leafPath}', '${siblingLeafPath}'); -- '${exampleLcaResult}'
SELECT subpath('${leafPath}', 1, 2); -- '${exampleSubpathResult}'
SELECT nlevel('${leafPath}'); -- ${String(exampleNlevel)}
\`\`\`

Use \`pg_ltree_lca\` and \`pg_ltree_subpath\` for these operations.

## Indexing

\`\`\`sql
-- GiST index for hierarchical queries is created in Step 2 above.
-- B-tree for exact matches and sorting
CREATE INDEX ON ${tableName} (${columnName});
-- Note: ltree supports GiST (hierarchical <@, @>, ~ and ltxtquery @) and B-tree indexes only (no GIN operator class).
\`\`\`

${LTREE_STATIC_FOOTER}`;
}

export function createSetupLtreePrompt(): PromptDefinition {
  return {
    name: "pg_setup_ltree",
    description:
      "Complete guide for setting up hierarchical tree-structured data with ltree for categories, org charts, and file paths.",
    arguments: [
      {
        name: "useCase",
        description: "Use case: categories, org_chart, file_paths, taxonomy",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      const { useCase, example } = resolveLtreeExample(
        args["useCase"] ?? "categories",
      );
      const title = useCase
        .split("_")
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ");

      return Promise.resolve(`# ltree Setup Guide - ${title}

${LTREE_INTRO}

### 2. Create Table with ltree

\`\`\`sql
${example.table}

-- Create GiST index for fast hierarchical queries
CREATE INDEX idx_path_gist ON ${example.tableName} USING GIST (${example.columnName});
\`\`\`

### 3. Insert Hierarchical Data

\`\`\`sql
${example.data}
\`\`\`

${buildLtreeBody(example)}

**Pro Tip:** For ${useCase}, ltree queries are 10-100x faster than recursive CTEs for large hierarchies!`);
    },
  };
}
