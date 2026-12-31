/**
 * pgvector Setup Prompt
 *
 * Complete guide for setting up semantic search with pgvector.
 */

import type { PromptDefinition, RequestContext } from "../../../types/index.js";

const PGVECTOR_FOOTER = `### 6. Performance Tuning

- **Small dataset (<100K):** m=16, ef_construction=64
- **Medium dataset (100K-1M):** m=32, ef_construction=128
- **Large dataset (>1M):** m=48, ef_construction=256

Use \`pg_vector_performance\` to benchmark your configuration.

## Available Tools

| Tool | Purpose |
|------|---------|
| \`pg_vector_create_extension\` | Enable pgvector extension |
| \`pg_vector_add_column\` | Add vector column to table |
| \`pg_vector_search\` | Similarity search with distance metrics |
| \`pg_vector_create_index\` | Create HNSW or IVFFlat index |
| \`pg_vector_insert\` | Insert a single embedding vector |
| \`pg_vector_batch_insert\` | Bulk insert embeddings |
| \`pg_vector_aggregate\` | Aggregate vector operations |
| \`pg_vector_distance\` | Calculate distance between vectors |
| \`pg_hybrid_search\` | Combine vector + keyword search |
| \`pg_vector_cluster\` | K-means cluster vector embeddings |
| \`pg_vector_index_optimize\` | Recommend HNSW/IVFFlat index parameters |
| \`pg_vector_dimension_reduce\` | Reduce vector dimensionality via PCA/projection |
| \`pg_vector_embed\` | Generate text embeddings |
| \`pg_vector_validate\` | Validate vector column health and dimensions |
| \`pg_vector_normalize\` | Normalize vectors |
| \`pg_vector_performance\` | Benchmark configuration |

## Best Practices

1. Normalize embeddings if using inner product
2. Batch insert embeddings for performance
3. Use HNSW indexes for production
4. VACUUM ANALYZE after bulk inserts

**Pro Tip:** pgvector is PostgreSQL's killer AI feature - no other database does vector search this well!

Inspect live vector columns and indexes with \`postgres://vector\`.`;

function buildDistanceMetricsSection(
  contentType: string,
  distanceMetric: string,
): string {
  return `### 3. Distance Metrics

**Cosine${distanceMetric === "cosine" ? " (✓ Selected)" : ""}** - Most common for embeddings:
\`\`\`sql
SELECT id, 1 - (embedding <=> query_vector) as similarity
FROM ${contentType} ORDER BY embedding <=> query_vector LIMIT 10;
\`\`\`

**L2/Euclidean${distanceMetric === "l2" ? " (✓ Selected)" : ""}:**
\`\`\`sql
SELECT id, embedding <-> query_vector as distance
FROM ${contentType} ORDER BY embedding <-> query_vector LIMIT 10;
\`\`\`

**Inner Product${distanceMetric === "inner_product" ? " (✓ Selected)" : ""}:**
\`\`\`sql
SELECT id, (embedding <#> query_vector) * -1 as similarity
FROM ${contentType} ORDER BY embedding <#> query_vector LIMIT 10;
\`\`\``;
}

const DISTANCE_OPS_CLASS: Record<string, string> = {
  cosine: "vector_cosine_ops",
  l2: "vector_l2_ops",
  inner_product: "vector_ip_ops",
};

function getDistanceOpsClass(distanceMetric: string): string {
  return Object.hasOwn(DISTANCE_OPS_CLASS, distanceMetric)
    ? (DISTANCE_OPS_CLASS[distanceMetric] ?? "vector_cosine_ops")
    : "vector_cosine_ops";
}

function buildPgvectorPromptText(
  contentType: string,
  dimensions: string,
  distanceMetric: string,
): string {
  const title = contentType.charAt(0).toUpperCase() + contentType.slice(1);
  return `# pgVector Setup Guide - ${title}

**Configuration:**
- Content Type: ${contentType}
- Embedding Dimensions: ${dimensions}${dimensions === "1536" ? " (OpenAI ada-002 standard)" : ""}
- Distance Metric: ${distanceMetric}

## Setup Steps

### 1. Install pgvector

\`\`\`sql
CREATE EXTENSION IF NOT EXISTS vector;
SELECT * FROM pg_extension WHERE extname = 'vector';
\`\`\`

### 2. Create Table

\`\`\`sql
CREATE TABLE ${contentType} (
    id SERIAL PRIMARY KEY,
    content TEXT NOT NULL,
    metadata JSONB,
    embedding vector(${dimensions}),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
\`\`\`

${buildDistanceMetricsSection(contentType, distanceMetric)}

### 4. Create Index

> Note: \`hnsw\`/\`ivfflat\` indexes on \`vector\` require \`<= 2,000\` dimensions (use \`halfvec\` for up to \`4,000\` dimensions, or reduce dimensions).

**HNSW (Best Quality):**
\`\`\`sql
CREATE INDEX ON ${contentType}
USING hnsw (embedding ${getDistanceOpsClass(distanceMetric)})
WITH (m = 16, ef_construction = 64);
\`\`\`

**IVFFlat (Faster Build):**
\`\`\`sql
CREATE INDEX ON ${contentType}
USING ivfflat (embedding ${getDistanceOpsClass(distanceMetric)})
WITH (lists = 100);
\`\`\`

### 5. Query Similar Content

Use \`pg_vector_search\`:
\`\`\`
pg_vector_search(
    table: "${contentType}",
    column: "embedding",
    vector: [...],
    metric: "${distanceMetric}",
    limit: 10
)
\`\`\`

${PGVECTOR_FOOTER}`;
}

export function createSetupPgvectorPrompt(): PromptDefinition {
  return {
    name: "pg_setup_pgvector",
    description:
      "Complete guide for setting up semantic search with pgvector including table design, indexing, and queries.",
    arguments: [
      {
        name: "contentType",
        description: "Type of content: documents, products, images",
        required: false,
      },
      {
        name: "dimensions",
        description:
          "Embedding dimensions, 1-16000 (default: 1536 for OpenAI ada-002; out-of-range values fall back to 1536)",
        required: false,
      },
      {
        name: "distanceMetric",
        description: "Distance metric: cosine, l2, inner_product",
        required: false,
      },
    ],
    handler: (
      args: Record<string, string>,
      _context: RequestContext,
    ): Promise<string> => {
      // [BOUNDARY]: Restrict identifiers and dimensions (pgvector max 16,000) before SQL/Markdown interpolation.
      const rawContentType = args["contentType"] ?? "documents";
      const contentType = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(rawContentType)
        ? rawContentType
        : "documents";
      const rawDimensions = args["dimensions"] ?? "1536";
      const dimensions =
        /^[1-9]\d{0,4}$/.test(rawDimensions) && Number(rawDimensions) <= 16_000
          ? rawDimensions
          : "1536";
      const rawMetric = args["distanceMetric"] ?? "cosine";
      const distanceMetric = ["cosine", "l2", "inner_product"].includes(
        rawMetric,
      )
        ? rawMetric
        : "cosine";
      return Promise.resolve(
        buildPgvectorPromptText(contentType, dimensions, distanceMetric),
      );
    },
  };
}
