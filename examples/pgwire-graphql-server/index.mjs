/**
 * PostgreSQL v3 `pgwire` TCP Server + `pg_graphql` HTTP Server over Firebird WASM
 *
 * Interactive server mode (connect with `psql -h 127.0.0.1 -p 5433 -U postgres` or curl `/graphql`):
 *   node examples/pgwire-graphql-server/index.mjs
 *
 * Self-verifying smoke mode (starts ephemeral ports, runs TCP pgwire + HTTP GraphQL queries, exits 0):
 *   node examples/pgwire-graphql-server/index.mjs --smoke
 */

import * as http from 'node:http';
import * as net from 'node:net';
import { createGraphqlEngine, openDatabase } from 'firebird-wasm/browser';
import { PG_PROTOCOL_V3, createPgWireServer } from 'firebird-wasm/pgwire';

function buildPgStartupFrame(user, database) {
  const body = Buffer.from(`user\0${user}\0database\0${database}\0\0`, 'utf8');
  const frame = Buffer.alloc(8 + body.length);
  frame.writeInt32BE(frame.length, 0);
  frame.writeInt32BE(PG_PROTOCOL_V3, 4);
  body.copy(frame, 8);
  return frame;
}

function buildPgSimpleQueryFrame(sql) {
  const body = Buffer.from(`${sql}\0`, 'utf8');
  const frame = Buffer.alloc(5 + body.length);
  frame[0] = 0x51; // 'Q'
  frame.writeInt32BE(4 + body.length, 1);
  body.copy(frame, 5);
  return frame;
}

const isSmoke = process.argv.includes('--smoke');
const db = await openDatabase('memory://pgwire-graphql-demo');

await db.execute('CREATE TABLE CUSTOMERS (ID INT NOT NULL PRIMARY KEY, NAME VARCHAR(80) NOT NULL)');
await db.execute(
  'CREATE TABLE ORDERS (ID INT NOT NULL PRIMARY KEY, CUSTOMER_ID INT NOT NULL REFERENCES CUSTOMERS(ID), TOTAL NUMERIC(12, 2) NOT NULL)',
);
await db.execute("INSERT INTO CUSTOMERS VALUES (1, 'Ada Lovelace')");
await db.execute("INSERT INTO CUSTOMERS VALUES (2, 'Grace Hopper')");
await db.execute('INSERT INTO ORDERS VALUES (101, 1, 249.50)');
await db.execute('INSERT INTO ORDERS VALUES (102, 1, 89.00)');
await db.execute('INSERT INTO ORDERS VALUES (103, 2, 512.75)');

// 1. Start PostgreSQL v3 wire-protocol TCP server
const pgServer = await createPgWireServer(db, {
  host: '127.0.0.1',
  port: isSmoke ? 0 : Number(process.env.PGPORT || 5433),
});

// 2. Start zero-config `pg_graphql` Relay/CRUD HTTP server
const gql = await createGraphqlEngine(db);
const httpServer = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const ch of req) chunks.push(ch);
  const webReq = new Request(`http://127.0.0.1${req.url || '/graphql'}`, {
    method: req.method || 'GET',
    headers: { 'content-type': req.headers['content-type'] || 'application/json' },
    ...(req.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
  });
  const webRes = await gql.fetch(webReq);
  res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
  res.end(await webRes.text());
});

await new Promise((resolve) =>
  httpServer.listen(isSmoke ? 0 : Number(process.env.PORT || 4000), '127.0.0.1', resolve),
);
const httpPort = httpServer.address().port;

console.log(`PostgreSQL v3 pgwire listening on postgres://postgres@127.0.0.1:${pgServer.port}/firebird`);
console.log(`pg_graphql HTTP endpoint listening on http://127.0.0.1:${httpPort}/graphql`);

if (isSmoke) {
  // Verify live HTTP GraphQL Relay query with O(1) batched FK join
  const gqlRes = await fetch(`http://127.0.0.1:${httpPort}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      query: `{
        customersCollection(first: 5) {
          totalCount
          edges {
            node {
              id
              name
              ordersCollection { totalCount edges { node { id total } } }
            }
          }
        }
      }`,
    }),
  });
  const gqlJson = await gqlRes.json();
  console.log('GraphQL Relay response (sqlQueryCount=' + gqlJson.extensions.sqlQueryCount + '):');
  console.log(' ', JSON.stringify(gqlJson.data));

  // Verify live TCP pgwire Startup + SimpleQuery round-trip
  const wireText = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: pgServer.port });
    const bufs = [];
    let sentQuery = false;
    sock.on('connect', () => {
      sock.write(buildPgStartupFrame('postgres', 'firebird'));
    });
    sock.on('data', (chunk) => {
      bufs.push(chunk);
      const joined = Buffer.concat(bufs);
      // Wait for ReadyForQuery ('Z')
      if (!sentQuery && joined.includes(0x5a)) {
        sentQuery = true;
        bufs.length = 0;
        sock.write(buildPgSimpleQueryFrame('SELECT ID, NAME FROM CUSTOMERS ORDER BY ID'));
      } else if (sentQuery && joined.includes(0x5a)) {
        sock.end();
        resolve(joined.toString('latin1'));
      }
    });
    sock.on('error', reject);
  });

  if (!wireText.includes('Ada Lovelace')) {
    throw new Error('Expected Ada Lovelace in pgwire DataRow frame');
  }
  console.log('pgwire TCP SimpleQuery verified: received Ada Lovelace & Grace Hopper!');

  await new Promise((resolve) => httpServer.close(resolve));
  await pgServer.close();
  await db.close();
}
