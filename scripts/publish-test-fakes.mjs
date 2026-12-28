/** Shared SQLite-backed D1 and in-memory R2 fakes for Publish tests. */
import { DatabaseSync } from 'node:sqlite';

/** Wraps an in-memory SQLite database with the small D1 API used by store.ts. */
export function createFakeDb() {
  const sqlite = new DatabaseSync(':memory:');

  return {
    prepare(query) {
      const statement = sqlite.prepare(String(query));
      let values = [];
      const bound = {
        bind(...next) {
          values = next;
          return bound;
        },
        async first() {
          return statement.get(...values) ?? null;
        },
        async all() {
          return { results: statement.all(...values) };
        },
        async run() {
          const result = statement.run(...values);
          return { meta: { changes: Number(result.changes ?? 0) } };
        },
      };
      return bound;
    },
    /** Test helpers run SQL directly for setup and assertions. */
    all(sql, ...params) {
      return sqlite
        .prepare(sql)
        .all(...params)
        .map((row) => ({ ...row }));
    },
    get(sql, ...params) {
      const row = sqlite.prepare(sql).get(...params);
      return row ? { ...row } : null;
    },
    exec(sql) {
      sqlite.exec(sql);
    },
  };
}

export function createFakeFiles() {
  const objects = new Map();
  const deletedKeys = [];
  let putCalls = 0;

  return {
    objects,
    deletedKeys,
    get putCalls() {
      return putCalls;
    },
    async put(key, value, options) {
      putCalls += 1;
      if (!value || typeof value.getReader !== 'function') {
        throw new Error('Fake R2 expected a stream body.');
      }
      const reader = value.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        chunks.push(chunk);
        size += chunk.byteLength;
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      objects.set(key, {
        size,
        contentType: options?.httpMetadata?.contentType ?? null,
        bytes,
      });
      return {};
    },
    async get(key) {
      const object = objects.get(key);
      if (!object) return null;
      return {
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(object.bytes.slice());
            controller.close();
          },
        }),
      };
    },
    async delete(key) {
      deletedKeys.push(key);
      objects.delete(key);
    },
  };
}
