'use strict';
/* DropSync entry point. Env comes from the process / Render dashboard. */
const db = require('./lib/db');
const { buildApp } = require('./app');

const PORT = process.env.PORT || 3000;

(async () => {
  await db.init();
  const app = buildApp();
  app.listen(PORT, () => {
    console.log(`DropSync listening on :${PORT}`);
  });
})().catch((e) => {
  console.error('Boot failed:', e);
  process.exit(1);
});
