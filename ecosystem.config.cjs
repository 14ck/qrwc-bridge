// pm2 config: keeps the bridge running, restarts it if it dies, and starts it at boot.
//
//   pnpm install                                              builds dist/ first
//   pm2 start ecosystem.config.cjs --only qrwc-bridge-emulate  bridge to Designer in Emulate mode
//   pm2 start ecosystem.config.cjs --only qrwc-bridge-mock     serve a design from ./data
//
// Start one app, not both: they listen on the same port, as the panel expects.
// Settings come from the environment or a .env file next to this one, as with compose.yaml
// (see README.md). After changing them: pm2 restart <name> --update-env.

const path = require('node:path');

try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch {
  // No .env: the environment and the bridge's own defaults apply.
}

const common = {
  script: 'dist/cli.js',
  cwd: __dirname,
  // Exit code 2 is a bad option or a port in use: restarting won't fix it. (No restart_delay:
  // with it, pm2 lists an app stopped this way as "waiting restart" though it never restarts.
  // The bridge retries Designer by itself.)
  stop_exit_codes: [2],
  env: { NODE_ENV: 'production' },
};

module.exports = {
  apps: [
    { ...common, name: 'qrwc-bridge-emulate', args: 'emulate' },
    {
      ...common,
      name: 'qrwc-bridge-mock',
      args: 'mock',
      env: { ...common.env, DESIGN: process.env.DESIGN || 'data/example.design.json' },
    },
  ],
};
