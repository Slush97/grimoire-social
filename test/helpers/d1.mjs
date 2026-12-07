// Run production SQL on SQLite, including atomic D1 batches and RETURNING rows.
export function sqliteD1(db) {
  const decode = (row) => {
    for (const key of Object.keys(row)) {
      if (row[key] instanceof Uint8Array) row[key] = Uint8Array.from(row[key]).buffer;
    }
    return row;
  };
  return {
    prepare(sql) {
      const statement = db.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first(column) {
          const row = statement.get(...args);
          return row ? column ? row[column] : decode(row) : null;
        },
        async all() { return { results: statement.all(...args).map(decode) }; },
        async run() { return { meta: statement.run(...args) }; },
        execute() {
          const results = statement.all(...args).map(decode);
          const meta = db.prepare('SELECT changes() AS changes').get();
          return { results, meta };
        },
      };
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}
