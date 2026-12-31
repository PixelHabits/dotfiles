// Stands in for the shared ClickHouse behind Cloudflare Access: it holds no rows, and like Access it answers a request
// without the right credentials with a page of HTML. Prints its address. It is a program of its own because a test
// blocks its process while pr-owner runs.
import { CREDENTIALS } from "./credentials";

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: ({ headers }) => {
    const known =
      headers.get("X-ClickHouse-User") === CREDENTIALS.CLICKHOUSE_READER_USER &&
      headers.get("X-ClickHouse-Key") === CREDENTIALS.CLICKHOUSE_READER_PASSWORD &&
      headers.get("CF-Access-Client-Id") === CREDENTIALS.CF_ACCESS_CLIENT_ID &&
      headers.get("CF-Access-Client-Secret") === CREDENTIALS.CF_ACCESS_CLIENT_SECRET;
    return known ? new Response("") : new Response("<!DOCTYPE html>", { status: 401 });
  },
});
console.log(server.url.href);
