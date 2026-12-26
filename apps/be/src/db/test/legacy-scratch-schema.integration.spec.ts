/** Real PostgreSQL cleanup proof using one authorized synthetic scratch schema. */
import { QueryTypes, Sequelize } from 'sequelize';
import { openLegacyScratch, type LegacyScratch } from './legacy-scratch-schema';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('legacy scratch runner cleanup (PostgreSQL)', () => {
  it('removes only its owned schema after a failed test operation', async () => {
    let scratch: LegacyScratch | undefined;
    let worker: Sequelize | undefined;
    let schema: string | undefined;
    try {
      scratch = await openLegacyScratch(url as string, 'failure_cleanup');
      schema = scratch.schema;
      worker = new Sequelize(url as string, {
        logging: false,
        pool: { max: 1, min: 0 },
      });
      await scratch.verifyWorker(worker);
      const assignedWorker = worker;
      await expect(
        (async () => {
          await assignedWorker.query(
            'CREATE TABLE synthetic_failure_probe (id integer PRIMARY KEY)'
          );
          throw Error('synthetic test failure');
        })()
      ).rejects.toThrow('synthetic test failure');
    } finally {
      await worker?.close();
      await scratch?.close();
    }
    const admin = new Sequelize(url as string, {
      logging: false,
      dialectOptions: { options: '-c search_path=pg_catalog' },
    });
    try {
      const [row] = await admin.query<{ present: boolean }>(
        'SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname=$1) AS present',
        { bind: [schema], type: QueryTypes.SELECT }
      );
      expect(row.present).toBe(false);
    } finally {
      await admin.close();
    }
  });
});
