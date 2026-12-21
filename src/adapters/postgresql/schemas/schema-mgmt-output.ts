/**
 * postgres-mcp - Schema Management Output Schemas
 *
 * Output validation schemas for schema, sequence, view, function, trigger, and constraint tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

/**
 * pg_list_schemas output
 */
export const ListSchemasOutputSchema = z
  .object({
    schemas: z.array(z.string()).optional().describe("Schema names"),
    count: z.number().optional().describe("Number of schemas"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_create_schema output
 */
export const CreateSchemaOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    schema: z.string().optional().describe("Schema name"),
    alreadyExists: z
      .boolean()
      .optional()
      .describe("True if schema already existed"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_drop_schema output
 */
export const DropSchemaOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    schema: z.string().optional().describe("Schema name"),
    existed: z
      .boolean()
      .optional()
      .describe("Whether the schema existed before drop"),
    note: z.string().optional().describe("Note when schema did not exist"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_list_sequences output
 */
export const ListSequencesOutputSchema = z
  .object({
    sequences: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Sequence list"),
    count: z.number().optional().describe("Number of sequences"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    totalCount: z
      .number()
      .optional()
      .describe("Total number of sequences when truncated"),
    note: z.string().optional().describe("Note about truncation"),
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_create_sequence output
 */
export const CreateSequenceOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    sequence: z.string().optional().describe("Sequence name (schema.name)"),
    ifNotExists: z
      .boolean()
      .optional()
      .describe("Whether IF NOT EXISTS was used"),
    alreadyExists: z
      .boolean()
      .optional()
      .describe("True if sequence already existed"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_drop_sequence output
 */
export const DropSequenceOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    sequence: z.string().optional().describe("Sequence name"),
    existed: z
      .boolean()
      .optional()
      .describe("Whether the sequence existed before drop"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_list_views output
 */
export const ListViewsOutputSchema = z
  .object({
    views: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("View list"),
    count: z.number().optional().describe("Number of views"),
    hasMatViews: z
      .boolean()
      .optional()
      .describe("Whether materialized views were found"),
    truncatedDefinitions: z
      .number()
      .optional()
      .describe("Number of truncated definitions"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    totalCount: z
      .number()
      .optional()
      .describe("Total number of views when truncated"),
    note: z.string().optional().describe("Note about truncation"),
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_create_view output
 */
export const CreateViewOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    view: z.string().optional().describe("View name (schema.name)"),
    materialized: z
      .boolean()
      .optional()
      .describe("Whether view is materialized"),
    alreadyExists: z
      .boolean()
      .optional()
      .describe("True if view already existed"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_drop_view output
 */
export const DropViewOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    view: z.string().optional().describe("View name"),
    materialized: z
      .boolean()
      .optional()
      .describe("Whether view was materialized"),
    existed: z
      .boolean()
      .optional()
      .describe("Whether the view existed before drop"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_list_functions output
 */
export const ListFunctionsOutputSchema = z
  .object({
    functions: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Function list"),
    count: z.number().optional().describe("Number of functions"),
    limit: z.number().optional().describe("Limit used"),
    note: z.string().optional().describe("Note about truncation"),
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_list_triggers output
 */
export const ListTriggersOutputSchema = z
  .object({
    triggers: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Trigger list"),
    count: z.number().optional().describe("Number of triggers"),
    limit: z.number().optional().describe("Limit used"),
    note: z.string().optional().describe("Note about truncation"),
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();

/**
 * pg_list_constraints output
 */
export const ListConstraintsOutputSchema = z
  .object({
    constraints: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Constraint list"),
    count: z.number().optional().describe("Number of constraints"),
    limit: z.number().optional().describe("Limit used"),
    note: z.string().optional().describe("Note about truncation"),
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape)
  .loose();
