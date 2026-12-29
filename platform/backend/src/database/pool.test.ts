import net from "node:net";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type pg from "pg";
import { afterEach, describe, expect, test } from "vitest";
import { createPool } from "./index";
import { getDatabaseOutageErrorCode, withTransactionRetry } from "./retry";

/**
 * A server that speaks just enough of the PostgreSQL protocol to accept every
 * statement, and drops the connection on the statements it is told to. A real
 * server cannot be made to die at an exact statement.
 */
class FlakyPostgres {
  readonly statements: string[] = [];
  private readonly sockets = new Set<net.Socket>();
  private connections = 0;
  private readonly server = net.createServer((socket) => this.serve(socket));

  constructor(
    private readonly dropOn: (statement: string, connection: number) => boolean,
  ) {}

  async listen(): Promise<string> {
    await new Promise<void>((resolve) =>
      this.server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = this.server.address() as net.AddressInfo;
    return `postgresql://user@127.0.0.1:${port}/db`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private serve(socket: net.Socket): void {
    const connection = ++this.connections;
    this.sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => this.sockets.delete(socket));
    let started = false;
    let buffered = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        // Only the startup message comes without a type byte.
        const header = started ? 1 : 0;
        if (buffered.length < header + 4) return;
        const end = header + buffered.readInt32BE(header);
        if (buffered.length < end) return;
        const type = started ? String.fromCharCode(buffered[0]) : "startup";
        const body = buffered.subarray(header + 4, end);
        buffered = buffered.subarray(end);
        if (type === "startup") {
          started = true;
          socket.write(
            Buffer.concat([message("R", Buffer.alloc(4)), READY_FOR_QUERY]),
          );
        } else if (type === "Q") {
          const statement = body.toString("utf8", 0, body.length - 1);
          this.statements.push(statement);
          if (this.dropOn(statement, connection)) {
            socket.destroy();
            return;
          }
          socket.write(
            Buffer.concat([message("C", Buffer.from("OK\0")), READY_FOR_QUERY]),
          );
        }
      }
    });
  }
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const READY_FOR_QUERY = message("Z", Buffer.from("I"));

describe("a database connection that drops", () => {
  let server: FlakyPostgres | undefined;
  let pool: pg.Pool | undefined;

  afterEach(async () => {
    await pool?.end();
    await server?.close();
    pool = undefined;
    server = undefined;
  });

  async function start(
    dropOn: ConstructorParameters<typeof FlakyPostgres>[0],
  ): Promise<{ server: FlakyPostgres; pool: pg.Pool }> {
    server = new FlakyPostgres(dropOn);
    pool = createPool(await server.listen());
    // A client that dies while it is checked out also emits the error, which
    // the process-wide safety net takes in production.
    pool.on("connect", (client) => client.on("error", () => {}));
    return { server, pool };
  }

  test("while it is being set up is replaced, not handed to the query", async () => {
    const { server, pool } = await start(
      (statement, connection) => connection === 1 && statement.includes("jit"),
    );

    await expect(pool.query("SELECT 1")).resolves.toBeDefined();

    expect(server.statements).toEqual([
      "SET jit = off",
      "SET jit = off",
      "SELECT 1",
    ]);
  });

  test("inside a transaction is reported as a database outage and not replayed", async () => {
    const { server, pool } = await start((statement) =>
      statement.startsWith("insert"),
    );
    const db = drizzle({ client: pool });

    const error = await withTransactionRetry(() =>
      db.transaction(async (tx) => {
        await tx.execute(sql`insert into files default values`);
      }),
    ).catch((error: unknown) => error);

    // The ORM's rollback on the dead client hides the error that broke it.
    expect(error).toMatchObject({
      message: expect.stringContaining("Failed query: rollback"),
    });
    expect(getDatabaseOutageErrorCode(error)).toBe("connection_terminated");
    expect(
      server.statements.filter((s) => s.startsWith("insert")),
    ).toHaveLength(1);
  });
});
