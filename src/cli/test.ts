/**
 * Test command module with verify-cron-access subcommand.
 * Verifies cron tool availability via the gateway API.
 */

import { checkCronToolAvailable } from "../installer/gateway-api.js";

export async function verifyAccessAction(isDryRun: boolean): Promise<void> {
  const dryRunLabel = isDryRun ? " (dry-run)" : "";
  
  try {
    const result = await checkCronToolAvailable();
    
    if (result.ok) {
      process.stdout.write(`Cron access: OK${dryRunLabel}\n`);
      process.exit(0);
    } else {
      const errorMsg = result.error ? ` — ${result.error}` : "";
      process.stdout.write(`Cron access: FAILED${dryRunLabel}${errorMsg}\n`);
      process.exit(1);
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`Cron access: FAILED${dryRunLabel} — ${errorMsg}\n`);
    process.exit(1);
  }
}
