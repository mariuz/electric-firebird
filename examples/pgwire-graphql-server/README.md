# PostgreSQL v3 `pgwire` TCP Server + `pg_graphql` HTTP Server

Runs an embedded Firebird WASM database behind two standard protocols simultaneously:

1. **PostgreSQL v3 Wire Protocol (`firebird-wasm/pgwire`)** — Connect standard Postgres tools (`psql`, DBeaver, `pg`) over localhost TCP.
2. **Automatic `pg_graphql` HTTP Endpoint (`createGraphqlEngine`)** — Introspects `RDB$RELATIONS` and `RDB$REF_CONSTRAINTS` to serve Relay cursor connections and `O(1)` batched foreign-key joins (`customersCollection` -> `ordersCollection`).

```bash
# Self-verifying smoke run (ephemeral ports):
node examples/pgwire-graphql-server/index.mjs --smoke

# Interactive server (TCP 5433 + HTTP 4000):
node examples/pgwire-graphql-server/index.mjs
psql -h 127.0.0.1 -p 5433 -U postgres -c "SELECT * FROM CUSTOMERS;"
```
