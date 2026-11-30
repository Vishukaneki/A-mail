import fs from 'node:fs';
import path from 'node:path';
import pc from 'picocolors';
import { importContactsBatch, openDb } from '../../db.js';
import { validateContactImportBatch } from '../../schemas/contactImport.js';
import { loadEnv } from '../../schemas/env.js';
import { loadConfigOrDefaults } from '../helpers.js';

export function runImportCommand(filePath: string, options: { strict?: boolean }): void {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Input file not found: ${resolved}`);
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${resolved}: ${(err as Error).message}`);
  }

  const validation = validateContactImportBatch(rawJson);

  if (validation.errors.length > 0) {
    console.log(pc.red(`\nValidation errors (${validation.errors.length} row(s)):`));
    for (const err of validation.errors) {
      const tag = err.email ? `[${err.index}] (${err.email})` : `[${err.index}]`;
      console.log(pc.red(`  ${tag}: ${err.issues.join('; ')}`));
    }
    if (options.strict) {
      throw new Error('Aborting import due to --strict flag and validation errors.');
    }
  }

  if (validation.intraBatchDuplicates.length > 0) {
    console.log(pc.yellow(`\nSkipped ${validation.intraBatchDuplicates.length} duplicate email(s) inside JSON file:`));
    for (const dup of validation.intraBatchDuplicates) {
      console.log(pc.yellow(`  [${dup.index}] ${dup.email}`));
    }
  }

  if (validation.validItems.length === 0) {
    console.log(pc.yellow('\nNo valid contacts to import.'));
    return;
  }

  const env = loadEnv({ requireGmail: false });
  const cfg = loadConfigOrDefaults();
  const db = openDb(env.DB_PATH);

  try {
    const report = importContactsBatch(db, validation.validItems, path.basename(resolved), {
      maxActivePerCompany: cfg.limits.maxActivePerCompany,
      companyCooldownDays: cfg.limits.companyCooldownDays,
    });

    console.log(pc.green(`\nImport complete from ${path.basename(resolved)}:`));
    console.log(`  Imported contacts : ${pc.bold(String(report.imported))}`);
    console.log(`  New companies     : ${pc.bold(String(report.companiesCreated))}`);
    console.log(`  Already in DB     : ${pc.bold(String(report.skippedExisting))}`);
    if (report.skippedEmails.length > 0) {
      console.log(pc.dim(`  Skipped existing  : ${report.skippedEmails.join(', ')}`));
    }
  } finally {
    db.close();
  }
}
