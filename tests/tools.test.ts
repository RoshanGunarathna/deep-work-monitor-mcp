/**
 * Starts the real server (src/server.ts) over stdio and checks that it registers exactly the 31
 * tools of the hosted Deep Work Monitor connector. Listing tools makes no network call, so this
 * runs offline with a dummy token and an unreachable `.example` URL.
 *
 * Run: npm test
 */

import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The tool names of the production (hosted) connector. */
const PRODUCTION_TOOLS = [
  'add_goal', 'create_block', 'create_note', 'create_share', 'delete_block', 'delete_goal', 'delete_note',
  'delete_share', 'get_day', 'get_day_types', 'get_range', 'get_settings', 'get_stats', 'get_week',
  'grade_block', 'list_goals', 'list_notes', 'list_shares', 'list_shutdowns', 'resolve_note', 'save_shutdown',
  'set_day_type', 'set_default_deep_days', 'set_share_active', 'toggle_goal', 'toggle_subchunk',
  'undo_shutdown', 'update_block', 'update_note', 'update_settings', 'update_share',
].sort();

async function main() {
  assert.strictEqual(PRODUCTION_TOOLS.length, 31);
  assert.strictEqual(new Set(PRODUCTION_TOOLS).size, 31);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join(ROOT, 'src/server.ts')],
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      DWM_BASE_URL: 'https://dwm.example',
      DWM_TOKEN: `dwm_pat_${'a'.repeat(43)}`,
    },
    stderr: 'ignore',
  });
  const client = new Client({ name: 'dwm-tools-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepStrictEqual(names, PRODUCTION_TOOLS);
    for (const t of tools) assert.ok(t.description, `${t.name} has a description`);
    console.log(`ok - the server registers exactly the ${names.length} production tools`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('not ok -', err instanceof Error ? err.message : err);
  process.exit(1);
});
