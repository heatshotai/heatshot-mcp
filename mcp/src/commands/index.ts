/**
 * Built-in `@heatshotai/cli` command registration and barrel exports.
 */

import { analyzeCommand } from './analyze.js';
import { creditsCommand } from './credits.js';
import { doctorCommand } from './doctor.js';
import { initCommand } from './init.js';
import { loginCommand } from './login.js';
import { registerCliCommand } from './registry.js';
import { simulateCommand } from './simulate.js';

let registered = false;

export function registerBuiltinCommands(): void {
  if (registered) return;
  registered = true;
  registerCliCommand(initCommand);
  registerCliCommand(loginCommand);
  registerCliCommand(doctorCommand);
  registerCliCommand(analyzeCommand);
  registerCliCommand(simulateCommand);
  registerCliCommand(creditsCommand);
}

export * from './auth-store.js';
export * from './registry.js';
export * from './types.js';
export { analyzeCommand, creditsCommand, doctorCommand, initCommand, loginCommand, simulateCommand };
