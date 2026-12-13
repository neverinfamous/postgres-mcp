/**
 * postgres-mcp - CLI Discovery Subcommands (`list-tools`, `info`)
 */

import type { Command } from "commander";
import { PostgresAdapter } from "../adapters/postgresql/index.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { VERSION } from "../utils/version.js";

interface ListToolsOptions {
  filter?: string;
  group?: string;
}

export function registerCliSubcommands(program: Command): void {
  program
    .command("list-tools")
    .description("List all available tools")
    .option("--filter <filter>", "Apply tool filter")
    .option("--group <group>", "Filter by tool group")
    .action((options: ListToolsOptions) => {
      const adapter = new PostgresAdapter();
      const tools = adapter.getToolDefinitions();
      const filterConfig = parseToolFilter(options.filter);

      let filteredTools = tools;
      if (options.group) {
        filteredTools = tools.filter((t) => t.group === options.group);
      }
      filteredTools = filteredTools.filter((t) =>
        filterConfig.enabledTools.has(t.name),
      );

      // Use stderr for all output - stdout is reserved for MCP protocol
      console.error(
        `\nPostgreSQL MCP Tools (${String(filteredTools.length)}/${String(tools.length)}):\n`,
      );

      const grouped = new Map<string, typeof tools>();
      for (const tool of filteredTools) {
        const groupTools = grouped.get(tool.group) ?? [];
        groupTools.push(tool);
        grouped.set(tool.group, groupTools);
      }

      for (const [group, groupTools] of grouped) {
        console.error(`[${group}] (${String(groupTools.length)})`);
        for (const tool of groupTools) {
          const desc = tool.description.split(".")[0] ?? "";
          console.error(`  - ${tool.name}: ${desc}`);
        }
        console.error("");
      }
    });

  program
    .command("info")
    .description("Show server information")
    .action(() => {
      const adapter = new PostgresAdapter();
      const tools = adapter.getToolDefinitions();
      const resources = adapter.getResourceDefinitions();
      const prompts = adapter.getPromptDefinitions();
      const groups = adapter.getSupportedToolGroups();

      // Use stderr for all output - stdout is reserved for MCP protocol
      console.error("\nPostgreSQL MCP Server");
      console.error("=====================");
      console.error(`Version: ${VERSION}`);
      console.error(`Tools: ${String(tools.length)}`);
      console.error(`Resources: ${String(resources.length)}`);
      console.error(`Prompts: ${String(prompts.length)}`);
      console.error(`Tool Groups: ${groups.join(", ")}`);
      console.error("\nTransports: stdio (default), http");
      console.error("OAuth 2.1: Supported (RFC 9728/8414)");
      console.error("SEP-2640 Skills: Bundled (postgres, opentelemetry, datadog)");
      console.error("\nCapabilities:");
      const caps = adapter.getCapabilities();
      for (const [cap, enabled] of Object.entries(caps)) {
        console.error(`  ${cap}: ${enabled ? "✓" : "✗"}`);
      }
    });
}
