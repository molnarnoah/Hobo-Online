// Serves the Worker on http://localhost:PORT with an in-memory database, for client tests.
//   node --experimental-sqlite test/serve-local.mjs [port]
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../src/index.js';

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...a) { return new Stmt(this.db, this.sql, a); }
  async first() { return this.db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: this.db.prepare(this.sql).all(...this.args) }; }
  async run() { const r = this.db.prepare(this.sql).run(...this.args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
}
const db = new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
const env = {
  DB: { prepare: (sql) => new Stmt(db, sql), batch: async (st) => { const r = []; for (const s of st) r.push(await s.run()); return r; } },
  SERVICE_VERSION: 'local', MIN_RUN_MS: process.env.MIN_RUN_MS || '1000',
};
const port = Number(process.argv[2] || 8787);
createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const r = await worker.fetch(new Request('http://localhost:' + port + req.url, { method: req.method, headers: req.headers, body: req.method === 'GET' ? undefined : body }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log('hobo-online-api on http://localhost:' + port));
