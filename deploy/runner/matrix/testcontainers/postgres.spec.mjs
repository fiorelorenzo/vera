// A repository test as one is written for Docker: a Postgres in a container, queried inside it and reached on its mapped port. Named `.spec` so that the host suite, which has
// neither Docker nor the dependency, does not pick it up.
import assert from "node:assert/strict";
import { connect } from "node:net";
import { test } from "node:test";
import { GenericContainer, Wait } from "testcontainers";

test("a Postgres started by testcontainers answers", { timeout: 600_000 }, async () => {
  const container = await new GenericContainer("postgres:17-alpine")
    .withEnvironment({ POSTGRES_PASSWORD: "example" })
    .withExposedPorts(5432)
    // The image starts a temporary server first: the second time it says it is ready is the real one.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  try {
    const { exitCode, output } = await container.exec(["psql", "-U", "postgres", "-tAc", "select 6 * 7"]);
    assert.equal(exitCode, 0, output);
    assert.equal(output.trim(), "42");
    await new Promise((resolve, reject) => {
      const socket = connect(container.getMappedPort(5432), container.getHost(), () => resolve(socket.end()));
      socket.on("error", reject);
    });
  } finally {
    await container.stop();
  }
});
