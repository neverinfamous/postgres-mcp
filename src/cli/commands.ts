/**
 * postgres-mcp - CLI Discovery Subcommands (`list-tools`, `info`)
 */

import type { Command } from "commander";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { VERSION } from "../utils/version.js";
import { rejectBlankCliOption } from "./config.js";

interface ListToolsOptions {
  filter?: string;
  group?: string;
  json?: boolean;
}

interface InfoOptions {
  json?: boolean;
}

async function runListToolsCommand(options: ListToolsOptions): Promise<void> {
  const { PostgresAdapter } = await import("../adapters/postgresql/index.js");
  const adapter = new PostgresAdapter();
  const tools = adapter.getToolDefinitions();
  const supportedGroups = adapter.getSupportedToolGroups();
  const validGroups = new Set<string>(supportedGroups);

  if (options.group !== undefined && !validGroups.has(options.group)) {
    process.stderr.write(
      `Unknown tool group: '${sanitizeLogText(options.group)}'. Valid groups: ${supportedGroups.join(", ")}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const filter = rejectBlankCliOption(options.filter, "--filter");
  const filterConfig = parseToolFilter(filter);
  let filteredTools = options.group
    ? tools.filter((t) => t.group === options.group)
    : tools;
  filteredTools = filteredTools.filter((t) =>
    filterConfig.enabledTools.has(t.name),
  );

  if (options.json === true) {
    const payload = {
      total: tools.length,
      filtered: filteredTools.length,
      filter: filter !== undefined ? sanitizeLogText(filter) : null,
      group: options.group ?? null,
      tools: filteredTools.map((t) => ({
        name: t.name,
        group: t.group,
        description: t.description.split(".")[0] ?? "",
      })),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `\nPostgreSQL MCP Tools (${String(filteredTools.length)}/${String(tools.length)}):\n\n`,
  );

  const grouped = new Map<string, typeof tools>();
  for (const tool of filteredTools) {
    const groupTools = grouped.get(tool.group) ?? [];
    groupTools.push(tool);
    grouped.set(tool.group, groupTools);
  }

  for (const [group, groupTools] of grouped) {
    process.stdout.write(`[${group}] (${String(groupTools.length)})\n`);
    for (const tool of groupTools) {
      const desc = tool.description.split(".")[0] ?? "";
      process.stdout.write(`  - ${tool.name}: ${desc}\n`);
    }
    process.stdout.write("\n");
  }
}

const SERVER_BUILT_IN_RESOURCE_COUNT = 3; // postgres://help, postgres://audit, postgres://metrics
const SERVER_RESOURCE_TEMPLATE_COUNT = 2; // postgres://help/{group}, postgres://table/{name}

async function runInfoCommand(options: InfoOptions): Promise<void> {
  const { PostgresAdapter } = await import("../adapters/postgresql/index.js");
  const adapter = new PostgresAdapter();
  const tools = adapter.getToolDefinitions();
  const resources = adapter.getResourceDefinitions();
  const totalResources = resources.length + SERVER_BUILT_IN_RESOURCE_COUNT;
  const prompts = adapter.getPromptDefinitions();
  const groups = adapter.getSupportedToolGroups();
  const caps = adapter.getCapabilities();

  if (options.json === true) {
    const payload = {
      name: "postgres-mcp",
      version: VERSION,
      counts: {
        tools: tools.length,
        resources: totalResources,
        resourceTemplates: SERVER_RESOURCE_TEMPLATE_COUNT,
        prompts: prompts.length,
      },
      toolGroups: groups,
      transports: ["stdio", "http"],
      oauth21: true,
      bundledSkills: ["postgres", "opentelemetry", "datadog"],
      capabilities: caps,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  process.stdout.write("\nPostgreSQL MCP Server\n");
  process.stdout.write("=====================\n");
  process.stdout.write(`Version: ${VERSION}\n`);
  process.stdout.write(`Tools: ${String(tools.length)}\n`);
  process.stdout.write(`Resources: ${String(totalResources)} static (+ ${String(SERVER_RESOURCE_TEMPLATE_COUNT)} templates)\n`);
  process.stdout.write(`Prompts: ${String(prompts.length)}\n`);
  process.stdout.write(`Tool Groups: ${groups.join(", ")}\n`);
  process.stdout.write("\nTransports: stdio (default), http\n");
  process.stdout.write("OAuth 2.1: Supported (RFC 9728/8414)\n");
  process.stdout.write(
    "SEP-2640 Skills: Bundled (postgres, opentelemetry, datadog)\n",
  );
  process.stdout.write("\nCapabilities:\n");
  for (const [cap, enabled] of Object.entries(caps)) {
    process.stdout.write(`  ${cap}: ${enabled ? "✓" : "✗"}\n`);
  }
}

export function registerCliSubcommands(program: Command): void {
  program
    .command("list-tools")
    .description("List all available tools")
    .option("--filter <filter>", "Apply tool filter")
    .option("--group <group>", "Filter by tool group")
    .option("--json", "Output tools as structured JSON to stdout")
    .action(runListToolsCommand);

  program
    .command("info")
    .description("Show server information")
    .option("--json", "Output server information as structured JSON to stdout")
    .action(runInfoCommand);
}
