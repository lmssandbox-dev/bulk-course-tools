'use strict';

require('dotenv').config({ quiet: true });
const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');

async function main() {
  const app = await createApp(loadConfig());
  await app.start();
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => {
      setTimeout(() => process.exit(0), 10000).unref(); // Render waits 30 seconds
      app.stop().then(() => process.exit(0), () => process.exit(1));
    });
  }
}

main().catch(error => {
  console.error('[app] failed to start:', error.message);
  process.exit(1);
});
