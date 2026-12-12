import { execFileSync } from "node:child_process";

function runDocker(args: string[]): void {
  if (process.platform === "win32") {
    execFileSync("wsl", ["--exec", "docker", ...args], { stdio: "pipe" });
    return;
  }
  execFileSync("docker", args, { stdio: "pipe" });
}

export default async function globalSetup() {
  console.log(
    "Global Setup: Ensuring SQL seed files exist in the postgres-server container...",
  );
  try {
    runDocker([
      "cp",
      "test-server/test-database.sql",
      "postgres-server:/tmp/test-database.sql",
    ]);
    runDocker([
      "cp",
      "test-server/test-resources.sql",
      "postgres-server:/tmp/test-resources.sql",
    ]);
    console.log("Global Setup: Done. Ready for parallel workers.");
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      "Global Setup Warning: Could not copy seed files. Ensure postgres-server is running.",
      message,
    );
  }
}
